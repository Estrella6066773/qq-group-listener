import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Intake } from "../src/intake.js";
import {
  advancePipeline,
  emptyCursor,
  emptyProactiveState,
  evaluateProactive,
  formatProactiveExcerpt,
  normalizeProactive,
} from "../src/policy/gates.js";
import { loadPack } from "../src/policy/load.js";
import { PackRegistry, writePackObject } from "../src/policy/load.js";
import {
  buildGroupMessageBody,
  canPassiveReply,
  extractQuoteId,
  parseReplyPlan,
} from "../src/proactive-reply.js";
import { BufferStore } from "../src/store/buffer.js";
import type { MuteAction } from "../src/actions/mute.js";
import type { BufferRecord, GatePipeline } from "../src/types.js";

const casual: GatePipeline = {
  id: "casual",
  steps: [
    { type: "count", every: 50 },
    { type: "chance", percent: 30 },
  ],
};

const story: GatePipeline = {
  id: "story",
  steps: [
    { type: "count", every: 50 },
    { type: "ai", question: "是否存在世界观或故事" },
  ],
};

function driveCount(pipeline: GatePipeline, messages: number, random: () => number = () => 0) {
  let last = {
    state: emptyProactiveState(),
    opening: null as ReturnType<typeof evaluateProactive>["opening"],
  };
  for (let i = 1; i <= messages; i++) {
    last = evaluateProactive({
      policy: { pipelines: [pipeline] },
      prev: last.state,
      messageId: `m${i}`,
      silent: true,
      nowMs: i,
      random,
    });
  }
  return last;
}

describe("proactive gates", () => {
  it("opens the probability gate only after 50 messages, at 30 percent", () => {
    const before = driveCount(casual, 49, () => 0);
    expect(before.opening).toBeNull();
    expect(before.state.pipelines.casual?.seen).toBe(49);

    const miss = evaluateProactive({
      policy: { pipelines: [casual] },
      prev: before.state,
      messageId: "m50",
      silent: true,
      nowMs: 50,
      random: () => 0.3,
    });
    expect(miss.opening).toBeNull();
    expect(miss.state.pipelines.casual).toEqual(emptyCursor());

    const again = driveCount(casual, 49, () => 0);
    const hit = evaluateProactive({
      policy: { pipelines: [casual] },
      prev: again.state,
      messageId: "hit",
      silent: true,
      nowMs: 100,
      random: () => 0.29,
    });
    expect(hit.opening).toMatchObject({ pipelineId: "casual", status: "speak" });
  });

  it("asks the AI gate on the 50th message and does not ask before that", () => {
    const early = driveCount(story, 49);
    expect(early.opening).toBeNull();
    const due = evaluateProactive({
      policy: { pipelines: [story] },
      prev: early.state,
      messageId: "m50",
      silent: true,
      nowMs: 50,
      random: () => 0,
    });
    expect(due.opening).toMatchObject({
      pipelineId: "story",
      status: "ask",
      question: "是否存在世界观或故事",
    });
    expect(due.state.pipelines.story?.awaitingAi).toBe(true);
  });

  it("keeps counting on a live reply, and rolls on the next quiet message", () => {
    let state = emptyProactiveState();
    for (let i = 1; i <= 49; i++) {
      state = evaluateProactive({
        policy: { pipelines: [casual] },
        prev: state,
        messageId: `m${i}`,
        silent: true,
        nowMs: i,
        random: () => 0,
      }).state;
    }
    const held = evaluateProactive({
      policy: { pipelines: [casual] },
      prev: state,
      messageId: "mention",
      silent: false,
      nowMs: 50,
      random: () => 0,
    });
    expect(held.opening).toBeNull();
    expect(held.state.pipelines.casual?.step).toBe(1);

    const opened = evaluateProactive({
      policy: { pipelines: [casual] },
      prev: held.state,
      messageId: "next",
      silent: true,
      nowMs: 51,
      random: () => 0,
    });
    expect(opened.opening?.status).toBe("speak");
  });

  it("lets the other pipeline wait when one already opens on this message", () => {
    let state = emptyProactiveState();
    for (let i = 1; i <= 49; i++) {
      state = evaluateProactive({
        policy: { pipelines: [casual, story] },
        prev: state,
        messageId: `m${i}`,
        silent: true,
        nowMs: i,
        random: () => 0,
      }).state;
    }
    const both = evaluateProactive({
      policy: { pipelines: [casual, story] },
      prev: state,
      messageId: "m50",
      silent: true,
      nowMs: 50,
      random: () => 0,
    });
    expect(both.opening).toMatchObject({ pipelineId: "casual", status: "speak" });
    expect(both.state.pipelines.story?.step).toBe(1);
    expect(both.state.pipelines.story?.awaitingAi).toBe(false);

    const next = evaluateProactive({
      policy: { pipelines: [casual, story] },
      prev: both.state,
      messageId: "m51",
      silent: true,
      nowMs: 51,
      random: () => 0,
    });
    expect(next.opening).toMatchObject({ pipelineId: "story", status: "ask" });
  });

  it("does not roll again while an AI gate is still in flight", () => {
    const waiting = advancePipeline({
      pipeline: story,
      prev: { seen: 0, step: 1, awaitingAi: true, awaitingSinceMs: 1_000 },
      silent: true,
      blocked: false,
      nowMs: 2_000,
      random: () => 0,
    });
    expect(waiting.status).toBe("idle");
    expect(waiting.reason).toBe("awaiting_ai");
  });

  it("rolls about once per 50 messages and does not force a check when the roll keeps missing", () => {
    const check: GatePipeline = {
      id: "check",
      steps: [
        { type: "due", every: 50, everyMinutes: 60 },
        { type: "ai", question: "值得深入" },
      ],
    };
    const missed = driveCount(check, 100, () => 1);
    expect(missed.opening).toBeNull();
    expect(missed.state.pipelines.check?.seen).toBe(100);

    const hit = evaluateProactive({
      policy: { pipelines: [check] },
      prev: missed.state,
      messageId: "hit",
      silent: true,
      nowMs: 101,
      random: () => 0,
    });
    expect(hit.opening).toMatchObject({ pipelineId: "check", status: "ask", question: "值得深入" });

    const again = evaluateProactive({
      policy: { pipelines: [check] },
      prev: emptyProactiveState(),
      messageId: "again",
      silent: true,
      nowMs: 102,
      random: () => 0,
    });
    expect(again.opening).toMatchObject({ pipelineId: "check", status: "ask" });

    const hour = 60 * 60 * 1000;
    const stillQuiet = evaluateProactive({
      policy: { pipelines: [check] },
      prev: missed.state,
      messageId: "",
      silent: true,
      nowMs: hour * 3,
      random: () => 1,
      countMessage: false,
    });
    expect(stillQuiet.opening).toBeNull();
    const timeHit = evaluateProactive({
      policy: { pipelines: [check] },
      prev: missed.state,
      messageId: "",
      silent: true,
      nowMs: 1_000,
      random: () => 0,
      countMessage: false,
    });
    expect(timeHit.opening).toMatchObject({ pipelineId: "check", status: "ask" });
  });

  it("loads one check pipeline and drops the retired nickname", () => {
    const root = path.resolve(__dirname, "..");
    for (const id of ["addiction-mute", "silent-buffer"]) {
      const pack = loadPack(root, id);
      const expected = id === "addiction-mute" ? ["check", "followup"] : ["check"];
      expect(pack?.proactive?.pipelines.map((pipeline) => pipeline.id)).toEqual(expected);
      expect(pack?.proactive?.pipelines[0]?.steps[0]).toMatchObject({
        type: "due",
        every: 50,
        everyMinutes: 60,
      });
      const ai = pack?.proactive?.pipelines[0]?.steps[1];
      expect(ai).toMatchObject({ type: "ai" });
      if (ai?.type === "ai") {
        expect(ai.question).toContain("值得深入");
        expect(ai.question).toContain("世界观设计");
        expect(ai.question).toContain("文字创作");
      }
    }
    const mute = loadPack(root, "addiction-mute");
    expect(mute?.route.summon?.wake).toBe(false);
    const terms = JSON.stringify(mute?.route.summon?.match ?? {});
    expect(terms).toContain("艾丽卡");
    expect(terms).not.toContain("超天酱");
    expect(mute?.wakeContext?.maxMessages).toBe(100);
    expect(normalizeProactive({ pipelines: [] })).toBeUndefined();
  });
});

describe("quote reply plan", () => {
  const records: BufferRecord[] = [
    {
      messageId: "mid-1",
      groupOpenId: "G",
      memberOpenId: "U",
      text: "王国在北方",
      mentioned: false,
      timestampMs: 1,
      packId: "demo",
      matchedRule: "default",
      quoteId: "REFIDX_north",
    },
  ];

  it("labels excerpt speakers with nickname and OpenID", () => {
    const text = formatProactiveExcerpt([
      { ...records[0]!, memberName: "星之瞳&扉" },
    ]);
    expect(text).toContain("星之瞳&扉 (U): 王国在北方");
  });

  it("reads msg_idx and ignores the temporary ref index", () => {
    expect(
      extractQuoteId({
        message_scene: { ext: ["msg_idx=REFIDX_north", "ref_msg_idx=TMP_abc"] },
      }),
    ).toBe("REFIDX_north");
    expect(extractQuoteId({ raw: { messageScene: { ext: [{ msg_idx: "REFIDX_raw" }] } } })).toBe(
      "REFIDX_raw",
    );
  });

  it("keeps only a quote id that appears in the window", () => {
    const plan = parseReplyPlan(
      '```json\n{"pass":true,"quoteId":"NOPE","messageId":"mid-1","content":"北方的王国啊","reason":"故事"}\n```',
      records,
    );
    expect(plan.pass).toBe(true);
    expect(plan.quoteId).toBe("REFIDX_north");
    expect(plan.content).toBe("北方的王国啊");
    expect(plan.readMessageIds).toEqual([]);
  });

  it("keeps only message ids that are in the window when a read-back is requested", () => {
    const qqId = "ROBOT1.0_abc!";
    const plan = parseReplyPlan(
      JSON.stringify({
        pass: true,
        quoteId: "",
        messageId: qqId,
        content: "",
        reason: "要看图",
        readMessageIds: [qqId, "missing", "mid-1", qqId],
      }),
      [
        ...records,
        {
          messageId: qqId,
          groupOpenId: "G",
          memberOpenId: "U",
          text: "[附件1] 类型:图片 URL:https://example.com/a.jpg",
          mentioned: false,
          timestampMs: 2,
          packId: "demo",
          matchedRule: "default",
        },
      ],
    );
    expect(plan.messageId).toBe(qqId);
    expect(plan.readMessageIds).toEqual([qqId, "mid-1"]);
  });

  it("builds an active group message that references the chosen line", () => {
    expect(buildGroupMessageBody({ content: "北方的王国啊", quoteId: "REFIDX_north", msgSeq: 3 })).toEqual({
      msg_type: 0,
      content: "北方的王国啊",
      msg_seq: 3,
      message_reference: { message_id: "REFIDX_north" },
    });
    expect(canPassiveReply(1_000, 1_000 + 4 * 60 * 1000)).toBe(true);
    expect(canPassiveReply(1_000, 1_000 + 6 * 60 * 1000)).toBe(false);
    expect(
      buildGroupMessageBody({
        content: "北方的王国啊",
        replyToMessageId: "mid-1",
        quoteId: "REFIDX_north",
        msgSeq: 4,
      }),
    ).toMatchObject({ msg_id: "mid-1", message_reference: { message_id: "REFIDX_north" } });
  });

  it("reads a bare msgIdx field", () => {
    expect(extractQuoteId({ msgIdx: "REFIDX_top" })).toBe("REFIDX_top");
  });
});

describe("Intake proactive reply", () => {
  const tmpDirs: string[] = [];
  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("asks once the count gate opens and sends a quote reply", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "qgl-proactive-"));
    tmpDirs.push(root);
    fs.mkdirSync(path.join(root, "config"), { recursive: true });
    fs.mkdirSync(path.join(root, "packs", "demo"), { recursive: true });
    fs.writeFileSync(path.join(root, "config", "groups.yaml"), "groups:\n  GROUP1: demo\n", "utf8");
    writePackObject(root, "demo", {
      id: "demo",
      version: "1",
      route: {
        order: ["default"],
        default: { wake: false, buffer: true },
      },
      proactive: {
        pipelines: [
          {
            id: "story",
            steps: [
              { type: "count", every: 2 },
              { type: "ai", question: "是否有故事" },
            ],
          },
        ],
      },
    });
    const registry = new PackRegistry(root);
    const buffer = new BufferStore(path.join(root, "data", "buffer"));
    const ask = vi.fn(async () =>
      JSON.stringify({
        pass: true,
        messageId: "m2",
        quoteId: "REFIDX_story",
        content: "这段设定可以再往下写",
        reason: "有世界观",
      }),
    );
    const sendGroupMessage = vi.fn(async () => ({ sent: true, quoted: true }));
    const intake = new Intake(
      registry,
      buffer,
      path.join(root, "data", "state"),
      { maybeMute: vi.fn() } as unknown as MuteAction,
      {},
      undefined,
      undefined,
      undefined,
      ask,
      { sendGroupMessage },
    );

    const base = {
      channel: "qqbot",
      senderId: "MEMBER1",
      sessionKey: "agent:main:qqbot:group:GROUP1",
      isGroup: true,
    };
    await intake.handle({ ...base, body: "今天吃饭", messageId: "m1" });
    expect(ask).not.toHaveBeenCalled();

    await intake.handle({
      ...base,
      body: "王国在北方，国王没有名字",
      messageId: "m2",
      message_scene: { ext: ["msg_idx=REFIDX_story"] },
    });
    await vi.waitFor(() => expect(sendGroupMessage).toHaveBeenCalledOnce());
    expect(ask).toHaveBeenCalledOnce();
    expect(sendGroupMessage).toHaveBeenCalledWith({
      groupOpenId: "GROUP1",
      content: "这段设定可以再往下写",
      quoteId: "REFIDX_story",
      replyToMessageId: "m2",
      replyToTimestampMs: expect.any(Number),
    });
    const stored = buffer.readRecent("GROUP1", 5);
    expect(stored.find((rec) => rec.messageId === "m2")?.quoteId).toBe("REFIDX_story");
  });

  it("keeps a non-JSON proactive judgment response out of the group", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "qgl-proactive-leak-"));
    tmpDirs.push(root);
    fs.mkdirSync(path.join(root, "config"), { recursive: true });
    fs.mkdirSync(path.join(root, "packs", "demo"), { recursive: true });
    fs.writeFileSync(path.join(root, "config", "groups.yaml"), "groups:\n  GROUP1: demo\n", "utf8");
    writePackObject(root, "demo", {
      id: "demo",
      version: "1",
      route: { order: ["default"], default: { wake: false, buffer: true } },
      proactive: {
        pipelines: [
          { id: "story", steps: [{ type: "count", every: 1 }, { type: "ai", question: "是否有故事" }] },
        ],
      },
    });
    const registry = new PackRegistry(root);
    const buffer = new BufferStore(path.join(root, "data", "buffer"));
    const ask = vi.fn(async () => "我判断这条只是闲聊，不应该主动发言。");
    const sendGroupMessage = vi.fn(async () => ({ sent: true }));
    const intake = new Intake(
      registry,
      buffer,
      path.join(root, "data", "state"),
      { maybeMute: vi.fn() } as unknown as MuteAction,
      {},
      undefined,
      undefined,
      undefined,
      ask,
      { sendGroupMessage },
    );

    await intake.handle({
      channel: "qqbot",
      senderId: "MEMBER1",
      sessionKey: "agent:main:qqbot:group:GROUP1",
      isGroup: true,
      body: "今天吃饭",
      messageId: "m1",
    });
    await vi.waitFor(() => expect(ask).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sendGroupMessage).not.toHaveBeenCalled();
  });
});
