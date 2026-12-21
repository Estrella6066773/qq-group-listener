/**
 * dsh-im QQ 独占文本收件适配层。
 * 联动：宿主提供 ctx.dshIm（inboundVersion=1）时，用 consumeInbound 接管绑定的 QQ 机器人入站文本，
 * 再由本层把事件归一成 Intake 的 DispatchEvent；回复优先走 replyChecked 引用原消息路由被动回复，
 * 没有可用路由或超出被动窗口时退回 send 的草稿群目标主动发言。
 * 注意：事件 v1 不携带附件；独占模式下 dsh-im 原生桥接不再运行，@ 唤醒与回复由本插件负责。
 * 注意：收到 reply-result-unknown 等结果不确定错误时不再重试，避免同一句话发两遍。
 */

import type { DispatchEvent } from "../intake.js";
import { canPassiveReply } from "../proactive-reply.js";

export type DshImLogger = {
  debug?: (msg: string) => void;
  info?: (msg: string) => void;
  warn?: (msg: string) => void;
  error?: (msg: string) => void;
};

export type DshImReplyRoute = {
  messageId: string;
  conversationId: string;
  actorId: string;
  scope: "group" | "c2c";
};

export type DshImInboundEvent = {
  version?: number;
  channel?: string;
  botId: string;
  fingerprint: string;
  eventId?: string;
  messageId: string;
  actor?: { kind?: string; id?: string; name?: string };
  conversation?: { kind?: string; id?: string };
  mentions?: Array<{ id: string; name?: string }>;
  mentionedAccount?: boolean;
  at?: string;
  text?: string;
  reply?: DshImReplyRoute;
};

export type DshImDeliveryAccount = {
  version?: number;
  botId?: string;
  channel?: string;
  account?: { fingerprint?: string; name?: string };
  connected?: boolean;
  capabilities?: string[];
};

export type DshImService = {
  contractVersion?: number;
  inboundVersion?: number;
  listBots?: () => Promise<Array<{ botId: string; channel: string }>>;
  describeBot?: (botId: string) => Promise<DshImDeliveryAccount>;
  consumeInbound?: (
    botId: string,
    options: {
      expectedFingerprint: string;
      signal?: AbortSignal;
      onEvent: (
        event: DshImInboundEvent,
        context: { signal?: AbortSignal },
      ) => Promise<{ accepted: boolean }>;
    },
  ) => Promise<() => void>;
  replyChecked?: (
    botId: string,
    route: DshImReplyRoute,
    text: string,
    options?: { expectedFingerprint?: string; signal?: AbortSignal },
  ) => Promise<{ sent?: boolean; messageId?: string }>;
  send?: (
    botId: string,
    target: { kind: "group"; route: { groupOpenId: string } },
    text: string,
    options?: { signal?: AbortSignal; format?: "plain" | "markdown" },
  ) => Promise<{ sent?: boolean }>;
};

export type ConsumedGroupEvent = {
  botId: string;
  groupOpenId: string;
  event: DispatchEvent;
};

type ConsumerEntry = {
  botId: string;
  fingerprint: string;
  controller: AbortController;
  dispose: () => void;
};

type RouteEntry = {
  botId: string;
  fingerprint: string;
  reply: DshImReplyRoute;
  groupOpenId: string;
  timestampMs: number;
};

export type GroupMessageInput = {
  groupOpenId: string;
  content: string;
  quoteId?: string;
  replyToMessageId?: string;
  replyToTimestampMs?: number;
};

export type GroupMessageResult = {
  sent: boolean;
  quoted: boolean;
  reason?: string;
};

function normalizeGroupId(raw: unknown): string {
  return String(raw ?? "").trim().toUpperCase();
}

function errorCode(err: unknown): string {
  if (err && typeof err === "object" && typeof (err as { code?: unknown }).code === "string") {
    return (err as { code: string }).code;
  }
  return "";
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * 把 dsh-im 独占收件事件转成 Intake 可用的 QQ 群入站事件。
 * 非群聊（私信）或缺少必要字段时返回 null，由调用方确认接收但不处理。
 */
export function toConsumedGroupEvent(event: DshImInboundEvent): ConsumedGroupEvent | null {
  if (!event || typeof event !== "object") return null;
  if (event.conversation?.kind !== "group") return null;
  const groupOpenId = normalizeGroupId(event.conversation.id);
  const messageId = String(event.messageId ?? "").trim();
  const senderId = String(event.actor?.id ?? "").trim();
  if (!groupOpenId || !messageId || !senderId) return null;
  const senderName = String(event.actor?.name ?? "").trim();
  const mentioned = event.mentionedAccount === true;
  const timestampMs = Date.parse(String(event.at ?? "")) || Date.now();
  const text = String(event.text ?? "");
  return {
    botId: String(event.botId ?? "").trim(),
    groupOpenId,
    event: {
      body: text,
      senderId,
      ...(senderName ? { senderName } : {}),
      // Intake 只从 :group: 段取群号；这里用内部合成键，不是 DSH 会话键。
      sessionKey: `qqbot:group:${groupOpenId}`,
      isGroup: true,
      messageId,
      rawEventType: mentioned ? "GROUP_AT_MESSAGE_CREATE" : "GROUP_MESSAGE_CREATE",
      mentions: mentioned ? [{ is_you: true }] : [],
      mentioned,
      timestamp: timestampMs,
      channel: "qq",
    },
  };
}

export class DshImExclusiveConsumer {
  private consumers = new Map<string, ConsumerEntry>();
  private routes = new Map<string, RouteEntry>();
  private groupBots = new Map<string, string>();
  private seen = new Set<string>();
  private queues = new Map<string, Promise<void>>();
  private closed = false;

  constructor(
    private readonly service: DshImService,
    private readonly onEvent: (input: ConsumedGroupEvent) => Promise<void> | void,
    private readonly opts: {
      resolveBotIdForGroup?: (groupOpenId: string) => string;
      logger?: DshImLogger;
      maxSeen?: number;
      maxRoutes?: number;
    } = {},
  ) {}

  private get logger(): DshImLogger {
    return this.opts.logger ?? {};
  }

  isActive(): boolean {
    return !this.closed && this.consumers.size > 0;
  }

  activeBotIds(): string[] {
    return [...this.consumers.keys()];
  }

  hasConsumer(botId: string): boolean {
    return this.consumers.has(botId);
  }

  /** 某个群最近一次入站使用的机器人；没有记录时退回配置解析。 */
  botIdForGroup(groupOpenId: string): string {
    const group = normalizeGroupId(groupOpenId);
    const known = this.groupBots.get(group);
    if (known) return known;
    try {
      const resolved = this.opts.resolveBotIdForGroup?.(group) ?? "";
      if (resolved) return resolved;
    } catch {
      /* ignore resolver failure */
    }
    if (this.consumers.size === 1) return this.activeBotIds()[0] ?? "";
    return "";
  }

  /**
   * 核对账号能力与指纹后接管一个 QQ 机器人的入站文本。
   * 返回 false 表示该账号虽然在线，但不具备独占收件或校验回复能力。
   */
  async subscribeBot(botId: string): Promise<boolean> {
    const id = String(botId ?? "").trim();
    if (!id || this.closed || this.consumers.has(id)) return false;
    if (typeof this.service.describeBot !== "function" || typeof this.service.consumeInbound !== "function") {
      return false;
    }
    const account = await this.service.describeBot(id);
    if (account?.channel && account.channel !== "qq") return false;
    const capabilities = Array.isArray(account?.capabilities) ? account.capabilities : [];
    if (
      !capabilities.includes("exclusive-text-consumer") ||
      !capabilities.includes("reply-text-checked")
    ) {
      return false;
    }
    const fingerprint = String(account?.account?.fingerprint ?? "").trim();
    if (!/^[a-f0-9]{64}$/.test(fingerprint)) return false;
    const controller = new AbortController();
    let dispose: (() => void) | undefined;
    try {
      dispose = await this.service.consumeInbound(id, {
        expectedFingerprint: fingerprint,
        signal: controller.signal,
        onEvent: (event, context) => this.accept(id, fingerprint, event, context),
      });
    } catch (err) {
      controller.abort();
      throw err;
    }
    if (this.closed) {
      try {
        dispose?.();
      } catch {
        /* ignore */
      }
      controller.abort();
      return false;
    }
    if (typeof dispose !== "function") {
      controller.abort();
      throw new Error("dsh-im consumeInbound 没有返回释放函数");
    }
    this.consumers.set(id, { botId: id, fingerprint, controller, dispose });
    this.logger.info?.(`qq-group-listener: 已接管 QQ 独占收件 bot=${id}`);
    return true;
  }

  private async accept(
    botId: string,
    fingerprint: string,
    event: DshImInboundEvent,
    context?: { signal?: AbortSignal },
  ): Promise<{ accepted: boolean }> {
    if (this.closed) return { accepted: false };
    const eventId = String(event?.eventId ?? "").trim();
    const dedupeKey = `${botId}:${eventId || String(event?.messageId ?? "").trim()}`;
    if (eventId || event?.messageId) {
      if (this.seen.has(dedupeKey)) return { accepted: true };
      this.rememberSeen(dedupeKey);
    }

    if (event?.conversation?.kind === "group") {
      const group = normalizeGroupId(event.conversation.id);
      if (group) this.groupBots.set(group, botId);
    }
    const consumed = toConsumedGroupEvent(event);
    if (!consumed) return { accepted: true };
    if (event.fingerprint && event.fingerprint !== fingerprint) {
      this.logger.warn?.(`qq-group-listener: 独占事件指纹不一致 bot=${botId} message=${event.messageId}`);
      return { accepted: false };
    }
    if (event.reply && typeof event.reply.messageId === "string" && event.reply.messageId) {
      this.rememberRoute(consumed.groupOpenId, event.reply.messageId, {
        botId,
        fingerprint,
        reply: event.reply,
        groupOpenId: consumed.groupOpenId,
        timestampMs: consumed.event.timestamp || Date.now(),
      });
    }

    const run = async (): Promise<void> => {
      context?.signal?.throwIfAborted?.();
      await this.onEvent(consumed);
    };
    const previous = this.queues.get(botId) ?? Promise.resolve();
    const queued = previous.catch(() => {}).then(run);
    const settled = queued.catch(() => {});
    this.queues.set(botId, settled);
    try {
      await queued;
      return { accepted: true };
    } finally {
      if (this.queues.get(botId) === settled) this.queues.delete(botId);
    }
  }

  /**
   * 发一条 QQ 群文本。
   * 有原消息路由且在被动回复窗口内时先走 replyChecked；否则用 send 的草稿群目标主动发言。
   */
  async sendGroupMessage(input: GroupMessageInput): Promise<GroupMessageResult> {
    if (!this.isActive()) return { sent: false, quoted: false, reason: "consumer-inactive" };
    const groupOpenId = normalizeGroupId(input.groupOpenId);
    const content = String(input.content ?? "").trim();
    if (!groupOpenId || !content) {
      return { sent: false, quoted: false, reason: "missing groupOpenId or content" };
    }
    const routeEntry = input.replyToMessageId
      ? this.routes.get(`${groupOpenId}:${input.replyToMessageId}`)
      : undefined;
    const routeTime = input.replyToTimestampMs ?? routeEntry?.timestampMs;
    if (
      routeEntry &&
      routeEntry.reply &&
      canPassiveReply(routeTime, Date.now()) &&
      this.consumers.has(routeEntry.botId) &&
      typeof this.service.replyChecked === "function"
    ) {
      const consumer = this.consumers.get(routeEntry.botId)!;
      try {
        const result = await this.service.replyChecked(
          routeEntry.botId,
          routeEntry.reply,
          content,
          {
            expectedFingerprint: routeEntry.fingerprint,
            signal: consumer.controller.signal,
          },
        );
        if (result?.sent === true) {
          this.logger.info?.(
            `qq-group-listener: 校验回复已发送 group=${groupOpenId} replyTo=${routeEntry.reply.messageId}`,
          );
          return { sent: true, quoted: true };
        }
        this.logger.warn?.(
          `qq-group-listener: 校验回复未确认发送 group=${groupOpenId} replyTo=${routeEntry.reply.messageId}`,
        );
        return { sent: false, quoted: false, reason: "reply-not-sent" };
      } catch (err) {
        const code = errorCode(err);
        // 结果不确定时绝不改走主动消息重发，避免同一句话发两遍。
        this.logger.warn?.(
          `qq-group-listener: 校验回复失败 group=${groupOpenId} ${code || ""} ${errorMessage(err)}`,
        );
        return { sent: false, quoted: false, reason: code || errorMessage(err) };
      }
    }

    const botId = routeEntry?.botId || this.botIdForGroup(groupOpenId);
    const consumer = botId ? this.consumers.get(botId) : undefined;
    if (!botId || !consumer || typeof this.service.send !== "function") {
      this.logger.warn?.(
        `qq-group-listener: 找不到可用的 QQ 机器人 group=${groupOpenId} bot=${botId || "-"}`,
      );
      return { sent: false, quoted: false, reason: "bot-unavailable" };
    }
    try {
      const result = await this.service.send(
        botId,
        { kind: "group", route: { groupOpenId } },
        content,
        { signal: consumer.controller.signal, format: "plain" },
      );
      if (result?.sent === true) {
        this.logger.info?.(
          `qq-group-listener: 主动发送已确认 group=${groupOpenId} bot=${botId}`,
        );
        const fallback = Boolean(input.replyToMessageId || input.quoteId);
        return { sent: true, quoted: false, ...(fallback ? { reason: "plain_fallback" } : {}) };
      }
      return { sent: false, quoted: false, reason: "send-not-confirmed" };
    } catch (err) {
      const code = errorCode(err);
      this.logger.warn?.(
        `qq-group-listener: 主动发送失败 group=${groupOpenId} ${code || ""} ${errorMessage(err)}`,
      );
      return { sent: false, quoted: false, reason: code || errorMessage(err) };
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const entry of this.consumers.values()) {
      try {
        entry.dispose();
      } catch {
        /* ignore */
      }
      entry.controller.abort();
    }
    this.consumers.clear();
    this.routes.clear();
    this.groupBots.clear();
    this.seen.clear();
    this.queues.clear();
  }

  private rememberSeen(key: string): void {
    this.seen.add(key);
    const limit = Math.max(100, Number(this.opts.maxSeen) || 5000);
    while (this.seen.size > limit) {
      const first = this.seen.values().next().value;
      if (typeof first !== "string") break;
      this.seen.delete(first);
    }
  }

  private rememberRoute(groupOpenId: string, messageId: string, entry: RouteEntry): void {
    this.routes.set(`${groupOpenId}:${messageId}`, entry);
    const limit = Math.max(50, Number(this.opts.maxRoutes) || 2000);
    while (this.routes.size > limit) {
      const first = this.routes.keys().next().value;
      if (typeof first !== "string") break;
      this.routes.delete(first);
    }
  }
}
