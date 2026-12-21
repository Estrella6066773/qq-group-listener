/**
 * Intake：QQ 群入站消息 → InboundMessage + RouteDecision 副作用。
 * 联动：PackRegistry → PolicyRouter → BufferStore / StateStore / MuteAction / RecallAction。
 *
 * 静默自动化：keyword 可 wake=false + onHit=countAndMaybeMute → 达阈自动禁言；
 * recallHitMessage=true → 立即撤回该条（官方 DELETE，须管理员且通常 <2 分钟）。
 * 均不为此唤醒即时 agent；成功后写入 mute_event / recall_event 供批决策阅读。
 *
 * 注意：失败时 fail-open（返回 undefined，不吞消息）；群 OpenID 必须大写。
 * 注意：OpenClaw 曾用 before_dispatch 返回 `{ handled: true }` 吞掉入站。
 * DSH 没有这个钩子，轮询发生在 dsh-im 已经决定是否送进会话之后。
 * 下面的返回值留给旧测试；DSH 适配层忽略它。未 @ 的消息由 dsh-im 自己不投递。
 */

import path from "node:path";
import { presentImagesForRead } from "./image-fit.js";

import { evaluate } from "./policy/router.js";
import { isMentioned } from "./policy/matchers.js";
import type { PackRegistry } from "./policy/load.js";
import { buildDecisionPrompt, readDecisionPrompt, type DecisionRunner, type ModelAsk } from "./decision.js";
import { CONTEXT_MESSAGE_CAP, formatWakeContext } from "./wake-context.js";
import {
  evaluateProactive,
  formatProactiveExcerpt,
} from "./policy/gates.js";
import {
  buildAiGatePrompt,
  buildReadBackPrompt,
  buildSpeakPrompt,
  extractQuoteId,
  parseReplyPlan,
  SUMMON_REPLY_QUESTION,
  type ReplyPlan,
} from "./proactive-reply.js";
import type { GroupReply } from "./actions/reply.js";
import { BufferStore } from "./store/buffer.js";
import { BatchGate } from "./store/batch-gate.js";
import { ChanceStore } from "./store/chance-state.js";
import { ProactiveStore } from "./store/proactive-state.js";
import { StateStore, stateFileForGroup } from "./store/state.js";
import type { MuteAction } from "./actions/mute.js";
import { buildMuteEventRecord } from "./actions/mute-event.js";
import type { RecallAction } from "./actions/recall.js";
import { buildRecallEventRecord } from "./actions/recall-event.js";
import type { BufferRecord, InboundMessage, PolicyPack, RouteDecision } from "./types.js";

/** Intake 只依赖动作对象上的这几个方法，由 DSH 适配层传入。 */
export type MuteLike = Pick<MuteAction, "maybeMute">;
export type RecallLike = Pick<RecallAction, "recallMessage">;
export type GroupReplyLike = Pick<GroupReply, "sendGroupMessage">;

export type IntakeLogger = {
  debug?: (msg: string) => void;
  info?: (msg: string) => void;
  warn?: (msg: string) => void;
  error?: (msg: string) => void;
};

export type DispatchEvent = {
  body?: string;
  content?: string;
  senderId?: string;
  /** 发送者群昵称（dsh-im 独占事件 actor.name / 群历史 sender_name）。 */
  senderName?: string;
  sessionKey?: string;
  isGroup?: boolean;
  messageId?: string;
  id?: string;
  rawEventType?: string;
  /**
   * OpenClaw QQ 入站曾带 message_scene.ext 里的 msg_idx=REFIDX_…。
   * dsh-im 的 QQ 群历史目前不保存引用索引，DSH 路径上这个字段通常为空。
   */
  message_scene?: { ext?: unknown };
  messageScene?: { ext?: unknown };
  raw?: unknown;
  mentions?: Array<{ is_you?: boolean }>;
  /** dsh-im 独占收件事直接给出的 @ 判断，优先于从正文猜。 */
  mentioned?: boolean;
  timestamp?: number;
  /**
   * 入站渠道。DSH / dsh-im 使用 "qq"；旧测试仍可能写 "qqbot"。
   * OpenClaw Control UI 的 "webchat" 在 DSH 里不会出现，守卫只挡误入的操作员输入。
   */
  channel?: string;
};

export type DispatchCtx = {
  sessionKey?: string;
  channelId?: string;
};

export function normalizeGroupKey(raw: unknown): string {
  return String(raw ?? "").trim().toUpperCase();
}

export function groupIdFromSessionKey(sessionKey: unknown): string {
  const m = /:group:([^:]+)/i.exec(String(sessionKey ?? ""));
  return m ? normalizeGroupKey(m[1]) : "";
}

/**
 * 只接受 QQ 群真实入站。
 * DSH 适配层写 channel=qq；旧测试和旧配置仍可能写 qqbot。
 * OpenClaw 的 webchat / Control UI 守卫在 DSH 里用不到，但空渠道和非 QQ 渠道仍拒绝，避免误把操作员输入当群消息。
 */
export function isQqbotInboundChannel(channel: unknown): boolean {
  const ch = String(channel ?? "")
    .trim()
    .toLowerCase();
  return ch === "qq" || ch.startsWith("qq:") || ch === "qqbot" || ch.startsWith("qqbot:");
}

export function toInbound(
  event: DispatchEvent,
  ctx: DispatchCtx | undefined,
  appId?: string,
): InboundMessage | null {
  const sessionKey = ctx?.sessionKey ?? event.sessionKey;
  const channel = event.channel ?? ctx?.channelId;
  // OpenClaw Control UI：群会话里打字时 sessionKey 仍含 :group:，但 channel=webchat。
  // DSH 没有这条路径；守卫仍只放行 qq / qqbot，避免误处理。
  if (!isQqbotInboundChannel(channel)) return null;

  const groupOpenId = groupIdFromSessionKey(sessionKey);
  const isGroup = event.isGroup === true || Boolean(groupOpenId);
  if (!isGroup || !groupOpenId) return null;

  const text = String(event.body ?? event.content ?? "");
  const mentioned = isMentioned({
    mentioned: event.mentioned,
    rawEventType: event.rawEventType,
    mentions: event.mentions,
    text,
    appId,
  });

  const memberName = String(event.senderName ?? "").trim();
  return {
    messageId: String(event.messageId ?? event.id ?? `${groupOpenId}:${Date.now()}`),
    groupOpenId,
    memberOpenId: String(event.senderId ?? ""),
    ...(memberName ? { memberName } : {}),
    text,
    mentioned,
    timestampMs: Number(event.timestamp) || Date.now(),
    raw: event,
  };
}

export class Intake {
  private states = new Map<string, StateStore>();
  private gate: BatchGate;
  private chances: ChanceStore;
  private proactives: ProactiveStore;

  constructor(
    private registry: PackRegistry,
    private buffer: BufferStore,
    private stateDir: string,
    private mute: MuteLike,
    private logger: IntakeLogger = {},
    private appId?: string,
    private recall?: RecallLike,
    private onDecide?: DecisionRunner,
    private ask?: ModelAsk,
    private reply?: GroupReplyLike,
    /**
     * 独占收件模式下，@ 等 wake=true 的消息由插件自己送进群会话并回复。
     * 群历史轮询模式不设置，继续由 dsh-im 原生桥接处理 @。
     */
    private onWake?: (msg: InboundMessage) => Promise<void> | void,
  ) {
    this.gate = new BatchGate(buffer);
    this.chances = new ChanceStore(stateDir);
    this.proactives = new ProactiveStore(stateDir);
  }

  private stateFor(groupOpenId: string, timezone: string): StateStore {
    const key = groupOpenId.toUpperCase();
    let s = this.states.get(key);
    if (!s) {
      s = new StateStore(stateFileForGroup(this.stateDir, key), timezone);
      this.states.set(key, s);
    }
    return s;
  }

  private appendAndRefreshGate(
    rec: BufferRecord,
    pack: { id: string; batchDecision?: unknown },
    groupOpenId: string,
    atMs: number,
  ): void {
    try {
      this.buffer.append(rec);
      const status = this.gate.refresh(groupOpenId, pack as never, atMs);
      if (status.ready) {
        this.logger.info?.(
          `qq-group-listener: batch ready group=${groupOpenId} reasons=${status.reasons.join(",")}`,
        );
      }
    } catch (err) {
      this.logger.error?.(
        `qq-group-listener: buffer append failed: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  /**
   * 处理入站。
   * OpenClaw 曾把返回值当作 before_dispatch 的结果：`{ handled: true }` 吞掉，`undefined` 放行唤醒。
   * DSH 没有这个钩子；调用方忽略返回值。wake=false 只表示插件自己不另开回合。
   */
  async handle(
    event: DispatchEvent,
    ctx?: DispatchCtx,
  ): Promise<{ handled: true } | undefined> {
    const msg = toInbound(event, ctx, this.appId);
    if (!msg) return undefined;

    const pack = this.registry.getForGroup(msg.groupOpenId);
    if (!pack) {
      // unbound group → do not interfere
      return undefined;
    }

    const chanceState = pack.route.chance ? this.chances.load(msg.groupOpenId) : undefined;
    const decision = evaluate(msg, pack, {
      nowMs: msg.timestampMs,
      ...(chanceState ? { chanceState } : {}),
    });
    if (decision.chanceState) this.chances.save(msg.groupOpenId, decision.chanceState);
    this.logger.debug?.(
      `qq-group-listener: group=${msg.groupOpenId} rule=${decision.matchedRule} ` +
        `behavior=${decision.behavior} wake=${decision.wake} buffer=${decision.buffer} ` +
        `kw=[${decision.matchedKeywords.join(",")}]`,
    );

    const quoteId = extractQuoteId(event);
    if (decision.buffer) {
      const rec: BufferRecord = {
        messageId: msg.messageId,
        groupOpenId: msg.groupOpenId,
        memberOpenId: msg.memberOpenId,
        ...(msg.memberName ? { memberName: msg.memberName } : {}),
        text: msg.text,
        mentioned: msg.mentioned,
        timestampMs: msg.timestampMs,
        packId: pack.id,
        matchedRule: decision.matchedRule,
        kind: "message",
        ...(quoteId ? { quoteId } : {}),
      };
      this.appendAndRefreshGate(rec, pack, msg.groupOpenId, msg.timestampMs);
    }

    // 次数在任何 await 之前推进，避免两条入站交错时把同一扇门走两次。
    let proactiveJob: (() => void) | undefined;
    try {
      proactiveJob = this.prepareProactive(pack, msg, decision);
    } catch (err) {
      this.logger.error?.(
        `qq-group-listener: proactive gate failed: ${err instanceof Error ? err.message : err}`,
      );
    }

    for (const action of decision.actions) {
      if (action.type === "recallMessage" && this.recall) {
        const result = await this.recall.recallMessage(msg.groupOpenId, msg.messageId);
        if (result.recalled) {
          const recallRec = buildRecallEventRecord({
            groupOpenId: msg.groupOpenId,
            memberOpenId: msg.memberOpenId,
            ...(msg.memberName ? { memberName: msg.memberName } : {}),
            packId: pack.id,
            matchedRule: decision.matchedRule,
            timestampMs: Date.now(),
            messageId: msg.messageId,
            keywords: action.matchedKeywords,
          });
          this.appendAndRefreshGate(recallRec, pack, msg.groupOpenId, recallRec.timestampMs);
        }
      }
      if (action.type === "countAndMaybeMute" && pack.mute) {
        const state = this.stateFor(msg.groupOpenId, pack.mute.timezone);
        const windowMs = pack.mute.windowMinutes * 60 * 1000;
        const { count, isNew } = state.recordHit(
          msg.memberOpenId,
          msg.messageId,
          msg.timestampMs,
          windowMs,
        );
        state.save();
        this.logger.info?.(
          `qq-group-listener: keyword hit [${action.matchedKeywords.join(", ")}] ` +
            `member=${msg.memberOpenId} window=${count} new=${isNew}`,
        );
        if (isNew) {
          const result = await this.mute.maybeMute({
            groupOpenId: msg.groupOpenId,
            memberOpenId: msg.memberOpenId,
            hitCount: count,
            policy: pack.mute,
            state,
          });
          // 禁言成功：写入系统记录供批决策阅读，不依赖 wake
          if (result.muted) {
            const muteRec = buildMuteEventRecord({
              groupOpenId: msg.groupOpenId,
              memberOpenId: msg.memberOpenId,
              ...(msg.memberName ? { memberName: msg.memberName } : {}),
              packId: pack.id,
              matchedRule: decision.matchedRule,
              timestampMs: Date.now(),
              seconds: result.seconds,
              keywords: action.matchedKeywords,
              hitCount: count,
              extended: result.extended,
            });
            this.appendAndRefreshGate(muteRec, pack, msg.groupOpenId, muteRec.timestampMs);
          }
        }
      }
    }

    if (proactiveJob) proactiveJob();

    if (decision.wake && this.onWake) {
      try {
        void Promise.resolve(this.onWake(msg)).catch((err) => {
          this.logger.error?.(
            `qq-group-listener: 唤醒回复失败 group=${msg.groupOpenId}: ${err instanceof Error ? err.message : err}`,
          );
        });
      } catch (err) {
        this.logger.error?.(
          `qq-group-listener: 唤醒回复启动失败 group=${msg.groupOpenId}: ${err instanceof Error ? err.message : err}`,
        );
      }
    }

    if (decision.matchedRule === "summon") {
      this.fireSummonReply(pack, msg.groupOpenId);
    }

    if (decision.behavior === "decide") {
      this.fireDecision(pack, msg.groupOpenId, decision);
      return { handled: true };
    }

    if (!decision.wake) {
      return { handled: true };
    }
    return undefined;
  }

  /**
   * 同步推进各管道的次数。开口（概率命中或该问 AI）时返回一个不阻塞入站的任务。
   * 本条若已经在即时回复或单独决策，只计数，不开口。
   */
  private prepareProactive(
    pack: PolicyPack,
    msg: InboundMessage,
    decision: RouteDecision,
  ): (() => void) | undefined {
    if (!pack.proactive) return undefined;
    const nameCall = decision.matchedRule === "summon";
    const silent = !decision.wake && decision.behavior !== "decide" && !nameCall;
    const evaluated = evaluateProactive({
      policy: pack.proactive,
      prev: this.proactives.load(msg.groupOpenId),
      messageId: msg.messageId,
      silent,
      nowMs: msg.timestampMs,
      random: Math.random,
    });
    this.proactives.save(msg.groupOpenId, evaluated.state);
    const opening = evaluated.opening;
    if (!opening) return undefined;
    return () => {
      this.launchOpening(pack, msg.groupOpenId, opening);
    };
  }

  /** 没有新消息时也检查：满一小时且窗口里已有消息，就做一次检定。 */
  sweepProactive(nowMs: number): void {
    const groups = this.registry.listBindings().groups;
    for (const groupOpenId of Object.keys(groups)) {
      const pack = this.registry.getForGroup(groupOpenId);
      if (!pack?.proactive) continue;
      const prev = this.proactives.load(groupOpenId);
      const evaluated = evaluateProactive({
        policy: pack.proactive,
        prev,
        messageId: "",
        silent: true,
        nowMs,
        random: Math.random,
        countMessage: false,
      });
      const changed = JSON.stringify(evaluated.state.pipelines) !== JSON.stringify(prev.pipelines);
      if (!changed && !evaluated.opening) continue;
      this.proactives.save(groupOpenId, evaluated.state);
      if (evaluated.opening) this.launchOpening(pack, groupOpenId, evaluated.opening);
    }
  }

  private launchOpening(
    pack: PolicyPack,
    groupOpenId: string,
    opening: { pipelineId: string; status: "speak" | "ask"; question?: string; reason: string },
  ): void {
    const all = this.buffer.readRecent(groupOpenId, CONTEXT_MESSAGE_CAP);
    const st = this.proactives.load(groupOpenId);
    const pipe = st.pipelines[opening.pipelineId];
    const windowStart = (pipe && pipe.windowStartedMs) || 0;
    const cutoff = Math.max(windowStart, Date.now() - 3 * 3600 * 1000);
    const recent = all.filter((r) => (r.timestampMs || 0) >= cutoff);
    if (recent.length === 0) {
      this.proactives.resetPipeline(groupOpenId, opening.pipelineId);
      this.logger.info?.("qq-group-listener: proactive skipped, no fresh messages");
      return;
    }
    const excerpt = formatProactiveExcerpt(recent, { omitHeavy: true });
    const prompt =
      opening.status === "ask"
        ? buildAiGatePrompt({
            groupOpenId,
            question: opening.question ?? "",
            excerpt,
          })
        : buildSpeakPrompt({
            groupOpenId,
            reason: `${opening.pipelineId}:${opening.reason}`,
            excerpt,
          });
    this.fireProactive(pack, groupOpenId, opening, prompt, recent);
  }

  /** 喊名字不进即时会话。先问一次要不要回，通过才发。 */
  private fireSummonReply(pack: PolicyPack, groupOpenId: string): void {
    const all = this.buffer.readRecent(groupOpenId, CONTEXT_MESSAGE_CAP);
    const cutoff = Date.now() - 3 * 3600 * 1000;
    const recent = all.filter((r) => (r.timestampMs || 0) >= cutoff);
    if (recent.length === 0) {
      this.logger.info?.("qq-group-listener: summon reply skipped, no fresh messages");
      return;
    }
    const prompt = buildAiGatePrompt({
      groupOpenId,
      question: SUMMON_REPLY_QUESTION,
      excerpt: formatProactiveExcerpt(recent, { omitHeavy: true }),
    });
    this.fireProactive(
      pack,
      groupOpenId,
      { pipelineId: "summon", status: "ask", reason: "name" },
      prompt,
      recent,
    );
  }

  /** 模型返回之后才发群消息。AI 门无论过没过，都清掉在途标记，避免卡死。 */
  private fireProactive(
    pack: PolicyPack,
    groupOpenId: string,
    opening: { pipelineId: string; status: "speak" | "ask"; reason: string },
    prompt: string,
    recent: BufferRecord[],
  ): void {
    if (!this.ask || !this.reply) {
      this.logger.info?.(
        `qq-group-listener: proactive ${opening.status} but no ask/reply group=${groupOpenId} pipeline=${opening.pipelineId}`,
      );
      if (opening.status === "ask") this.proactives.resetPipeline(groupOpenId, opening.pipelineId);
      return;
    }
    const request = {
      groupOpenId,
      packId: pack.id,
      reason: `${opening.pipelineId}:${opening.reason}`,
      prompt,
    };
    this.logger.info?.(
      `qq-group-listener: proactive ${opening.status} group=${groupOpenId} pipeline=${opening.pipelineId}`,
    );
    const seen = new Set<string>();
    const askPlan = async (current: string, depth: number): Promise<ReplyPlan> => {
      const text = await this.ask!({ ...request, prompt: current });
      // 主动对话和喊名字判断的提示词都要求输出 JSON 计划；非 JSON 回复不能当成群聊内容。
      const plan = parseReplyPlan(text, recent);
      const fresh = plan.readMessageIds.filter((id) => !seen.has(id));
      const mayRead = fresh.length > 0 && depth < 2 && (opening.status === "speak" || plan.pass);
      if (!mayRead) return plan;
      for (const id of fresh) seen.add(id);
      const picked = recent.filter((rec) => seen.has(rec.messageId));
      this.logger.info?.(
        `qq-group-listener: proactive read-back group=${groupOpenId} pipeline=${opening.pipelineId} count=${picked.length}`,
      );
      const disclosed = await presentImagesForRead(
        formatProactiveExcerpt(picked),
        path.join(this.stateDir, "image-cache"),
      );
      const follow = buildReadBackPrompt({
        groupOpenId,
        excerpt: formatProactiveExcerpt(recent, { omitHeavy: true }),
        disclosed,
      });
      const next = await askPlan(follow, depth + 1);
      if (next.content) return next;
      return {
        ...next,
        pass: next.pass || plan.pass,
        content: plan.content,
        quoteId: next.quoteId || plan.quoteId,
        messageId: next.messageId || plan.messageId,
      };
    };
    void askPlan(prompt, 0)
      .then(async (plan) => {
        if (opening.status === "ask") {
          this.proactives.resetPipeline(groupOpenId, opening.pipelineId);
        }
        const shouldSend = Boolean(plan.content) && (opening.status === "speak" || plan.pass);
        if (!shouldSend) {
          this.logger.info?.(
            `qq-group-listener: proactive stay quiet group=${groupOpenId} pipeline=${opening.pipelineId} pass=${plan.pass}`,
          );
          return;
        }
        const target =
          recent.find((rec) => plan.messageId && rec.messageId === plan.messageId) ??
          recent.find((rec) => plan.quoteId && rec.quoteId === plan.quoteId);
        await this.reply?.sendGroupMessage({
          groupOpenId,
          content: plan.content,
          ...(plan.quoteId ? { quoteId: plan.quoteId } : {}),
          ...(target
            ? { replyToMessageId: target.messageId, replyToTimestampMs: target.timestampMs }
            : {}),
        });
      })
      .catch((err) => {
        if (opening.status === "ask") this.proactives.resetPipeline(groupOpenId, opening.pipelineId);
        this.logger.error?.(
          `qq-group-listener: proactive failed: ${err instanceof Error ? err.message : err}`,
        );
      });
  }

  /** 决策回合异步启动，不挡住这条群消息的入站。 */
  private fireDecision(
    pack: NonNullable<ReturnType<PackRegistry["getForGroup"]>>,
    groupOpenId: string,
    decision: RouteDecision,
  ): void {
    if (!this.onDecide) {
      this.logger.info?.(
        `qq-group-listener: decide requested but no runner group=${groupOpenId} ` +
          `reason=${decision.chance?.reason ?? decision.matchedRule}`,
      );
      return;
    }
    const excerpt =
      formatWakeContext(this.buffer.readRecent(groupOpenId, 20), {
        maxMessages: 20,
        maxChars: 4000,
      }) ?? "";
    const reason = decision.chance?.reason ?? decision.matchedRule;
    const request = {
      groupOpenId,
      packId: pack.id,
      reason,
      prompt: buildDecisionPrompt({
        groupOpenId,
        reason,
        excerpt,
        policyPrompt: readDecisionPrompt(pack),
      }),
    };
    this.logger.info?.(
      `qq-group-listener: decide group=${groupOpenId} rule=${decision.matchedRule} reason=${reason}`,
    );
    void Promise.resolve(this.onDecide(request)).catch((err) => {
      this.logger.error?.(
        `qq-group-listener: decide failed: ${err instanceof Error ? err.message : err}`,
      );
    });
  }
}

export function resolveDataPaths(
  dataDir: string,
  relativeBuffer: string,
  relativeState: string,
): { bufferDir: string; stateDir: string } {
  return {
    bufferDir: path.isAbsolute(relativeBuffer)
      ? relativeBuffer
      : path.join(dataDir, relativeBuffer),
    stateDir: path.isAbsolute(relativeState) ? relativeState : path.join(dataDir, relativeState),
  };
}

export type { RouteDecision };
