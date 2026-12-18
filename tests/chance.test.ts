import { describe, expect, it } from "vitest";
import { emptyChanceState, evaluateChance, normalizeChancePolicy } from "../src/policy/chance.js";
import { evaluate } from "../src/policy/router.js";
import type { ChancePolicy, InboundMessage, PolicyPack } from "../src/types.js";

const MIN = 60 * 1000;

function policy(partial: ChancePolicy = {}) {
  const resolved = normalizeChancePolicy({
    behavior: "decide",
    minIntervalMinutes: 30,
    stepMinutes: 10,
    stepPercent: 5,
    messageStep: 30,
    messageStepPercent: 5,
    capPercent: 25,
    rollEveryMessages: 10,
    rollEveryMinutes: 10,
    ...partial,
  });
  if (!resolved) throw new Error("policy");
  return resolved;
}

describe("chance probability", () => {
  it("does not roll inside the minimum interval", () => {
    const start = 1_000_000;
    const first = evaluateChance(policy(), emptyChanceState(), start, () => 0);
    expect(first.rolled).toBe(false);
    expect(first.hit).toBe(false);
    expect(first.reason).toContain("min_interval");

    const later = evaluateChance(policy(), first.state, start + 29 * MIN, () => 0);
    expect(later.hit).toBe(false);
    expect(later.rolled).toBe(false);
  });

  it("raises the chance with time and message count, then caps it", () => {
    const start = 1_000_000;
    let state = evaluateChance(policy(), emptyChanceState(), start, () => 0).state;
    state = {
      ...state,
      messagesSinceTrigger: 29,
      messagesSinceRoll: 9,
    };
    const atThirtyMinutes = evaluateChance(policy(), state, start + 30 * MIN, () => 0.99);
    // 3 个时间台阶 = 15%，再加满 30 条消息 = 20%。0.99 高于 20%，所以不中。
    expect(atThirtyMinutes.rolled).toBe(true);
    expect(atThirtyMinutes.hit).toBe(false);
    expect(atThirtyMinutes.percent).toBe(20);
    expect(atThirtyMinutes.state.messagesSinceTrigger).toBe(30);

    const capped = evaluateChance(
      policy(),
      { ...atThirtyMinutes.state, messagesSinceRoll: 9, messagesSinceTrigger: 299 },
      start + 120 * MIN,
      () => 0.5,
    );
    expect(capped.percent).toBe(25);
  });

  it("does not reset the ramp on a miss, and resets it on a hit", () => {
    const start = 1_000_000;
    const seeded = {
      ...emptyChanceState(),
      startedAtMs: start,
      messagesSinceTrigger: 29,
      messagesSinceRoll: 9,
    };
    const miss = evaluateChance(policy(), seeded, start + 40 * MIN, () => 0.99);
    expect(miss.hit).toBe(false);
    expect(miss.state.lastTriggerAtMs).toBe(0);
    expect(miss.state.messagesSinceTrigger).toBeGreaterThan(29);

    const hit = evaluateChance(policy(), miss.state, start + 50 * MIN, () => 0);
    expect(hit.hit).toBe(true);
    expect(hit.behavior).toBe("decide");
    expect(hit.state.lastTriggerAtMs).toBe(start + 50 * MIN);
    expect(hit.state.messagesSinceTrigger).toBe(0);
    expect(hit.state.messagesSinceRoll).toBe(0);
  });

  it("waits for the roll cadence instead of rolling every message", () => {
    const start = 1_000_000;
    const afterGap = {
      ...emptyChanceState(),
      startedAtMs: start,
      lastRollAtMs: start + 30 * MIN,
      messagesSinceRoll: 1,
      messagesSinceTrigger: 10,
    };
    const soon = evaluateChance(policy(), afterGap, start + 31 * MIN, () => 0);
    expect(soon.rolled).toBe(false);
    expect(soon.reason).toBe("roll_not_due");
  });
});

describe("router chance behavior", () => {
  const pack = {
    id: "t",
    version: "1",
    packDir: ".",
    keywords: [],
    categories: {},
    looseKeywords: [],
    excludeCategories: [],
    route: {
      order: ["mention", "chance", "default"],
      mention: { behavior: "execute", wake: true, buffer: true },
      chance: policy({ behavior: "decide" }),
      default: { wake: false, buffer: true },
    },
  } as PolicyPack;

  const msg = (partial: Partial<InboundMessage>): InboundMessage => ({
    messageId: "m",
    groupOpenId: "G",
    memberOpenId: "U",
    text: "你好",
    mentioned: false,
    timestampMs: 5_000_000,
    ...partial,
  });

  it("executes a mention without consulting chance", () => {
    const state = emptyChanceState();
    const decision = evaluate(msg({ mentioned: true }), pack, { chanceState: state, random: () => 0 });
    expect(decision.matchedRule).toBe("mention");
    expect(decision.behavior).toBe("execute");
    expect(decision.wake).toBe(true);
    expect(decision.chanceState).toBeUndefined();
  });

  it("falls through when the dice misses", () => {
    const state = {
      ...emptyChanceState(),
      startedAtMs: 1,
      messagesSinceRoll: 9,
    };
    const decision = evaluate(msg({ timestampMs: 1 + 40 * MIN }), pack, {
      chanceState: state,
      nowMs: 1 + 40 * MIN,
      random: () => 0.99,
    });
    expect(decision.matchedRule).toBe("default");
    expect(decision.behavior).toBe("observe");
    expect(decision.wake).toBe(false);
    expect(decision.chanceState?.lastRollAtMs).toBe(1 + 40 * MIN);
  });

  it("asks for a separate decision when the dice hits", () => {
    const state = {
      ...emptyChanceState(),
      startedAtMs: 1,
      messagesSinceRoll: 9,
    };
    const decision = evaluate(msg({ timestampMs: 1 + 40 * MIN }), pack, {
      chanceState: state,
      nowMs: 1 + 40 * MIN,
      random: () => 0,
    });
    expect(decision.matchedRule).toBe("chance");
    expect(decision.behavior).toBe("decide");
    expect(decision.wake).toBe(false);
    expect(decision.chance?.hit).toBe(true);
  });
});
