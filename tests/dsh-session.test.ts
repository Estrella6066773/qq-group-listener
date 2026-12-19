import { describe, expect, it } from "vitest";
import { DshSessionRunner } from "../src/dsh/session.js";
import { parseSessionReply } from "../src/proactive-reply.js";

describe("DSH session runner", () => {
  it("refuses to invent an independent model call when the group has no session", async () => {
    const runner = new DshSessionRunner({} as never, () => "", {}, 1000);
    await expect(runner.ask("GROUP1", "hello")).rejects.toThrow(/还没有接入 DSH 会话/);
  });

  it("prompts the bound DSH session and collects the assistant text", async () => {
    const listeners: Array<(session: { id: string }, event: Record<string, unknown>) => void> = [];
    const ctx = {
      typertGateway: {
        invoke: async (request: { args?: { request?: { requestId?: string; sessionId?: string } } }) => {
          const req = request.args?.request;
          queueMicrotask(() => {
            for (const listener of listeners) {
              listener({ id: String(req?.sessionId) }, { type: "user/message", data: { source: { rpcId: req?.requestId } } });
              listener(
                { id: String(req?.sessionId) },
                { type: "assistant/message", data: { message: { content: [{ type: "text", text: '{"pass":true,"content":"收到"}' }] } } },
              );
              listener({ id: String(req?.sessionId) }, { type: "turn/end", data: {} });
            }
          });
          return { ok: true };
        },
      },
      on: (_event: string, listener: (session: { id: string }, event: Record<string, unknown>) => void) => {
        listeners.push(listener);
        return () => {
          listeners.length = 0;
        };
      },
    };
    const runner = new DshSessionRunner(ctx as never, () => "session-1", {}, 2000);
    await expect(runner.ask("GROUP1", "decide")).resolves.toContain("收到");
  });
});

describe("parseSessionReply", () => {
  it("accepts plain session text when the model does not return JSON", () => {
    const plan = parseSessionReply("今晚这设定可以再收一收。", []);
    expect(plan.pass).toBe(true);
    expect(plan.content).toContain("设定");
  });
});
