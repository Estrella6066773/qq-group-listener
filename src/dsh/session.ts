/**
 * DSH 群会话适配：把决策、主动对话和批决策送进该群已经绑定的 DSH 会话。
 * 联动：从 dsh-qq state.json 找到 sessionId，经 typertGateway 调用 session.prompt，
 * 再从 session/event 收集助手正文，交给插件解析后按需发回 QQ 群。
 * 来源块与 rpcId 沿用 dsh-im 原生通道格式，让会话被识别为 QQ 会话并携带发送者来源信息。
 * 注意：没有绑定会话时不另开独立模型请求；群会话正忙时用 queue，避免打断正在进行的 @ 回复。
 * session.prompt 失败时要立刻取消等待，避免监听器挂到超时。
 * 收集助手正文时只取 text 块并忽略工具调用前的过程正文，推理块和思考过程不能进入群聊。
 */

import { randomUUID } from "node:crypto";

export type DshSessionLogger = {
  debug?: (msg: string) => void;
  info?: (msg: string) => void;
  warn?: (msg: string) => void;
  error?: (msg: string) => void;
};

type GatewayLike = {
  invoke?: (request: Record<string, unknown>) => Promise<unknown> | unknown;
};

export type GroupHistoryAccessRef = {
  channel: string;
  chatId: string;
  scope?: string;
};

type DshImServiceLike = {
  /**
   * 通知 dsh-im 把该 prompt 的回合当作「由聊天侧自行投递」的回合，
   * 会话同步（用户输入镜像与模型答案投递）不得把内部判断提示词或 JSON 发到群聊。
   */
  registerSelfDeliveredInput?: (rpcId: string) => (() => void) | void;
  /**
   * 为插件自行提交的群会话回合开放群记录与成员档案工具权限。
   * 返回的清理函数在回合结束、超时或提交失败时调用；旧版 dsh-im 没有此接口时返回 null。
   */
  openGroupHistoryAccess?: (
    sessionId: string,
    rpcId: string,
    ref: GroupHistoryAccessRef,
  ) => Promise<(() => void) | null | undefined> | (() => void) | null | undefined;
};

type SessionEvent = {
  type?: string;
  data?: {
    source?: { rpcId?: string };
    message?: { content?: unknown };
    content?: unknown;
  };
};

/**
 * 与 dsh-im context-enhancement 相同的来源块字段和上限。
 * 只允许这些键，dsh-im 的 injected-context 拆分会按形状识别并把来源块
 * 拆成 plugin:dsh-im 上下文消息；多余的键会让它当作用户正文。
 */
export type ImSourceContext = {
  channel?: string;
  conversationType?: string;
  senderId?: string;
  senderName?: string;
  conversationTitle?: string;
  chatId?: string;
  threadId?: string;
  botId?: string;
  sentAt?: string;
};

const IM_SOURCE_LIMITS: Record<keyof ImSourceContext, number> = {
  channel: 16,
  conversationType: 6,
  senderId: 256,
  senderName: 256,
  conversationTitle: 256,
  chatId: 256,
  threadId: 256,
  botId: 128,
  sentAt: 32,
};
const IM_SOURCE_CONTROL = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;

/** 把来源字段收成 dsh-im 能识别的 `<dsh_im_source>{...}</dsh_im_source>` 前缀。 */
export function formatImSourcePrefix(source: ImSourceContext | undefined): string {
  if (!source) return "";
  const projected: Record<string, string> = {};
  for (const [key, raw] of Object.entries(source) as Array<[keyof ImSourceContext, unknown]>) {
    if (typeof raw !== "string") continue;
    const value = raw.replace(IM_SOURCE_CONTROL, "").trim().slice(0, IM_SOURCE_LIMITS[key] ?? 256);
    if (value) projected[key] = value;
  }
  if (Object.keys(projected).length === 0) return "";
  // 与 dsh-im 一样转义尖括号和 &，防止来源值伪造闭合标签。
  const json = JSON.stringify(projected).replace(/[<>&]/g, (character) => ({
    "<": "\\u003c",
    ">": "\\u003e",
    "&": "\\u0026",
  })[character]!);
  return `<dsh_im_source>${json}</dsh_im_source>\n\n`;
}

function localTimeZone(): string {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return typeof zone === "string" && zone.trim() ? zone.trim() : "Asia/Shanghai";
  } catch {
    return "Asia/Shanghai";
  }
}

type CtxLike = {
  typertGateway?: unknown;
  connection?: unknown;
  get?: (name: string) => unknown;
  on?: (
    event: string,
    listener: (...args: any[]) => unknown,
    options?: Record<string, unknown>,
  ) => (() => void) | undefined;
};

/**
 * 只取可见正文块。DSH 的推理块、思考块同样带 text 字段，
 * 绝不能混进助手回复，否则模型的思考过程会被当群消息发出去。
 */
function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (!part || typeof part !== "object") return "";
      const block = part as { type?: unknown; text?: unknown };
      if (typeof block.text !== "string") return "";
      if (block.type !== undefined && block.type !== "text") return "";
      return block.text;
    })
    .filter((part) => part.trim())
    .join("\n");
}

function assistantText(event: SessionEvent): string {
  const content = event.data?.message?.content ?? event.data?.content;
  return textFromContent(content).trim();
}

export class DshSessionRunner {
  private peer: unknown;
  private warnedMissingOrigin = false;
  private warnedMissingGroupAccess = false;

  constructor(
    private readonly ctx: CtxLike,
    private readonly resolveSessionId: (groupOpenId: string) => string,
    private readonly logger: DshSessionLogger = {},
    private readonly timeoutMs = 120_000,
  ) {}

  sessionIdForGroup(groupOpenId: string): string {
    return this.resolveSessionId(groupOpenId.trim().toUpperCase());
  }

  async ask(
    groupOpenId: string,
    prompt: string,
    options: { source?: ImSourceContext } = {},
  ): Promise<string> {
    const sessionId = this.sessionIdForGroup(groupOpenId);
    if (!sessionId) {
      throw new Error(`群 ${groupOpenId} 还没有接入 DSH 会话`);
    }
    const gateway = (this.ctx.get?.("typertGateway") ?? this.ctx.typertGateway) as GatewayLike | undefined;
    if (!gateway || typeof gateway.invoke !== "function") {
      throw new Error("DSH typertGateway 不可用，无法向群会话提交回合");
    }

    // 与 dsh-im 原生通道一致的 rpcId 格式：`qq-<uuid>`。
    // dsh-im 的 session-channel-projection 按这个前缀把会话认作 QQ 会话（显示 QQ 而不是 Web），
    // 同时 registerSelfDeliveredInput 仍按完整 rpcId 登记，会话同步不会把内部提示词发回群。
    const requestId = `qq-${randomUUID()}`;
    const content = `${formatImSourcePrefix(options.source)}${prompt}`;
    const releaseSelfDelivered = this.trackSelfDeliveredInput(requestId);
    let releaseGroupAccess: () => void = () => {};
    const releaseOrigin = () => {
      try {
        releaseSelfDelivered();
      } catch {
        /* ignore */
      }
    };
    const releaseGroupTools = () => {
      try {
        releaseGroupAccess();
      } catch {
        /* ignore */
      }
      releaseGroupAccess = () => {};
    };
    const timeoutMs = Math.max(1_000, this.timeoutMs);
    const collected: string[] = [];
    let started = false;
    let finished = false;
    let promptAccepted = false;
    let failure = "";

    // dsh-im 的群记录/成员工具按“会话 + rpcId”授权，插件直接经 gateway 提交回合时
    // 没有原生通道替它打开权限，所以要在提交前打开，回合结束后收回。
    releaseGroupAccess = await this.openGroupToolAccess(
      sessionId,
      requestId,
      groupOpenId,
      options.source,
    );

    let rejectWaiter: ((err: Error) => void) | undefined;
    let cleanup = () => {};
    const waiter = new Promise<string>((resolve, reject) => {
      rejectWaiter = reject;
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`等待群会话回合超时 session=${sessionId}`));
      }, timeoutMs);
      timer.unref?.();

      const onEvent = (session: { id?: string } | undefined, event: SessionEvent | undefined) => {
        if (session?.id !== sessionId || !event || typeof event !== "object") return;
        if (event.type === "user/message") {
          const rpcId = event.data?.source?.rpcId;
          // 有 rpcId 时只认本插件提交的回合；旧宿主可能不带回执，提交后的下一条用户消息也算开始。
          if (!rpcId || rpcId === requestId) started = true;
          return;
        }
        if (!started) return;
        if (event.type === "tool/call") {
          // 工具调用之前的正文是过程说明，不是给群聊的最终回答；只保留最后一次工具调用之后的正文。
          collected.length = 0;
          return;
        }
        if (event.type === "assistant/message") {
          const text = assistantText(event);
          if (text) collected.push(text);
          return;
        }
        if (event.type === "turn/end") {
          finished = true;
          cleanup();
          if (failure) reject(new Error(failure));
          else resolve(collected.join("\n").trim());
        }
      };

      const dispose = this.ctx.on?.("session/event", onEvent, { global: true });
      cleanup = () => {
        clearTimeout(timer);
        // 已受理但还没结束的回合（例如超时后仍在排队执行）继续保持登记，
        // 防止迟到的会话事件被 dsh-im 会话同步镜像到群聊；登记会按 TTL 自动过期。
        if (finished || !promptAccepted) releaseOrigin();
        // 超时也收回工具权限，避免已放弃等待的请求继续占用授权表。
        releaseGroupTools();
        try {
          dispose?.();
        } catch {
          /* ignore */
        }
      };
    });

    try {
      await gateway.invoke({
        namespace: "session",
        method: "prompt",
        args: {
          request: {
            requestId,
            sessionId,
            mode: "queue",
            content: [{ type: "text", text: content }],
            clientTimeZone: localTimeZone(),
          },
        },
        ...(this.resolvePeer() ? { peer: this.resolvePeer() } : {}),
      });
      promptAccepted = true;
    } catch (err) {
      failure = err instanceof Error ? err.message : String(err);
      const promptError = err instanceof Error ? err : new Error(failure);
      cleanup();
      rejectWaiter?.(promptError);
      // 这里直接抛出原错误，waiter 的拒绝必须自行消化，否则会产生未处理拒绝。
      void waiter.catch(() => {});
      throw promptError;
    }

    const text = await waiter;
    if (!finished && !text) {
      this.logger.warn?.(`qq-group-listener: 群会话回合结束但没有助手正文 session=${sessionId}`);
    }
    return text;
  }

  private resolvePeer(): unknown {
    if (this.peer !== undefined) return this.peer;
    try {
      const connection = (this.ctx.get?.("connection") ?? this.ctx.connection) as
        | { createPeer?: (opts: Record<string, unknown>) => unknown }
        | undefined;
      this.peer =
        typeof connection?.createPeer === "function"
          ? connection.createPeer({ principal: { kind: "owner" }, interactions: "none" })
          : null;
    } catch {
      this.peer = null;
    }
    return this.peer;
  }

  private async openGroupToolAccess(
    sessionId: string,
    rpcId: string,
    groupOpenId: string,
    source: ImSourceContext | undefined,
  ): Promise<() => void> {
    try {
      const dshIm = (this.ctx.get?.("dshIm") ?? (this.ctx as { dshIm?: unknown }).dshIm) as
        | DshImServiceLike
        | undefined;
      if (typeof dshIm?.openGroupHistoryAccess !== "function") {
        if (!this.warnedMissingGroupAccess) {
          this.warnedMissingGroupAccess = true;
          this.logger.warn?.(
            "qq-group-listener: dsh-im 未提供 openGroupHistoryAccess，群记录与成员工具在本插件提交的回合中不可用",
          );
        }
        return () => {};
      }
      const channel = String(source?.channel ?? "qq").trim() || "qq";
      const chatId = String(source?.chatId ?? groupOpenId).trim();
      if (!chatId) return () => {};
      const dispose = await dshIm.openGroupHistoryAccess(sessionId, rpcId, { channel, chatId });
      return typeof dispose === "function" ? dispose : () => {};
    } catch (err) {
      this.logger.warn?.(
        `qq-group-listener: 打开群工具权限失败: ${err instanceof Error ? err.message : err}`,
      );
      return () => {};
    }
  }

  /**
   * 把插件提交的回合登记为聊天侧自行投递。
   * 联动：dsh-im 会话同步据此跳过内部判断提示词和模型答案，避免把判断过程发到群聊；
   * 旧版 dsh-im 没有这个接口时只警告一次，由用户关闭会话同步或在 dsh-im 侧升级。
   */
  private trackSelfDeliveredInput(requestId: string): () => void {
    try {
      const dshIm = (this.ctx.get?.("dshIm") ?? (this.ctx as { dshIm?: unknown }).dshIm) as
        | DshImServiceLike
        | undefined;
      if (typeof dshIm?.registerSelfDeliveredInput === "function") {
        const dispose = dshIm.registerSelfDeliveredInput(requestId);
        return typeof dispose === "function" ? dispose : () => {};
      }
      if (!this.warnedMissingOrigin) {
        this.warnedMissingOrigin = true;
        this.logger.warn?.(
          "qq-group-listener: dsh-im 未提供 registerSelfDeliveredInput，内部判断回合可能被会话同步发到群聊",
        );
      }
    } catch (err) {
      this.logger.warn?.(
        `qq-group-listener: 登记自投递回合失败: ${err instanceof Error ? err.message : err}`,
      );
    }
    return () => {};
  }
}
