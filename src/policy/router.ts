/**
 * PolicyRouter：按 pack.route.order 短路求值。
 * 联动：Intake → evaluate → BufferStore / Actions；不直接碰 I/O。
 */

import { evaluateChance, normalizeChancePolicy } from "./chance.js";
import { isMentioned } from "./matchers.js";
import { evaluateMatchPolicy, evaluatePolicyMatch } from "./match-policy.js";
import type {
  ChanceState,
  InboundMessage,
  PolicyPack,
  RouteBehavior,
  RouteDecision,
  RouteRule,
  RouteRuleKind,
} from "../types.js";

export type EvaluateOptions = {
  nowMs?: number;
  chanceState?: ChanceState;
  /** 返回 [0, 1)。缺省用 Math.random。 */
  random?: () => number;
};

/** 未写 behavior 时：直接唤醒或带侧效都算执行，否则只观察。 */
export function resolveBehavior(rule: RouteRule, hasActions: boolean): RouteBehavior | "observe" {
  if (rule.behavior === "execute" || rule.behavior === "decide") return rule.behavior;
  if (rule.wake || hasActions) return "execute";
  return "observe";
}

export function evaluate(
  msg: InboundMessage,
  pack: PolicyPack,
  options: EvaluateOptions = {},
): RouteDecision {
  const order = pack.route.order?.length
    ? pack.route.order
    : (["mention", "keyword", "default"] as RouteRuleKind[]);

  let chanceState: ChanceState | undefined;

  for (const kind of order) {
    if (kind === "mention") {
      const rule = pack.route.mention;
      if (!rule) continue;
      if (msg.mentioned || isMentioned({ mentioned: msg.mentioned })) {
        return fromRule(pack, "mention", rule, []);
      }
      continue;
    }

    if (kind === "summon") {
      const rule = pack.route.summon;
      if (!rule) continue;
      // 喊名字：命中后交给「要不要回复」的判断，不直接唤醒即时模型。
      const hits = evaluatePolicyMatch(msg.text, pack, rule.match);
      if (hits.length === 0) continue;
      return fromRule(pack, "summon", rule, hits);
    }

    if (kind === "keyword") {
      const rule = pack.route.keyword;
      if (!rule) continue;
      // 有 match AST 走可组合规则；否则扁平 keywords（已扣全局 excludeCategories）
      const hits = evaluateMatchPolicy(msg.text, pack);
      if (hits.length === 0) continue;
      const actions: RouteDecision["actions"] = [];
      if (rule.onHit === "countAndMaybeMute") {
        actions.push({ type: "countAndMaybeMute", matchedKeywords: hits });
      }
      if (rule.recallHitMessage) {
        actions.push({ type: "recallMessage", matchedKeywords: hits });
      }
      return fromRule(pack, "keyword", rule, hits, actions);
    }

    if (kind === "chance") {
      const policy = normalizeChancePolicy(pack.route.chance);
      if (!policy || !options.chanceState) continue;
      const ev = evaluateChance(
        policy,
        options.chanceState,
        options.nowMs ?? msg.timestampMs,
        options.random ?? Math.random,
      );
      chanceState = ev.state;
      if (!ev.hit) continue;
      const rule: RouteRule = {
        wake: policy.behavior === "execute",
        buffer: policy.buffer,
        behavior: policy.behavior,
      };
      return {
        ...fromRule(pack, "chance", rule, []),
        chanceState,
        chance: {
          rolled: ev.rolled,
          hit: true,
          percent: ev.percent,
          reason: ev.reason,
        },
      };
    }

    if (kind === "default") {
      const rule = pack.route.default;
      return { ...fromRule(pack, "default", rule, []), ...(chanceState ? { chanceState } : {}) };
    }
  }

  // Fail-safe: buffer silently if pack is misconfigured
  return {
    packId: pack.id,
    matchedRule: "default",
    behavior: "observe",
    wake: false,
    buffer: true,
    matchedKeywords: [],
    actions: [],
    ...(chanceState ? { chanceState } : {}),
  };
}

function fromRule(
  pack: PolicyPack,
  matchedRule: RouteRuleKind,
  rule: RouteRule,
  matchedKeywords: string[],
  actions: RouteDecision["actions"] = [],
): RouteDecision {
  const behavior = resolveBehavior(rule, actions.length > 0);
  return {
    packId: pack.id,
    matchedRule,
    behavior,
    // 决策不把本条放进即时会话。执行且 wake 才直接回复。
    wake: behavior === "execute" && Boolean(rule.wake),
    buffer: Boolean(rule.buffer),
    matchedKeywords,
    actions,
  };
}
