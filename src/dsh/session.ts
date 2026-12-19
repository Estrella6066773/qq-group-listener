/**
 * DSH 群会话适配：把决策、主动对话和批决策送进该群已经绑定的 DSH 会话。
 * 联动：从 dsh-qq state.json 找到 sessionId，经 typertGateway 调用 session.prompt，
 * 再从 session/event 收集助手正文，交给插件解析后按需发回 QQ 群。
 * 注意：没有绑定会话时不另开独立模型请求；群会话正忙时用 queue，避免打断正在进行的 @ 回复。
 * session.prompt 失败时要立刻取消等待，避免监听器挂到超时。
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

type SessionEvent = {
  type?: string;
  data?: {
    source?: { rpcId?: string };
    message?: { content?: unknown };
    content?: unknown;
  };
};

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

function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
        return (part as { text: string }).text;
      }
      return "";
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

  constructor(
    private readonly ctx: CtxLike,
    private readonly resolveSessionId: (groupOpenId: string) => string,
    private readonly logger: DshSessionLogger = {},
    private readonly timeoutMs = 120_000,
  ) {}

  sessionIdForGroup(groupOpenId: string): string {
    return this.resolveSessionId(groupOpenId.trim().toUpperCase());
  }

  async ask(groupOpenId: string, prompt: string): Promise<string> {
    const sessionId = this.sessionIdForGroup(groupOpenId);
    if (!sessionId) {
      throw new Error(`群 ${groupOpenId} 还没有接入 DSH 会话`);
    }
    const gateway = (this.ctx.get?.("typertGateway") ?? this.ctx.typertGateway) as GatewayLike | undefined;
    if (!gateway || typeof gateway.invoke !== "function") {
      throw new Error("DSH typertGateway 不可用，无法向群会话提交回合");
    }

    const requestId = `qq-group-listener-${randomUUID()}`;
    const timeoutMs = Math.max(1_000, this.timeoutMs);
    const collected: string[] = [];
    let started = false;
    let finished = false;
    let failure = "";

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
            content: [{ type: "text", text: prompt }],
            clientTimeZone: "Asia/Shanghai",
          },
        },
        ...(this.resolvePeer() ? { peer: this.resolvePeer() } : {}),
      });
    } catch (err) {
      failure = err instanceof Error ? err.message : String(err);
      cleanup();
      rejectWaiter?.(err instanceof Error ? err : new Error(failure));
      throw err;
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
}
