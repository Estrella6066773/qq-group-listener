/**
 * 概率路由：时间越久、落到本规则的消息越多，命中率越高。
 * 联动：PolicyRouter 在 order 走到 chance 时调用；未命中不短路。
 * 最短间隔内不掷骰子。掷骰子本身按条数或分钟节流，避免每条消息都掷。
 */

import type { ChancePolicy, ChanceState, RouteBehavior } from "../types.js";

export const CHANCE_DEFAULTS = {
  behavior: "decide" as RouteBehavior,
  buffer: true,
  minIntervalMinutes: 30,
  stepMinutes: 10,
  stepPercent: 5,
  messageStep: 30,
  messageStepPercent: 5,
  capPercent: 25,
  rollEveryMessages: 10,
  rollEveryMinutes: 10,
};

export type ResolvedChancePolicy = {
  behavior: RouteBehavior;
  buffer: boolean;
  minIntervalMinutes: number;
  stepMinutes: number;
  stepPercent: number;
  messageStep: number;
  messageStepPercent: number;
  capPercent: number;
  rollEveryMessages: number;
  rollEveryMinutes: number;
};

export function emptyChanceState(): ChanceState {
  return {
    startedAtMs: 0,
    lastTriggerAtMs: 0,
    lastRollAtMs: 0,
    messagesSinceRoll: 0,
    messagesSinceTrigger: 0,
  };
}

function positive(value: unknown, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return n;
}

export function normalizeChancePolicy(raw: ChancePolicy | undefined): ResolvedChancePolicy | undefined {
  if (!raw) return undefined;
  const behavior: RouteBehavior = raw.behavior === "execute" ? "execute" : "decide";
  return {
    behavior,
    buffer: raw.buffer !== false,
    minIntervalMinutes: positive(raw.minIntervalMinutes, CHANCE_DEFAULTS.minIntervalMinutes),
    stepMinutes: positive(raw.stepMinutes, CHANCE_DEFAULTS.stepMinutes),
    stepPercent: positive(raw.stepPercent, CHANCE_DEFAULTS.stepPercent),
    messageStep: positive(raw.messageStep, CHANCE_DEFAULTS.messageStep),
    messageStepPercent: positive(raw.messageStepPercent, CHANCE_DEFAULTS.messageStepPercent),
    capPercent: positive(raw.capPercent, CHANCE_DEFAULTS.capPercent),
    rollEveryMessages: Math.max(1, positive(raw.rollEveryMessages, CHANCE_DEFAULTS.rollEveryMessages)),
    rollEveryMinutes: positive(raw.rollEveryMinutes, CHANCE_DEFAULTS.rollEveryMinutes),
  };
}

/** 当前命中率（百分点，已封顶）。elapsed 从上次命中或首次见到闲聊起算。 */
export function chancePercent(
  policy: ResolvedChancePolicy,
  elapsedMs: number,
  messagesSinceTrigger: number,
): number {
  const timeSteps =
    policy.stepMinutes > 0 ? Math.floor(elapsedMs / (policy.stepMinutes * 60 * 1000)) : 0;
  const messageSteps =
    policy.messageStep > 0 ? Math.floor(messagesSinceTrigger / policy.messageStep) : 0;
  const raw = timeSteps * policy.stepPercent + messageSteps * policy.messageStepPercent;
  return Math.min(policy.capPercent, Math.max(0, raw));
}

export type ChanceEval = {
  state: ChanceState;
  rolled: boolean;
  hit: boolean;
  percent: number;
  reason: string;
  behavior: RouteBehavior;
};

/**
 * 处理一条已经落到概率路由的消息。
 * random 返回 [0, 1)。命中率按百分点比较。
 */
export function evaluateChance(
  policy: ResolvedChancePolicy,
  prev: ChanceState,
  nowMs: number,
  random: () => number,
): ChanceEval {
  const startedAtMs = prev.startedAtMs > 0 ? prev.startedAtMs : nowMs;
  const messagesSinceTrigger = prev.messagesSinceTrigger + 1;
  const messagesSinceRoll = prev.messagesSinceRoll + 1;
  const anchor = prev.lastTriggerAtMs > 0 ? prev.lastTriggerAtMs : startedAtMs;
  const elapsed = Math.max(0, nowMs - anchor);
  const minMs = policy.minIntervalMinutes * 60 * 1000;
  const base: ChanceState = {
    startedAtMs,
    lastTriggerAtMs: prev.lastTriggerAtMs,
    lastRollAtMs: prev.lastRollAtMs,
    messagesSinceRoll,
    messagesSinceTrigger,
  };

  if (elapsed < minMs) {
    return {
      state: base,
      rolled: false,
      hit: false,
      percent: 0,
      reason: `min_interval<${policy.minIntervalMinutes}m`,
      behavior: policy.behavior,
    };
  }

  const percent = chancePercent(policy, elapsed, messagesSinceTrigger);
  const sinceRoll = prev.lastRollAtMs > 0 ? nowMs - prev.lastRollAtMs : Number.POSITIVE_INFINITY;
  const rollByCount = messagesSinceRoll >= policy.rollEveryMessages;
  const rollByTime =
    policy.rollEveryMinutes <= 0 || sinceRoll >= policy.rollEveryMinutes * 60 * 1000;
  const due = prev.lastRollAtMs === 0 || rollByCount || rollByTime;
  if (!due) {
    return {
      state: base,
      rolled: false,
      hit: false,
      percent,
      reason: "roll_not_due",
      behavior: policy.behavior,
    };
  }

  const draw = random();
  const hit = percent > 0 && draw < percent / 100;
  const rolledState: ChanceState = {
    ...base,
    lastRollAtMs: nowMs,
    messagesSinceRoll: 0,
    lastTriggerAtMs: hit ? nowMs : prev.lastTriggerAtMs,
    messagesSinceTrigger: hit ? 0 : messagesSinceTrigger,
  };
  return {
    state: rolledState,
    rolled: true,
    hit,
    percent,
    reason: hit ? `hit p=${percent}` : `miss p=${percent}`,
    behavior: policy.behavior,
  };
}
