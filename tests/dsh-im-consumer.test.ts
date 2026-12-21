import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Intake } from "../src/intake.js";
import {
  DshImExclusiveConsumer,
  toConsumedGroupEvent,
  type ConsumedGroupEvent,
  type DshImInboundEvent,
  type DshImService,
} from "../src/dsh/dsh-im-consumer.js";
import { QqActionRouter } from "../src/dsh/qq-auth.js";
import { PackRegistry, writePackObject } from "../src/policy/load.js";
import { BufferStore } from "../src/store/buffer.js";
import type { MuteAction } from "../src/actions/mute.js";

const FP = "a".repeat(64);
const GROUP = "C3E939C7B5642D6C67C990CFB945967E";

function inboundEvent(overrides: Partial<DshImInboundEvent> = {}): DshImInboundEvent {
  return {
    version: 1,
    channel: "qq",
    botId: "bot1",
    fingerprint: FP,
    eventId: "evt-1",
    messageId: "m1",
    actor: { kind: "user", id: "member-1" },
    conversation: { kind: "group", id: GROUP.toLowerCase() },
    mentions: [],
    mentionedAccount: false,
    at: "2026-12-21T02:00:00.000Z",
    text: "大家好",
    reply: {
      messageId: "m1",
      conversationId: GROUP,
      actorId: "member-1",
      scope: "group",
    },
    ...overrides,
  };
}

function fakeService() {
  const listeners: Array<{
    botId: string;
    options: Parameters<NonNullable<DshImService["consumeInbound"]>>[1];
  }> = [];
  const dispose = vi.fn();
  const service: DshImService = {
    contractVersion: 1,
    inboundVersion: 1,
    listBots: vi.fn(async () => [{ botId: "bot1", channel: "qq" }]),
    describeBot: vi.fn(async () => ({
      version: 1,
      botId: "bot1",
      channel: "qq",
      account: { fingerprint: FP },
      connected: true,
      capabilities: ["proactive-text-checked", "exclusive-text-consumer", "reply-text-checked"],
    })),
    consumeInbound: vi.fn(async (botId, options) => {
      listeners.push({ botId, options });
      return dispose;
    }),
    replyChecked: vi.fn(async () => ({ sent: true })),
    send: vi.fn(async () => ({ sent: true })),
  };
  return { service, listeners, dispose };
}

describe("dsh-im QQ exclusive consumer mapping", () => {
  it("normalizes a group event into an Intake dispatch event", () => {
    const consumed = toConsumedGroupEvent(
      inboundEvent({
        mentionedAccount: true,
        text: "@bot 在吗",
        actor: { kind: "user", id: "member-1", name: "星之瞳&扉" },
      }),
    );
    expect(consumed).not.toBeNull();
    expect(consumed?.botId).toBe("bot1");
    expect(consumed?.groupOpenId).toBe(GROUP);
    expect(consumed?.event.channel).toBe("qq");
    expect(consumed?.event.sessionKey).toBe(`qqbot:group:${GROUP}`);
    expect(consumed?.event.senderId).toBe("member-1");
    expect(consumed?.event.senderName).toBe("星之瞳&扉");
    expect(consumed?.event.messageId).toBe("m1");
    expect(consumed?.event.body).toBe("@bot 在吗");
    expect(consumed?.event.mentioned).toBe(true);
    expect(consumed?.event.rawEventType).toBe("GROUP_AT_MESSAGE_CREATE");
    expect(consumed?.event.timestamp).toBe(Date.parse("2026-12-21T02:00:00.000Z"));
  });

  it("ignores direct messages and incomplete group events", () => {
    expect(
      toConsumedGroupEvent(
        inboundEvent({ conversation: { kind: "dm", id: "user-openid" } }),
      ),
    ).toBeNull();
    expect(
      toConsumedGroupEvent(inboundEvent({ actor: { kind: "user", id: "" } })),
    ).toBeNull();
  });
});

describe("DshImExclusiveConsumer", () => {
  it("subscribes capable QQ bots, dedupes events and replies through replyChecked", async () => {
    const { service, listeners, dispose } = fakeService();
    const received: ConsumedGroupEvent[] = [];
    const consumer = new DshImExclusiveConsumer(service, (event) => {
      received.push(event);
    });

    await expect(consumer.subscribeBot("bot1")).resolves.toBe(true);
    expect(consumer.isActive()).toBe(true);
    expect(listeners).toHaveLength(1);
    expect(listeners[0]?.options.expectedFingerprint).toBe(FP);

    const first = await listeners[0]!.options.onEvent(inboundEvent(), {});
    expect(first).toEqual({ accepted: true });
    expect(received).toHaveLength(1);

    // 同 eventId 重投不重复处理。
    const duplicate = await listeners[0]!.options.onEvent(inboundEvent(), {});
    expect(duplicate).toEqual({ accepted: true });
    expect(received).toHaveLength(1);

    // 私信确认接收但不交给群策略。
    const dm = await listeners[0]!.options.onEvent(
      inboundEvent({
        eventId: "evt-dm",
        messageId: "m-dm",
        conversation: { kind: "dm", id: "user-openid" },
      }),
      {},
    );
    expect(dm).toEqual({ accepted: true });
    expect(received).toHaveLength(1);

    const result = await consumer.sendGroupMessage({
      groupOpenId: GROUP,
      content: "收到",
      replyToMessageId: "m1",
      replyToTimestampMs: Date.now(),
    });
    expect(result).toEqual({ sent: true, quoted: true });
    expect(service.replyChecked).toHaveBeenCalledOnce();
    expect(service.replyChecked).toHaveBeenCalledWith(
      "bot1",
      expect.objectContaining({ messageId: "m1", conversationId: GROUP }),
      "收到",
      expect.objectContaining({ expectedFingerprint: FP }),
    );
    expect(service.send).not.toHaveBeenCalled();

    consumer.close();
    expect(dispose).toHaveBeenCalledOnce();
    expect(consumer.isActive()).toBe(false);
  });

  it("falls back to draft group send when the passive route is expired or unknown", async () => {
    const { service, listeners } = fakeService();
    const consumer = new DshImExclusiveConsumer(service, () => {});
    await consumer.subscribeBot("bot1");
    await listeners[0]!.options.onEvent(inboundEvent(), {});

    const expired = await consumer.sendGroupMessage({
      groupOpenId: GROUP,
      content: "晚点再说",
      replyToMessageId: "m1",
      replyToTimestampMs: Date.now() - 10 * 60 * 1000,
    });
    expect(expired).toEqual({ sent: true, quoted: false, reason: "plain_fallback" });
    expect(service.replyChecked).not.toHaveBeenCalled();
    expect(service.send).toHaveBeenCalledWith(
      "bot1",
      { kind: "group", route: { groupOpenId: GROUP } },
      "晚点再说",
      expect.objectContaining({ format: "plain" }),
    );

    const unknown = await consumer.sendGroupMessage({
      groupOpenId: GROUP,
      content: "主动开口",
      replyToMessageId: "m-unknown",
      replyToTimestampMs: Date.now(),
    });
    expect(unknown.sent).toBe(true);
    expect(service.replyChecked).not.toHaveBeenCalled();
    consumer.close();
  });

  it("does not resend through proactive send when replyChecked outcome is unknown", async () => {
    const { service, listeners } = fakeService();
    service.replyChecked = vi.fn(async () => {
      const error = new Error("network dropped after write") as Error & { code: string };
      error.code = "reply-result-unknown";
      throw error;
    });
    const consumer = new DshImExclusiveConsumer(service, () => {});
    await consumer.subscribeBot("bot1");
    await listeners[0]!.options.onEvent(inboundEvent(), {});

    const result = await consumer.sendGroupMessage({
      groupOpenId: GROUP,
      content: "只发一次",
      replyToMessageId: "m1",
      replyToTimestampMs: Date.now(),
    });
    expect(result).toEqual({ sent: false, quoted: false, reason: "reply-result-unknown" });
    expect(service.send).not.toHaveBeenCalled();
    consumer.close();
  });

  it("refuses accounts without the exclusive consumer capabilities", async () => {
    const { service } = fakeService();
    service.describeBot = vi.fn(async () => ({
      version: 1,
      botId: "bot1",
      channel: "qq",
      account: { fingerprint: FP },
      capabilities: ["exclusive-text-consumer"],
    }));
    const consumer = new DshImExclusiveConsumer(service, () => {});
    await expect(consumer.subscribeBot("bot1")).resolves.toBe(false);
    expect(service.consumeInbound).not.toHaveBeenCalled();

    service.describeBot = vi.fn(async () => ({
      version: 1,
      botId: "bot2",
      channel: "feishu",
      account: { fingerprint: FP },
      capabilities: ["exclusive-text-consumer", "reply-text-checked"],
    }));
    await expect(consumer.subscribeBot("bot2")).resolves.toBe(false);
  });
});

describe("QqActionRouter bot mapping", () => {
  it("maps an exclusive event botId back to its configured appId", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qgl-router-"));
    try {
      const configPath = path.join(dir, "config.json");
      fs.writeFileSync(
        configPath,
        JSON.stringify({
          bots: [
            { botId: "bot1", appId: "111", secretRef: "A" },
            { botId: "bot2", appId: "222", secretRef: "B" },
          ],
        }),
        "utf8",
      );
      const router = new QqActionRouter({ configPath });
      await router.init();
      expect(router.botIdForAppId("222")).toBe("bot2");
      router.noteGroupBot("group-x", "bot2");
      expect(router.appIdForGroup("GROUP-X")).toBe("222");
      expect(router.botIdForGroup("GROUP-X")).toBe("bot2");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Intake wake in exclusive mode", () => {
  const tmpDirs: string[] = [];
  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("fires onWake for @ messages and buffers them", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "qgl-exclusive-"));
    tmpDirs.push(root);
    const dataDir = path.join(root, "data");
    fs.mkdirSync(path.join(root, "config"), { recursive: true });
    fs.mkdirSync(path.join(root, "packs", "demo"), { recursive: true });
    fs.writeFileSync(path.join(root, "config", "groups.yaml"), "groups:\n  GROUP1: demo\n", "utf8");
    writePackObject(root, "demo", {
      id: "demo",
      version: "1",
      route: {
        order: ["mention", "default"],
        mention: { behavior: "execute", wake: true, buffer: true },
        default: { wake: false, buffer: true },
      },
    });
    const registry = new PackRegistry(root);
    const buffer = new BufferStore(path.join(dataDir, "buffer"));
    const onWake = vi.fn(async () => {});
    const mute = { maybeMute: vi.fn() } as unknown as MuteAction;
    const intake = new Intake(
      registry,
      buffer,
      path.join(dataDir, "state"),
      mute,
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      onWake,
    );

    const result = await intake.handle({
      body: "叫一下机器人",
      channel: "qq",
      senderId: "MEMBER1",
      senderName: "星之瞳&扉",
      sessionKey: "qqbot:group:GROUP1",
      isGroup: true,
      messageId: "m1",
      mentioned: true,
      rawEventType: "GROUP_AT_MESSAGE_CREATE",
    });
    expect(result).toBeUndefined();
    await Promise.resolve();
    expect(onWake).toHaveBeenCalledOnce();
    expect(onWake.mock.calls[0]?.[0]).toMatchObject({
      groupOpenId: "GROUP1",
      messageId: "m1",
      mentioned: true,
      memberName: "星之瞳&扉",
    });
    const { records } = buffer.readSince("GROUP1");
    expect(
      records.some(
        (rec) =>
          rec.messageId === "m1" && rec.matchedRule === "mention" && rec.memberName === "星之瞳&扉",
      ),
    ).toBe(true);
  });
});
