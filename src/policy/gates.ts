/**
 * 主动对话门：次数门、概率门、AI 决策门按管道串联。
 * 联动：Intake 每条入站调用 evaluateProactive；未开口不叫模型。
 * 前面的门不过，后面的门不跑。多条管道各自计次，同一条消息最多开口一次。
 */

import type {
  BufferRecord,
  GatePipeline,
  GateStep,
  PipelineCursor,
  ProactivePolicy,
  ProactiveState,
} from "../types.js";
import { formatMemberLabel, redactHeavyText } from "../wake-context.js";

/** AI 门在途超过此时长，下一条消息可以重问，避免重启后永远卡住。 */
export const AI_WAIT_MS = 3 * 60 * 1000;

export const CHECK_EVERY_MESSAGES = 50;
export const CHECK_EVERY_MINUTES = 60;

export const CHECK_GATE_QUESTION =
  "判断这个话题是否值得深入讨论。闲聊、表情、复读、打招呼、事务通知，通常不值得介入。如果和世界观设计或文字创作有关（设定、剧情、角色、故事、在写或在改一段文字），必须介入。只有值得深入，或属于必须介入的那一类时，才通过，并选一句最值得接的原话做引用回复。";

export function defaultProactivePolicy(): ProactivePolicy {
  return {
    pipelines: [
      {
        id: "check",
        steps: [
          { type: "due", every: CHECK_EVERY_MESSAGES, everyMinutes: CHECK_EVERY_MINUTES },
          { type: "ai", question: CHECK_GATE_QUESTION },
        ],
      },
    ],
  };
}

export function emptyCursor(): PipelineCursor {
  return { seen: 0, step: 0, awaitingAi: false, awaitingSinceMs: 0, windowStartedMs: 0 };
}

export function emptyProactiveState(): ProactiveState {
  return { lastMessageId: "", pipelines: {} };
}

function positiveInt(value: unknown, fallback: number): number {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n) || n < 1) return fallback;
  return n;
}

export function normalizeProactive(raw: unknown): ProactivePolicy | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const list = (raw as { pipelines?: unknown }).pipelines;
  if (!Array.isArray(list)) return undefined;
  const pipelines: GatePipeline[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const id = String((item as { id?: unknown }).id ?? "").trim();
    if (!id || seen.has(id)) continue;
    const stepsRaw = (item as { steps?: unknown }).steps;
    if (!Array.isArray(stepsRaw)) continue;
    const steps: GateStep[] = [];
    for (const step of stepsRaw) {
      if (!step || typeof step !== "object") continue;
      const type = (step as { type?: unknown }).type;
      if (type === "count") {
        steps.push({ type: "count", every: positiveInt((step as { every?: unknown }).every, 50) });
      } else if (type === "due") {
        steps.push({
          type: "due",
          every: positiveInt((step as { every?: unknown }).every, CHECK_EVERY_MESSAGES),
          everyMinutes: positiveInt((step as { everyMinutes?: unknown }).everyMinutes, CHECK_EVERY_MINUTES),
        });
      } else if (type === "chance") {
        const percent = Number((step as { percent?: unknown }).percent);
        const clamped = Number.isFinite(percent) ? Math.min(100, Math.max(0, percent)) : 0;
        steps.push({ type: "chance", percent: clamped });
      } else if (type === "ai") {
        const question = String((step as { question?: unknown }).question ?? "").trim();
        if (!question) continue;
        steps.push({ type: "ai", question });
      }
    }
    if (steps.length === 0) continue;
    seen.add(id);
    pipelines.push({ id, steps });
  }
  if (pipelines.length === 0) return undefined;
  return { pipelines };
}

export function normalizeCursor(raw: Partial<PipelineCursor> | undefined, stepCount: number): PipelineCursor {
  const step = Math.floor(Number(raw?.step) || 0);
  const bounded = step < 0 || step > stepCount ? 0 : step;
  return {
    seen: Math.max(0, Math.floor(Number(raw?.seen) || 0)),
    step: bounded,
    awaitingAi: raw?.awaitingAi === true,
    awaitingSinceMs: Math.max(0, Math.floor(Number(raw?.awaitingSinceMs) || 0)),
    windowStartedMs: Math.max(0, Math.floor(Number(raw?.windowStartedMs) || 0)),
  };
}

export type AdvanceStatus = "idle" | "held" | "speak" | "ask";

export type AdvanceResult = {
  cursor: PipelineCursor;
  status: AdvanceStatus;
  question?: string;
  reason: string;
};

function freshAwaiting(cursor: PipelineCursor, nowMs: number): boolean {
  if (!cursor.awaitingAi) return false;
  if (cursor.awaitingSinceMs <= 0) return true;
  return nowMs - cursor.awaitingSinceMs < AI_WAIT_MS;
}

/**
 * 推进一步。silent=false 或 blocked=true 时，次数仍会计入，
 * 但概率门、AI 门和开口会停在原地，留给下一条安静的消息。
 * countMessage=false 时不增加条数，只按「平均每小时」掷一次，未中也不补。
 */
export function advancePipeline(input: {
  pipeline: GatePipeline;
  prev: PipelineCursor;
  silent: boolean;
  blocked: boolean;
  nowMs: number;
  random: () => number;
  countMessage?: boolean;
}): AdvanceResult {
  const steps = input.pipeline.steps;
  const prev = normalizeCursor(input.prev, steps.length);
  if (freshAwaiting(prev, input.nowMs)) {
    return { cursor: prev, status: "idle", reason: "awaiting_ai" };
  }

  let seen = prev.seen;
  // 等待超时后 awaiting 已被 freshAwaiting 放行，step 仍停在 AI 门上，次数不重计。
  let step = prev.step;
  let windowStartedMs = prev.windowStartedMs;
  const countMessage = input.countMessage !== false;

  const parked = (status: "idle" | "held", reason: string): AdvanceResult => ({
    cursor: { seen, step, awaitingAi: false, awaitingSinceMs: 0, windowStartedMs },
    status,
    reason,
  });

  while (step < steps.length) {
    const gate = steps[step]!;
    if (gate.type === "count") {
      const every = Math.max(1, gate.every);
      if (countMessage) seen += 1;
      if (seen < every) {
        return parked("idle", `count ${seen}/${every}`);
      }
      seen = 0;
      windowStartedMs = 0;
      step += 1;
      continue;
    }

    if (gate.type === "due") {
      const every = Math.max(1, gate.every);
      const everyMinutes = Math.max(1, gate.everyMinutes);
      if (countMessage) {
        seen += 1;
        if (!windowStartedMs) windowStartedMs = input.nowMs;
      }
      if (!input.silent || input.blocked) {
        return parked("held", input.blocked ? "blocked" : "not_silent");
      }
      const hit = countMessage
        ? input.random() < 1 / every
        : seen >= 1 && input.random() < 1 / everyMinutes;
      if (!hit) {
        return parked("idle", countMessage ? `due_miss 1/${every}` : `due_time_miss 1/${everyMinutes}`);
      }
      step += 1;
      continue;
    }

    if (!input.silent || input.blocked) {
      return parked("held", input.blocked ? "blocked" : "not_silent");
    }

    if (gate.type === "chance") {
      const percent = gate.percent;
      const hit = percent > 0 && input.random() < percent / 100;
      if (!hit) {
        return {
          cursor: emptyCursor(),
          status: "idle",
          reason: `chance_miss ${percent}`,
        };
      }
      step += 1;
      continue;
    }

    return {
      cursor: { seen, step, awaitingAi: true, awaitingSinceMs: input.nowMs, windowStartedMs },
      status: "ask",
      question: gate.question,
      reason: "ai",
    };
  }

  if (!input.silent || input.blocked) {
    return parked("held", input.blocked ? "blocked" : "not_silent");
  }
  return { cursor: emptyCursor(), status: "speak", reason: "passed" };
}

export type ProactiveOpening = {
  pipelineId: string;
  status: "speak" | "ask";
  question?: string;
  reason: string;
};

/**
 * 同一条 messageId 只计一次。按管道顺序求值；先开口的占用这一条，
 * 其余管道若也到了概率门或 AI 门，则停在那一步，下一条再继续。
 */
export function evaluateProactive(input: {
  policy: ProactivePolicy;
  prev: ProactiveState;
  messageId: string;
  silent: boolean;
  nowMs: number;
  random: () => number;
  /** 为 false 时不把这条算进次数，只用来检查小时是否已到。 */
  countMessage?: boolean;
}): { state: ProactiveState; opening: ProactiveOpening | null } {
  if (input.messageId && input.prev.lastMessageId === input.messageId) {
    return { state: input.prev, opening: null };
  }

  const pipelines: Record<string, PipelineCursor> = {};
  let opening: ProactiveOpening | null = null;
  const anyFreshAwaiting = input.policy.pipelines.some((pipeline) =>
    freshAwaiting(
      normalizeCursor(input.prev.pipelines[pipeline.id], pipeline.steps.length),
      input.nowMs,
    ),
  );
  let claimed = anyFreshAwaiting;

  for (const pipeline of input.policy.pipelines) {
    const result = advancePipeline({
      pipeline,
      prev: input.prev.pipelines[pipeline.id] ?? emptyCursor(),
      silent: input.silent,
      blocked: claimed,
      nowMs: input.nowMs,
      random: input.random,
      countMessage: input.countMessage,
    });
    pipelines[pipeline.id] = result.cursor;
    if (!opening && (result.status === "speak" || result.status === "ask")) {
      opening = {
        pipelineId: pipeline.id,
        status: result.status,
        ...(result.question ? { question: result.question } : {}),
        reason: result.reason,
      };
      claimed = true;
    }
  }

  return {
    state: { lastMessageId: input.messageId || input.prev.lastMessageId, pipelines },
    opening,
  };
}

/** 给模型看的窗口。quoteId 才能用来引用回复。决策阶段略去图片、文件和链接。 */
export function formatProactiveExcerpt(
  records: BufferRecord[],
  options: { omitHeavy?: boolean } = {},
): string {
  if (records.length === 0) return "（这个窗口里没有聊天记录）";
  return records
    .map((rec, index) => {
      const quote = rec.quoteId ? ` quoteId=${rec.quoteId}` : " quoteId=";
      const text = options.omitHeavy ? redactHeavyText(rec.text) : rec.text;
      const kind = rec.kind ?? "message";
      if (kind !== "message") {
        return `[${index + 1}] messageId=${rec.messageId}${quote} ${text}`;
      }
      const who = formatMemberLabel(rec.memberName, rec.memberOpenId);
      return `[${index + 1}] messageId=${rec.messageId}${quote} ${who}: ${text}`;
    })
    .join("\n");
}
