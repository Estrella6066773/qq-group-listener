/**
 * DSH（DeepSeek Harness）Cordis 插件入口：把 QQ 群科学冲浪引擎接到本地 DSH。
 * 联动：
 * - dsh-im 提供 QQ 独占文本收件（inboundMode=auto 且能力可用）时，用 consumeInbound 接管绑定的 QQ 群消息；
 *   否则回退到只读轮询 group-history.sqlite，把 QQ 群消息交给 Intake 做策略路由；
 * - 决策/主动对话/批决策都送进该群已经绑定的 DSH 会话，由会话产出回复后再发回 QQ；
 * - 独占模式下 @ 唤醒也由插件送进群会话并回复；回退轮询模式时 @ 仍由 dsh-im 原生桥接处理；
 * - 唤醒回合通过 ctx.systemPrompt.context 注入近期群聊缓冲；
 * - 通过 ctx.tools.register 暴露 qq_group_policy，并通过设置页管理策略包。
 * 注意：群历史只读；QQ 密钥只放在内存；动态上下文关闭模板插值，避免群聊里的 {{...}} 被当成变量。
 * 没有绑定会话时不另开独立模型请求。
 * 注意：DSH 没有 OpenClaw 的 before_dispatch。独占模式会关闭 dsh-im 原生桥接（含私信与斜杠命令），
 * 事件 v1 不携带附件；回退轮询模式则沿用 dsh-im 对未 @ 消息不送进会话的行为。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { GroupReply } from "../actions/reply.js";
import { Intake, resolveDataPaths, type DispatchEvent } from "../intake.js";
import { PackRegistry, loadPluginConfig } from "../policy/load.js";
import { BufferStore } from "../store/buffer.js";
import { BatchGate } from "../store/batch-gate.js";
import { CONTEXT_MESSAGE_CAP, formatMemberLabel, formatWakeContext } from "../wake-context.js";
import { buildDecisionPrompt, readDecisionPrompt, type DecisionRequest, type DecisionRunner, type ModelAsk } from "../decision.js";
import { formatProactiveExcerpt } from "../policy/gates.js";
import { JSON_PLAN, parseReplyPlan, parseSessionReply } from "../proactive-reply.js";
import { createPolicyToolHandlers } from "../tools/policy-tool.js";
import type { BufferRecord, InboundMessage, PolicyPack } from "../types.js";
import { DshImExclusiveConsumer, type DshImService } from "./dsh-im-consumer.js";
import { GroupHistorySource, formatHistoryText, type GroupHistoryRow } from "./group-history.js";
import { QqActionRouter } from "./qq-auth.js";
import { registerSettingsRpc } from "./rpc.js";
import { DshSessionRunner } from "./session.js";

export const name = "qq-group-listener";
export const inject = ["tools", "systemPrompt", "typertGateway", "connection", "credentials"];

export type DshListenerConfig = {
  /** 仓库根目录（含 packs/ 与 config/）；缺省从插件文件位置向上查找。 */
  rootDir?: string;
  /** 引擎数据目录（buffer/ 与 state/）；缺省 <dshHome>/integrations/qq-group-listener。 */
  dataDir?: string;
  /** DSH 主目录；缺省 DSH_HOME 或 ~/.dsh。 */
  dshHome?: string;
  dryRun?: boolean;
  /** 只用于日志与默认机器人；机器人列表来自 dsh-qq config.json。 */
  appId?: string;
  /** 机器人在群里的 @ 成员 ID（形如 <@8A3E...> 里的 ID）。 */
  botMentionIds?: string[];
  qqConfigPath?: string;
  groupHistoryDb?: string;
  pollIntervalMs?: number;
  sweepIntervalMs?: number;
  maxHydrateMessages?: number;
  wakeContextMaxMessages?: number;
  /** 是否监听 dsh-im 绑定事件并读取 state.json 做 session → 群映射；默认 true。 */
  sessionBindings?: boolean;
  /**
   * 入站模式：auto 在 dsh-im 支持 QQ 独占文本收件时接管入站，否则回退群历史轮询；
   * history 强制只轮询 group-history.sqlite。
   */
  inboundMode?: "auto" | "history";
  sessionTimeoutMs?: number;
};

type LoggerLike = {
  debug: (msg: string) => void;
  info: (msg: string) => void;
  warn: (msg: string) => void;
  error: (msg: string) => void;
};

type CtxLike = {
  logger?: unknown;
  tools?: { register?: (tool: Record<string, unknown>) => (() => void) | undefined };
  systemPrompt?: { context?: (context: Record<string, unknown>) => (() => void) | undefined };
  credentials?: unknown;
  dshIm?: unknown;
  typertGateway?: unknown;
  connection?: unknown;
  on?: (event: string, listener: (...args: any[]) => unknown, options?: Record<string, unknown>) => (() => void) | undefined;
  effect?: (callback: () => (() => void) | void, label?: string) => unknown;
  get?: (name: string) => unknown;
};

const DSH_JSON_NOTE = `${JSON_PLAN}\n本回合由插件送进该群已经绑定的 DSH 会话。请只输出上面的 JSON，把要发到群里的那句话写进 content，由插件代发。`;

function resolveDshHome(config: DshListenerConfig): string {
  const raw = config.dshHome || process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
  return path.resolve(raw);
}

function defaultRootDir(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(dir, "packs"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(process.cwd());
}

function resolveLogger(ctx: CtxLike): LoggerLike {
  let base: any;
  try {
    base = typeof ctx.logger === "function" ? ctx.logger("qq-group-listener") : ctx.logger;
  } catch {
    base = undefined;
  }
  if (!base) base = console;
  const bind = (level: "debug" | "info" | "warn" | "error") => (msg: string) => {
    try {
      const fn =
        typeof base[level] === "function"
          ? base[level]
          : level === "warn"
            ? base.info
            : level === "error"
              ? base.warn ?? base.info
              : undefined;
      if (typeof fn === "function") fn.call(base, msg);
    } catch {
      /* 日志失败不能影响插件 */
    }
  };
  return {
    debug: bind("debug"),
    info: bind("info"),
    warn: bind("warn"),
    error: bind("error"),
  };
}

/**
 * 从 dsh-im 群历史正文判断是否 @ 了本机器人。
 * 联动：sqlite 保存的是 raw.content，里面仍有 `<@机器人成员ID>`；
 * dsh-im 送进会话的提示词会把这段抹掉，所以插件只能从群历史认 @。
 * 注意：botMentionIds 为空时，把 @ 未知成员的消息当作 @ 机器人。
 */
function detectMentioned(
  text: string,
  botMentionIds: Set<string>,
  knownMemberIds: Set<string>,
  appId?: string,
): boolean {
  const raw = String(text ?? "");
  const tokens = Array.from(raw.matchAll(/<@!?([^<>\s]+)>/g), (match) => match[1]).filter(Boolean);
  if (tokens.length > 0) {
    if (botMentionIds.size > 0) {
      if (tokens.some((id) => botMentionIds.has(id))) return true;
    } else if (tokens.some((id) => id !== appId && !knownMemberIds.has(id))) {
      // 还没配置机器人成员 ID 时，把 @ 了未知成员（不是已知发言者）的消息当作 @ 机器人。
      return true;
    }
  }
  if (/\(@you\)/i.test(raw) || /(?<![A-Za-z0-9_])@you(?![A-Za-z0-9_])/i.test(raw)) return true;
  if (appId && (raw.includes(`<@${appId}>`) || raw.includes(`@${appId}`))) return true;
  return false;
}

function groupFromConversationKey(key: string): string {
  const matched = /^(?:qq:)?group:([^:]+)$/i.exec(String(key ?? "").trim());
  return matched?.[1] ? matched[1].trim().toUpperCase() : "";
}

function scanQqSessionState(qqRoot: string, target: Map<string, string>): void {
  const botsDir = path.join(qqRoot, "bots");
  try {
    if (!fs.existsSync(botsDir)) return;
    for (const entry of fs.readdirSync(botsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = path.join(botsDir, entry.name, "state.json");
      if (!fs.existsSync(file)) continue;
      const raw = JSON.parse(fs.readFileSync(file, "utf8")) as {
        sessions?: Record<string, unknown>;
      };
      for (const [key, sessionId] of Object.entries(raw.sessions ?? {})) {
        if (typeof sessionId !== "string" || !sessionId) continue;
        const group = groupFromConversationKey(key);
        if (group) target.set(sessionId, group);
      }
    }
  } catch {
    /* state 文件损坏时由绑定事件与 dshIm 查询兜底 */
  }
}

export async function apply(ctx: CtxLike, rawConfig: DshListenerConfig = {}): Promise<void> {
  const config = rawConfig ?? {};
  const logger = resolveLogger(ctx);
  const dshHome = resolveDshHome(config);
  const rootDir = config.rootDir ? path.resolve(config.rootDir) : defaultRootDir();
  const dataDir = config.dataDir
    ? path.resolve(config.dataDir)
    : path.join(dshHome, "integrations", "qq-group-listener");

  const engineConfig = loadPluginConfig(rootDir);
  const registry = new PackRegistry(rootDir);
  const { bufferDir, stateDir } = resolveDataPaths(
    dataDir,
    engineConfig.bufferDir,
    engineConfig.stateDir,
  );
  const buffer = new BufferStore(bufferDir);
  const gate = new BatchGate(buffer);
  const dryRun = Boolean(config.dryRun);

  const qqConfigPath = config.qqConfigPath
    ? path.resolve(config.qqConfigPath)
    : path.join(dshHome, "integrations", "dsh-qq", "config.json");
  const qqRoot = path.dirname(qqConfigPath);
  const groupHistoryDb = config.groupHistoryDb
    ? path.resolve(config.groupHistoryDb)
    : path.join(dshHome, "integrations", "dsh-im", "group-history.sqlite");

  const resolveSecret = async (ref: string): Promise<string | undefined> => {
    try {
      const credentials = (ctx.get?.("credentials") ?? ctx.credentials) as
        | { resolve?: (key: string) => Promise<unknown> | unknown }
        | undefined;
      if (!credentials || typeof credentials.resolve !== "function") return undefined;
      const result = await credentials.resolve(ref);
      if (typeof result === "string") return result;
      if (result && typeof result === "object") {
        const value =
          (result as { value?: unknown }).value ?? (result as { secret?: unknown }).secret;
        return typeof value === "string" ? value : undefined;
      }
      return undefined;
    } catch (err) {
      logger.warn?.(
        `qq-group-listener: 解析密钥 ${ref} 失败: ${err instanceof Error ? err.message : err}`,
      );
      return undefined;
    }
  };

  const router = new QqActionRouter({
    configPath: qqConfigPath,
    explicitAppId: config.appId,
    resolveSecret,
    logger,
    dryRun,
  });
  await router.init();
  const defaultAppId = router.appIdForGroup("");

  const botMentionIds = new Set(
    (config.botMentionIds ?? []).map((id) => String(id ?? "").trim()).filter(Boolean),
  );
  const knownMemberIds = new Set<string>();
  const sessionToGroup = new Map<string, string>();
  const history = new GroupHistorySource(groupHistoryDb, logger);
  const inboundMode: "auto" | "history" = config.inboundMode === "history" ? "history" : "auto";
  let exclusive: DshImExclusiveConsumer | undefined;

  const sessionIdForGroup = (groupOpenId: string): string => {
    refreshSessionState();
    const group = groupOpenId.trim().toUpperCase();
    for (const [sessionId, bound] of sessionToGroup) {
      if (bound === group) return sessionId;
    }
    return "";
  };

  const sessions = new DshSessionRunner(
    ctx,
    sessionIdForGroup,
    logger,
    Number(config.sessionTimeoutMs) || 120_000,
  );

  const sendGroupMessage: GroupReply["sendGroupMessage"] = async (input) => {
    if (exclusive?.isActive()) {
      const result = await exclusive.sendGroupMessage(input);
      // 独占模式下 find bot 失败等本地错误不悄悄改走旧 QQ API，避免两个身份同时发言。
      return result;
    }
    return router.sendGroupMessage(input);
  };
  const replyAdapter = { sendGroupMessage };

  const sendPlanReply = async (groupOpenId: string, recent: BufferRecord[], raw: string): Promise<boolean> => {
    // 决策与批决策提示词要求只输出 JSON 计划；没有合格计划就保持沉默，
    // 不能把模型的判断理由或半截 JSON 当群聊正文发出去。
    const plan = parseReplyPlan(raw, recent);
    if (!plan.pass || !plan.content) {
      logger.debug?.(
        `qq-group-listener: stay quiet group=${groupOpenId} pass=${plan.pass} reason=${plan.reason}`,
      );
      return false;
    }
    const target =
      recent.find((rec) => plan.messageId && rec.messageId === plan.messageId) ??
      recent.find((rec) => plan.quoteId && rec.quoteId === plan.quoteId);
    const result = await sendGroupMessage({
      groupOpenId,
      content: plan.content,
      ...(plan.quoteId ? { quoteId: plan.quoteId } : {}),
      ...(target
        ? { replyToMessageId: target.messageId, replyToTimestampMs: target.timestampMs }
        : {}),
    });
    if (!result.sent) {
      logger.warn?.(
        `qq-group-listener: 群回复发送失败 group=${groupOpenId} ${result.reason ?? ""}`,
      );
    }
    return result.sent;
  };

  const decide: DecisionRunner = async (request: DecisionRequest) => {
    const recent = buffer.readRecent(request.groupOpenId, 20);
    try {
      const raw = await sessions.ask(request.groupOpenId, `${request.prompt}\n\n${DSH_JSON_NOTE}`);
      await sendPlanReply(request.groupOpenId, recent, raw);
    } catch (err) {
      logger.error?.(
        `qq-group-listener: 决策回合失败 group=${request.groupOpenId}: ${err instanceof Error ? err.message : err}`,
      );
    }
  };

  const ask: ModelAsk = async (request: DecisionRequest) => {
    try {
      return await sessions.ask(request.groupOpenId, request.prompt);
    } catch (err) {
      logger.error?.(
        `qq-group-listener: 主动对话模型失败 group=${request.groupOpenId}: ${err instanceof Error ? err.message : err}`,
      );
      throw err;
    }
  };

  /**
   * 独占收件模式下，@ 等 wake=true 的消息不再经过 dsh-im 原生桥接。
   * 插件把原消息送进该群绑定的 DSH 会话，再把回复按原消息路由发回 QQ 群。
   */
  const wakeInExclusive = async (msg: InboundMessage): Promise<void> => {
    // 群历史轮询模式仍由 dsh-im 原生桥接处理 @，这里不重复提交回合。
    if (!exclusive?.isActive()) return;
    const recent = buffer.readRecent(msg.groupOpenId, 20);
    // 独占模式不经过 dsh-im 原生桥接，来源增强不会自动加；这里给会话补上发言者标签，
    // 模型才知道是群里哪位成员在说话（昵称和 OpenID 对应 dsh-im 来源块里的 senderId/senderName）。
    const speaker = formatMemberLabel(msg.memberName, msg.memberOpenId);
    const prompt = speaker === "未知成员" ? msg.text : `${speaker}: ${msg.text}`;
    try {
      // 带上与 dsh-im 原生 QQ 通道一致的来源块，模型才能像在 IM 会话里一样分辨发送者；
      // dsh-im 的 injected-context 会在 pre-step 把它拆成 plugin:dsh-im 来源提示。
      const raw = await sessions.ask(msg.groupOpenId, prompt, {
        source: {
          channel: "qq",
          conversationType: "group",
          senderId: msg.memberOpenId,
          senderName: msg.memberName,
          chatId: msg.groupOpenId,
          botId: exclusive.botIdForGroup(msg.groupOpenId),
        },
      });
      const plan = parseSessionReply(raw, recent);
      if (!plan.pass || !plan.content) {
        logger.debug?.(
          `qq-group-listener: wake stay quiet group=${msg.groupOpenId} pass=${plan.pass} reason=${plan.reason}`,
        );
        return;
      }
      const target =
        recent.find((rec) => plan.messageId && rec.messageId === plan.messageId) ??
        recent.find((rec) => plan.quoteId && rec.quoteId === plan.quoteId);
      const result = await sendGroupMessage({
        groupOpenId: msg.groupOpenId,
        content: plan.content,
        ...(plan.quoteId ? { quoteId: plan.quoteId } : {}),
        replyToMessageId: target?.messageId ?? msg.messageId,
        replyToTimestampMs: target?.timestampMs ?? msg.timestampMs,
      });
      if (!result.sent) {
        logger.warn?.(
          `qq-group-listener: wake 回复发送失败 group=${msg.groupOpenId} ${result.reason ?? ""}`,
        );
      }
    } catch (err) {
      logger.error?.(
        `qq-group-listener: wake 回合失败 group=${msg.groupOpenId}: ${err instanceof Error ? err.message : err}`,
      );
    }
  };

  const intake = new Intake(
    registry,
    buffer,
    stateDir,
    router,
    logger,
    defaultAppId,
    router,
    decide,
    ask,
    replyAdapter,
    wakeInExclusive,
  );

  const disposers: Array<() => void> = [];
  const pushDisposer = (value: unknown) => {
    if (typeof value === "function") disposers.push(value as () => void);
  };

  // 群历史轮询切到独占收件时，用同一份 messageId 集合防止同一条消息被处理两次。
  const handledMessageKeys = new Set<string>();
  const claimMessage = (key: string): boolean => {
    if (handledMessageKeys.has(key)) return false;
    handledMessageKeys.add(key);
    while (handledMessageKeys.size > 5000) {
      const first = handledMessageKeys.values().next().value;
      if (typeof first !== "string") break;
      handledMessageKeys.delete(first);
    }
    return true;
  };

  const ensureExclusiveInstance = (service: DshImService): DshImExclusiveConsumer => {
    if (!exclusive) {
      exclusive = new DshImExclusiveConsumer(
        service,
        async (consumed) => {
          const dispatch = consumed.event;
          router.noteGroupBot(consumed.groupOpenId, consumed.botId);
          if (dispatch.senderId) knownMemberIds.add(dispatch.senderId);
          if (!registry.getForGroup(consumed.groupOpenId)) return;
          if (!claimMessage(`qq:${consumed.groupOpenId}:${dispatch.messageId}`)) return;
          try {
            await intake.handle(dispatch);
          } catch (err) {
            logger.error?.(
              `qq-group-listener: 独占事件处理失败 group=${consumed.groupOpenId}: ${err instanceof Error ? err.message : err}`,
            );
            throw err;
          }
        },
        { resolveBotIdForGroup: (group) => router.botIdForGroup(group), logger },
      );
    }
    return exclusive;
  };

  // activeIds：会话绑定的群里出现过的人，用来在未配置 botMentionIds 时排除 @ 其他人。
  let lastRowId: number | null = null;
  let cleanedUp = false;

  const hydrateBuffer = (): void => {
    const bindings = registry.listBindings().groups;
    const maxHydrate = Math.max(1, Math.min(Number(config.maxHydrateMessages) || CONTEXT_MESSAGE_CAP, 500));
    for (const group of Object.keys(bindings)) {
      const pack = registry.getForGroup(group);
      if (!pack) continue;
      // 已有缓冲时要回看足够多的群历史，才能把旧的 `[file]` 占位补成附件正文。
      const lookback = Math.max(maxHydrate, buffer.lineCount(group));
      const recent = history.recent(group, Math.min(lookback, 500));
      for (const row of recent) {
        if (row.senderId) knownMemberIds.add(row.senderId);
        // 重启后不必等到下一条新消息，也能记下群所属的 QQ 应用（多机器人时用于选对密钥）。
        router.noteGroupScope(group, row.platformScope);
      }
      if (recent.length === 0) {
        gate.refresh(group, pack);
        continue;
      }
      if (buffer.lineCount(group) > 0) {
        // 旧缓冲里的纯附件消息只有 `[file]`。启动时用 dsh-im 附件表补上文件名和本地路径。
        const texts = new Map(recent.map((row) => [row.platformMessageId, formatHistoryText(row)]));
        const rewritten = buffer.replaceTexts(group, texts);
        if (rewritten > 0) {
          logger.info?.(`qq-group-listener: 已补全 ${rewritten} 条缓冲附件正文 group=${group}`);
        }
        // 旧缓冲没有成员昵称；启动时用群历史的 sender_name 补齐，唤醒上下文才分得清是谁。
        const names = new Map(
          recent
            .map((row) => [row.platformMessageId, row.senderName.trim()] as const)
            .filter(([, name]) => Boolean(name)),
        );
        const named = buffer.replaceMemberNames(group, names);
        if (named > 0) {
          logger.info?.(`qq-group-listener: 已补全 ${named} 条缓冲成员昵称 group=${group}`);
        }
        gate.refresh(group, pack);
        continue;
      }
      let lastRecord: BufferRecord | null = null;
      for (const row of recent) {
        const text = formatHistoryText(row);
        const mentioned = detectMentioned(row.text, botMentionIds, knownMemberIds, defaultAppId);
        const senderName = row.senderName.trim();
        const record: BufferRecord = {
          messageId: row.platformMessageId,
          groupOpenId: group,
          memberOpenId: row.senderId,
          ...(senderName ? { memberName: senderName } : {}),
          text,
          mentioned,
          timestampMs: row.sentAt || row.receivedAt || Date.now(),
          packId: pack.id,
          matchedRule: mentioned ? "mention" : "default",
          kind: "message",
        };
        try {
          buffer.append(record);
          lastRecord = record;
        } catch (err) {
          logger.error?.(
            `qq-group-listener: 初始化群 ${group} 缓冲失败: ${err instanceof Error ? err.message : err}`,
          );
        }
      }
      if (lastRecord) {
        const lines = buffer.lineCount(group);
        buffer.setCursor(group, {
          lastMessageId: lastRecord.messageId,
          lastTimestampMs: lastRecord.timestampMs,
          consumedLines: lines,
          lastDecisionAtMs: Date.now(),
        });
      }
      gate.refresh(group, pack);
      logger.info?.(`qq-group-listener: 已用 ${recent.length} 条近期群聊补全唤醒上下文 group=${group}`);
    }
  };

  const refreshSessionState = (): void => {
    try {
      scanQqSessionState(qqRoot, sessionToGroup);
    } catch {
      /* ignore */
    }
  };

  const ensureHistoryReady = (): void => {
    if (lastRowId !== null) return;
    if (!history.available()) return;
    const latest = history.latestRowId();
    if (latest === null) return;
    lastRowId = latest;
    refreshSessionState();
    hydrateBuffer();
    logger.info?.(
      `qq-group-listener: 群历史游标就绪 cursor=${latest} groups=${Object.keys(registry.listBindings().groups).length}`,
    );
  };

  // 初始 session 映射与历史补全尽量同步完成，首个群会话的系统提示词组装时即可拿到上下文。
  if (config.sessionBindings !== false) refreshSessionState();
  ensureHistoryReady();

  if (config.sessionBindings !== false) {
    try {
      pushDisposer(
        ctx.on?.(
          "dsh-im/session-pre-bind",
          (binding: any) => {
            try {
              const channel = String(binding?.channel ?? "");
              if (channel !== "qq" && channel !== "qqbot") return;
              const chatType = String(binding?.chatType ?? "");
              const keyGroup = groupFromConversationKey(String(binding?.conversationKey ?? ""));
              const chatId = String(binding?.chatId ?? "").trim().toUpperCase();
              const group = keyGroup || (chatType === "group" ? chatId : "");
              const sessionId = binding?.sessionId;
              if (group && typeof sessionId === "string" && sessionId) {
                sessionToGroup.set(sessionId, group);
              }
            } catch {
              /* ignore malformed event */
            }
          },
          { global: true },
        ),
      );
    } catch {
      /* 新版本或精简宿主可能没有这个事件 */
    }
    try {
      pushDisposer(
        ctx.on?.(
          "dsh-im/session-unbind",
          (binding: any) => {
            try {
              const sessionId = binding?.sessionId;
              if (typeof sessionId !== "string" || !sessionId) return;
              const group =
                groupFromConversationKey(String(binding?.conversationKey ?? "")) ||
                String(binding?.chatId ?? "").trim().toUpperCase();
              if (!group || sessionToGroup.get(sessionId) === group) {
                sessionToGroup.delete(sessionId);
              }
            } catch {
              /* ignore */
            }
          },
          { global: true },
        ),
      );
    } catch {
      /* ignore */
    }
  }

  const resolveGroupForAssembly = (assembly: any): string => {
    const sessionId = assembly?.agent?.session?.id ?? assembly?.session?.id;
    if (typeof sessionId !== "string" || !sessionId) return "";
    const known = sessionToGroup.get(sessionId);
    if (known) return known;
    try {
      const dshIm = (ctx.get?.("dshIm") ?? ctx.dshIm) as
        | {
            describeConversationSync?: (sid: string) =>
              | { channel?: string; chatType?: string; chatId?: string; conversationKey?: string }
              | null
              | undefined;
          }
        | undefined;
      const described = dshIm?.describeConversationSync?.(sessionId);
      if (described) {
        const channel = String(described.channel ?? "");
        if (channel === "qq" || channel === "qqbot") {
          const group =
            groupFromConversationKey(String(described.conversationKey ?? "")) ||
            (described.chatType === "group" ? String(described.chatId ?? "").trim().toUpperCase() : "");
          if (group) {
            sessionToGroup.set(sessionId, group);
            return group;
          }
        }
      }
    } catch {
      /* ignore */
    }
    return "";
  };

  try {
    pushDisposer(
      ctx.systemPrompt?.context?.({
        name: "qq-group-listener:wake-context",
        order: 126,
        // 群聊原文可能包含 {{...}}，必须按字面量保留，不能让系统提示词做变量插值。
        interpolate: false,
        text: (assembly: any) => {
          try {
            const group = resolveGroupForAssembly(assembly);
            if (!group) return "";
            const pack = registry.getForGroup(group);
            if (!pack || pack.wakeContext?.enabled === false) return "";
            const opts = pack.wakeContext ?? {};
            const requested = Number(opts.maxMessages) || CONTEXT_MESSAGE_CAP;
            const cap = Math.max(
              1,
              Math.min(requested, Number(config.wakeContextMaxMessages) || CONTEXT_MESSAGE_CAP),
            );
            const recent = buffer.readRecent(group, cap);
            const text = formatWakeContext(recent, { ...opts, maxMessages: cap });
            if (!text) return "";
            logger.debug?.(`qq-group-listener: wake-context group=${group} lines=${recent.length}`);
            return text;
          } catch (err) {
            logger.warn?.(
              `qq-group-listener: 组装唤醒上下文失败: ${err instanceof Error ? err.message : err}`,
            );
            return "";
          }
        },
      }),
    );
  } catch (err) {
    logger.warn?.(
      `qq-group-listener: 注册唤醒上下文失败: ${err instanceof Error ? err.message : err}`,
    );
  }

  try {
    pushDisposer(
      registerSettingsRpc(ctx, {
        rootDir,
        dataDir,
        dryRun,
        registry,
        buffer,
        gate,
        sessionForGroup: sessionIdForGroup,
      }),
    );
  } catch (err) {
    logger.warn?.(
      `qq-group-listener: 注册设置页接口失败: ${err instanceof Error ? err.message : err}`,
    );
  }

  // qq_group_policy 管理工具
  try {
    if (typeof ctx.tools?.register !== "function") {
      logger.warn?.("qq-group-listener: ctx.tools.register 不可用，未注册 qq_group_policy");
    } else {
      const policyTool = createPolicyToolHandlers({ registry, buffer, logger });
      pushDisposer(
        ctx.tools.register({
          name: policyTool.name,
          description: policyTool.description,
          parameters: policyTool.parameters,
          output: {
            schema: { type: "object", additionalProperties: true },
            render: (_args: unknown, value: unknown) => [
              { type: "text", text: JSON.stringify(value, null, 2) },
            ],
          },
          async execute(args: unknown) {
            const params =
              args && typeof args === "object" ? (args as Record<string, unknown>) : {};
            const result = await policyTool.execute(
              "qq_group_policy",
              params as unknown as Parameters<typeof policyTool.execute>[1],
            );
            const details = (result as { details?: unknown }).details ?? {};
            return JSON.parse(JSON.stringify(details)) as Record<string, unknown>;
          },
        }),
      );
    }
  } catch (err) {
    logger.warn?.(
      `qq-group-listener: 注册 qq_group_policy 失败: ${err instanceof Error ? err.message : err}`,
    );
  }

  const pollOnce = async (): Promise<boolean> => {
    ensureHistoryReady();
    if (lastRowId === null) return false;
    const rows = history.fetchSince(lastRowId, 200);
    if (rows.length === 0) return false;
    for (const row of rows) {
      lastRowId = Math.max(lastRowId, row.rowid);
      if (row.senderId) knownMemberIds.add(row.senderId);
      const group = row.platformGroupId;
      if (!group) continue;
      router.noteGroupScope(group, row.platformScope);
      if (!registry.getForGroup(group)) continue;
      if (!claimMessage(`qq:${group}:${row.platformMessageId}`)) continue;
      const mentioned = detectMentioned(row.text, botMentionIds, knownMemberIds, defaultAppId);
      const senderName = row.senderName.trim();
      const event: DispatchEvent = {
        body: formatHistoryText(row),
        senderId: row.senderId,
        ...(senderName ? { senderName } : {}),
        // Intake 仍从 sessionKey 的 :group: 段取群号。这里合成内部键，不是 OpenClaw 会话键。
        sessionKey: `qqbot:group:${group}`,
        isGroup: true,
        messageId: row.platformMessageId,
        rawEventType: mentioned ? "GROUP_AT_MESSAGE_CREATE" : "GROUP_MESSAGE_CREATE",
        mentions: mentioned ? [{ is_you: true }] : [],
        timestamp: row.sentAt || row.receivedAt || Date.now(),
        channel: "qq",
      };
      try {
        // DSH 不能在入站前吞掉消息。handle 的返回值只留给旧测试；
        // 未 @ 的群消息本来就不会被 dsh-im 送进会话。
        await intake.handle(event);
      } catch (err) {
        logger.error?.(
          `qq-group-listener: 处理群消息失败 group=${group}: ${err instanceof Error ? err.message : err}`,
        );
      }
    }
    return true;
  };

  let pollInFlight: Promise<boolean> | null = null;
  const runPollOnce = (): Promise<boolean> => {
    if (pollInFlight) return pollInFlight;
    const task = pollOnce()
      .catch((err) => {
        logger.error?.(
          `qq-group-listener: 群历史轮询失败: ${err instanceof Error ? err.message : err}`,
        );
        return false;
      })
      .finally(() => {
        if (pollInFlight === task) pollInFlight = null;
      });
    pollInFlight = task;
    return task;
  };

  const exclusiveBotIds = (qqBots: Array<{ botId: string; channel: string }>): string[] => {
    const desired = new Set<string>();
    const groups = registry.listBindings().groups;
    const appIds = new Set<string>();
    for (const group of Object.keys(groups)) {
      const appId = router.appIdForGroup(group);
      if (appId) appIds.add(appId);
    }
    for (const appId of appIds) {
      const botId = router.botIdForAppId(appId);
      if (botId) desired.add(botId);
    }
    if (desired.size === 0 && qqBots.length === 1) desired.add(qqBots[0]!.botId);
    return [...desired];
  };

  let exclusiveStarting = false;
  let exclusiveNextAttemptAt = 0;
  let exclusiveNoticeLogged = false;
  let exclusiveFailureLoggedAt = 0;

  const reconcileExclusive = async (): Promise<void> => {
    if (inboundMode === "history" || cleanedUp || exclusiveStarting) return;
    let service: DshImService | undefined;
    try {
      service = (ctx.get?.("dshIm") ?? ctx.dshIm) as DshImService | undefined;
    } catch {
      service = undefined;
    }
    const supported =
      Boolean(service) &&
      typeof service?.listBots === "function" &&
      typeof service?.consumeInbound === "function" &&
      (typeof service?.inboundVersion !== "number" || service.inboundVersion >= 1);
    if (!supported) {
      if (!exclusiveNoticeLogged) {
        exclusiveNoticeLogged = true;
        logger.info?.("qq-group-listener: dsh-im 暂不支持 QQ 独占文本收件，继续轮询群历史");
      }
      exclusiveNextAttemptAt = Date.now() + 10_000;
      return;
    }
    exclusiveStarting = true;
    try {
      const bots = await service!.listBots!();
      const qqBots = (Array.isArray(bots) ? bots : []).filter(
        (bot) => bot && bot.channel === "qq" && typeof bot.botId === "string" && bot.botId,
      );
      const desired = exclusiveBotIds(qqBots);
      if (desired.length === 0) {
        // 还没绑定群或找不到对应机器人时继续轮询群历史，稍后再试。
        exclusiveNextAttemptAt = Date.now() + 5_000;
        return;
      }
      const consumer = ensureExclusiveInstance(service!);
      const missing = desired.filter((botId) => !consumer.hasConsumer(botId));
      if (missing.length === 0) return;
      ensureHistoryReady();
      if (!consumer.isActive() && lastRowId !== null) {
        // 切换前先把群历史里已落盘但未处理的行处理完，避免切换窗口漏消息。
        for (let i = 0; i < 20; i++) {
          if (!(await runPollOnce())) break;
        }
      }
      for (const botId of missing) {
        if (cleanedUp) return;
        try {
          const ok = await consumer.subscribeBot(botId);
          if (!ok) {
            logger.info?.(
              `qq-group-listener: QQ 机器人 ${botId} 未声明独占收件或校验回复能力，跳过接管`,
            );
          }
        } catch (err) {
          const now = Date.now();
          if (now - exclusiveFailureLoggedAt > 60_000) {
            exclusiveFailureLoggedAt = now;
            logger.warn?.(
              `qq-group-listener: 接管 QQ 独占收件失败 bot=${botId}: ${err instanceof Error ? err.message : err}`,
            );
          }
        }
      }
      if (consumer.isActive()) {
        logger.info?.(
          `qq-group-listener: 已启用 dsh-im 独占收件 bots=${consumer.activeBotIds().join(",")}`,
        );
      } else {
        exclusiveNextAttemptAt = Date.now() + 10_000;
      }
    } catch (err) {
      const now = Date.now();
      if (now - exclusiveFailureLoggedAt > 60_000) {
        exclusiveFailureLoggedAt = now;
        logger.warn?.(
          `qq-group-listener: 独占收件准备失败: ${err instanceof Error ? err.message : err}`,
        );
      }
      exclusiveNextAttemptAt = Date.now() + 10_000;
    } finally {
      exclusiveStarting = false;
    }
  };

  let batchBusy = false;
  const batchNextAttemptAt = new Map<string, number>();
  const batchLastPollAt = new Map<string, number>();
  const sweepBatches = async (nowMs: number): Promise<void> => {
    const groups = registry.listBindings().groups;
    for (const group of Object.keys(groups)) {
      if (cleanedUp) return;
      const pack = registry.getForGroup(group);
      if (!pack) continue;
      if (!pack.batchDecision) {
        gate.refresh(group, pack, nowMs);
        continue;
      }
      // 批决策巡检周期来自策略包的 batchDecision.pollEveryMinutes（旧版由 cron 每分钟触发）。
      const pollEveryMs = Math.max(1, Number(pack.batchDecision.pollEveryMinutes) || 1) * 60_000;
      const lastPollAt = batchLastPollAt.get(group) ?? 0;
      if (lastPollAt > 0 && nowMs - lastPollAt < pollEveryMs) continue;
      batchLastPollAt.set(group, nowMs);
      if ((batchNextAttemptAt.get(group) ?? 0) > nowMs) continue;
      const status = gate.refresh(group, pack, nowMs);
      if (!status.ready) continue;

      const snapshot = buffer.readSince(group);
      const records = snapshot.records;
      if (records.length === 0) {
        buffer.acknowledgeDecision(
          group,
          { ...snapshot.nextCursor, lastDecisionAtMs: Date.now() },
          Date.now(),
        );
        gate.refresh(group, pack, Date.now());
        continue;
      }
      const promptRecords = records.slice(-CONTEXT_MESSAGE_CAP);
      if (records.length > promptRecords.length) {
        logger.warn?.(
          `qq-group-listener: 批决策待处理 ${records.length} 条，仅把最近 ${promptRecords.length} 条交给模型 group=${group}`,
        );
      }
      try {
        logger.info?.(
          `qq-group-listener: 开始批决策 group=${group} pending=${status.pendingCount} reasons=${status.reasons.join(",")}`,
        );
        const prompt = `${buildDecisionPrompt({
          groupOpenId: group,
          reason: `batch:${status.reasons.join("+") || "ready"}`,
          excerpt: formatProactiveExcerpt(promptRecords, { omitHeavy: true }),
          policyPrompt: readDecisionPrompt(pack),
        })}\n\n${DSH_JSON_NOTE}`;
        const raw = await sessions.ask(group, prompt);
        await sendPlanReply(group, promptRecords, raw);
        // 只推进到本次读取时的行数，模型思考期间新到的消息留给下一轮。
        buffer.acknowledgeDecision(
          group,
          { ...snapshot.nextCursor, lastDecisionAtMs: Date.now() },
          Date.now(),
        );
        gate.refresh(group, pack, Date.now());
      } catch (err) {
        batchNextAttemptAt.set(group, Date.now() + 5 * 60_000);
        logger.error?.(
          `qq-group-listener: 批决策失败 group=${group}: ${err instanceof Error ? err.message : err}`,
        );
      }
    }
  };

  const pollIntervalMs = Math.max(200, Number(config.pollIntervalMs) || 1000);
  const sweepIntervalMs = Math.max(1000, Number(config.sweepIntervalMs) || 60_000);

  const pollTimer = setInterval(() => {
    if (cleanedUp || exclusiveStarting || exclusive?.isActive()) return;
    if (inboundMode === "auto" && Date.now() >= exclusiveNextAttemptAt) {
      exclusiveNextAttemptAt = Date.now() + 2_000;
      void reconcileExclusive();
      if (exclusiveStarting) return;
    }
    void runPollOnce();
  }, pollIntervalMs);
  pollTimer.unref?.();

  const sweepTimer = setInterval(() => {
    if (cleanedUp) return;
    if (inboundMode === "auto" && !exclusiveStarting) {
      // 策略包热重载或新绑定可能让新的机器人需要接管，巡检时补一次。
      void reconcileExclusive();
    }
    const nowMs = Date.now();
    try {
      intake.sweepProactive(nowMs);
    } catch (err) {
      logger.error?.(
        `qq-group-listener: 主动对话巡检失败: ${err instanceof Error ? err.message : err}`,
      );
    }
    if (batchBusy) return;
    batchBusy = true;
    void sweepBatches(nowMs)
      .catch((err) => {
        logger.error?.(
          `qq-group-listener: 批决策巡检失败: ${err instanceof Error ? err.message : err}`,
        );
      })
      .finally(() => {
        batchBusy = false;
      });
  }, sweepIntervalMs);
  sweepTimer.unref?.();

  const cleanup = (): void => {
    if (cleanedUp) return;
    cleanedUp = true;
    clearInterval(pollTimer);
    clearInterval(sweepTimer);
    try {
      exclusive?.close();
    } catch {
      /* ignore */
    }
    exclusive = undefined;
    handledMessageKeys.clear();
    for (const dispose of disposers.reverse()) {
      try {
        dispose();
      } catch {
        /* ignore */
      }
    }
    disposers.length = 0;
    history.close();
  };
  if (typeof ctx.effect === "function") {
    ctx.effect(() => cleanup, "qq-group-listener");
  } else {
    process.once("exit", cleanup);
  }

  if (inboundMode === "auto") {
    // 不阻塞插件加载：dsh-im 服务可能晚一点才提供，失败时由轮询定时器重试。
    void reconcileExclusive();
  }

  logger.info?.(
    `qq-group-listener ready (DSH): root=${rootDir} data=${dataDir} groups=${Object.keys(registry.listBindings().groups).length} dryRun=${dryRun} botIds=${botMentionIds.size} inbound=${inboundMode} poll=${pollIntervalMs}ms sweep=${sweepIntervalMs}ms`,
  );
}

export default { name, inject, apply };
