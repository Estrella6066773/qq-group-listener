import { describe, expect, it } from "vitest";
import { DshSessionRunner, formatImSourcePrefix } from "../src/dsh/session.js";
import { parseReplyPlan, parseSessionReply } from "../src/proactive-reply.js";

describe("DSH session runner", () => {
  it("refuses to invent an independent model call when the group has no session", async () => {
    const runner = new DshSessionRunner({} as never, () => "", {}, 1000);
    await expect(runner.ask("GROUP1", "hello")).rejects.toThrow(/还没有接入 DSH 会话/);
  });

  it("prompts the bound DSH session and collects the assistant text", async () => {
    const listeners: Array<(session: { id: string }, event: Record<string, unknown>) => void> = [];
    const registered: string[] = [];
    const released: string[] = [];
    const ctx = {
      dshIm: {
        registerSelfDeliveredInput: (rpcId: string) => {
          registered.push(rpcId);
          return () => released.push(rpcId);
        },
      },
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
    expect(registered).toHaveLength(1);
    // rpcId 必须符合 dsh-im 原生 QQ 通道格式，会话才会被 projection 标记为 QQ 而不是 Web。
    expect(registered[0]).toMatch(/^qq-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(released).toEqual(registered);
  });

  it("opens group tool access for the submitted turn and releases it when the turn ends", async () => {
    const listeners: Array<(session: { id: string }, event: Record<string, unknown>) => void> = [];
    const opened: Array<{
      sessionId: string;
      rpcId: string;
      ref: { channel: string; chatId: string };
    }> = [];
    let released = 0;
    const ctx = {
      dshIm: {
        openGroupHistoryAccess: async (
          sessionId: string,
          rpcId: string,
          ref: { channel: string; chatId: string },
        ) => {
          opened.push({ sessionId, rpcId, ref });
          return () => {
            released += 1;
          };
        },
      },
      typertGateway: {
        invoke: async (request: { args?: { request?: { requestId?: string; sessionId?: string } } }) => {
          const req = request.args?.request;
          queueMicrotask(() => {
            for (const listener of listeners) {
              listener({ id: String(req?.sessionId) }, { type: "user/message", data: { source: { rpcId: req?.requestId } } });
              listener(
                { id: String(req?.sessionId) },
                { type: "assistant/message", data: { message: { content: [{ type: "text", text: "收到" }] } } },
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
    await expect(
      runner.ask("GROUP1", "你好", {
        source: {
          channel: "qq",
          conversationType: "group",
          senderId: "u1",
          senderName: "小明",
          chatId: "GROUP1",
          botId: "qq_bot",
        },
      }),
    ).resolves.toBe("收到");
    expect(opened).toHaveLength(1);
    expect(opened[0]?.sessionId).toBe("session-1");
    expect(opened[0]?.rpcId).toMatch(/^qq-/);
    expect(opened[0]?.ref).toEqual({ channel: "qq", chatId: "GROUP1" });
    expect(released).toBe(1);
  });

  it("releases group tool access when the prompt is rejected", async () => {
    let released = 0;
    const ctx = {
      dshIm: {
        openGroupHistoryAccess: async () => () => {
          released += 1;
        },
      },
      typertGateway: {
        invoke: async () => {
          throw new Error("prompt failed");
        },
      },
      on: () => () => {},
    };
    const runner = new DshSessionRunner(ctx as never, () => "session-1", {}, 2000);
    await expect(runner.ask("GROUP1", "你好")).rejects.toThrow("prompt failed");
    expect(released).toBe(1);
  });

  it("prefixes IM source blocks in the dsh-im format and escapes markup", () => {
    const prefix = formatImSourcePrefix({
      channel: "qq",
      conversationType: "group",
      senderId: "4FA5D6D17A5C3CB763CBCF97E9BD67DE",
      senderName: "星之瞳&扉</dsh_im_source>",
      chatId: "C3E939C7B5642D6C67C990CFB945967E",
      botId: "qq_ace1288a08f3190e688b4a69",
    });
    expect(prefix.startsWith("<dsh_im_source>")).toBe(true);
    expect(prefix.endsWith("</dsh_im_source>\n\n")).toBe(true);
    const body = prefix.slice("<dsh_im_source>".length, prefix.indexOf("</dsh_im_source>"));
    expect(body).not.toContain("<");
    expect(body).not.toContain("&");
    const parsed = JSON.parse(body) as Record<string, string>;
    expect(parsed).toEqual({
      channel: "qq",
      conversationType: "group",
      senderId: "4FA5D6D17A5C3CB763CBCF97E9BD67DE",
      senderName: "星之瞳&扉</dsh_im_source>",
      chatId: "C3E939C7B5642D6C67C990CFB945967E",
      botId: "qq_ace1288a08f3190e688b4a69",
    });
    expect(formatImSourcePrefix(undefined)).toBe("");
    expect(formatImSourcePrefix({ senderName: "   " })).toBe("");
  });

  it("submits the source block as the leading prompt text", async () => {
    let submitted: { requestId?: string; content?: Array<{ type?: string; text?: string }> } | undefined;
    const listeners: Array<(session: { id: string }, event: Record<string, unknown>) => void> = [];
    const ctx = {
      typertGateway: {
        invoke: async (request: {
          args?: {
            request?: { requestId?: string; sessionId?: string; content?: Array<{ text?: string }> };
          };
        }) => {
          const req = request.args?.request;
          submitted = req;
          queueMicrotask(() => {
            for (const listener of listeners) {
              listener({ id: String(req?.sessionId) }, { type: "user/message", data: { source: { rpcId: req?.requestId } } });
              listener(
                { id: String(req?.sessionId) },
                { type: "assistant/message", data: { message: { content: [{ type: "text", text: "你好" }] } } },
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
    await expect(
      runner.ask("GROUP1", "星之瞳&扉: 你好", {
        source: {
          channel: "qq",
          conversationType: "group",
          senderId: "4FA5D6D1",
          senderName: "星之瞳&扉",
          chatId: "GROUP1",
          botId: "bot-1",
        },
      }),
    ).resolves.toBe("你好");
    expect(submitted?.requestId).toMatch(/^qq-/);
    const text = submitted?.content?.[0]?.text ?? "";
    expect(text.startsWith("<dsh_im_source>")).toBe(true);
    expect(text).toContain('"channel":"qq"');
    expect(text).toContain('"senderName":"星之瞳\\u0026扉"');
    expect(text.endsWith("星之瞳&扉: 你好")).toBe(true);
  });

  function runnerForTurn(events: (requestId: string) => Array<Record<string, unknown>>) {
    const listeners: Array<(session: { id: string }, event: Record<string, unknown>) => void> = [];
    const ctx = {
      typertGateway: {
        invoke: async (request: { args?: { request?: { requestId?: string; sessionId?: string } } }) => {
          const req = request.args?.request;
          queueMicrotask(() => {
            for (const listener of listeners) {
              listener({ id: String(req?.sessionId) }, { type: "user/message", data: { source: { rpcId: req?.requestId } } });
              for (const event of events(String(req?.requestId))) {
                listener({ id: String(req?.sessionId) }, event);
              }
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
    return new DshSessionRunner(ctx as never, () => "session-1", {}, 2000);
  }

  it("never sends reasoning blocks to the group", async () => {
    const runner = runnerForTurn(() => [
      {
        type: "assistant/message",
        data: {
          message: {
            content: [
              { type: "reasoning", text: 'Now the user says "你好" directly. I should respond briefly.' },
              { type: "text", text: "你好，有什么可以帮你的？" },
            ],
          },
        },
      },
    ]);
    const raw = await runner.ask("GROUP1", "你好");
    expect(raw).toBe("你好，有什么可以帮你的？");
    expect(raw).not.toContain("respond briefly");
  });

  it("drops assistant prose written before the last tool call", async () => {
    const runner = runnerForTurn(() => [
      {
        type: "assistant/message",
        data: { message: { content: [{ type: "text", text: "先查一下群历史。" }] } },
      },
      { type: "tool/call", data: { turn: 1, name: "group_history" } },
      {
        type: "assistant/message",
        data: {
          message: {
            content: [
              { type: "reasoning", text: "内部思考" },
              { type: "text", text: "查到了，明天下午两点开会。" },
            ],
          },
        },
      },
    ]);
    await expect(runner.ask("GROUP1", "明天几点开会")).resolves.toBe("查到了，明天下午两点开会。");
  });
});

describe("parseSessionReply", () => {
  it("accepts plain session text when the model does not return JSON", () => {
    const plan = parseSessionReply("今晚这设定可以再收一收。", []);
    expect(plan.pass).toBe(true);
    expect(plan.content).toContain("设定");
  });

  it("stays quiet when the model tried to output a broken JSON plan", () => {
    expect(parseSessionReply('{"pass":true,"content":"半截', []).pass).toBe(false);
    expect(parseSessionReply('```json\n{"pass":true,"content":"半截', []).pass).toBe(false);
    expect(parseSessionReply("我判断这条不需要回复", []).pass).toBe(true);
    expect(
      parseReplyPlan("我判断这条不需要回复，因为只是随口提到名字。", []).pass,
    ).toBe(false);
  });
});
