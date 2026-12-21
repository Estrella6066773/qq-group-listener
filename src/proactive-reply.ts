/**
 * 主动对话的模型往返：从入站取出可引用的 msg_idx，解析模型给出的回复计划。
 * 联动：Intake 把计划交给 ReplyAction。五分钟内优先用平台 messageId 做被动回复；
 * 更早的消息才依赖 quoteId 写入 message_reference。
 * 注意：OpenClaw 入站能从 message_scene.ext 取出 REFIDX_…。
 * dsh-im 的 QQ 群历史不保存引用索引，DSH 路径上 extractQuoteId 通常得到空字符串。
 */

import type { BufferRecord } from "./types.js";

export type ReplyPlan = {
  pass: boolean;
  content: string;
  quoteId: string;
  messageId: string;
  reason: string;
  /** 决策或回复认为必须看这些消息里的图片、文件或链接。 */
  readMessageIds: string[];
};

const CONTENT_MAX = 1500;

export function extractQuoteId(event: unknown): string {
  const roots: unknown[] = [event];
  if (event && typeof event === "object") {
    const bag = event as Record<string, unknown>;
    for (const key of ["raw", "data", "payload", "message", "d"]) {
      if (bag[key] && typeof bag[key] === "object") roots.push(bag[key]);
    }
  }
  for (const root of roots) {
    if (!root || typeof root !== "object") continue;
    const bag = root as Record<string, unknown>;
    const direct = quoteFromExtItem(bag.msgIdx ?? bag.msg_idx);
    if (direct) return direct;
    const elements = bag.msgElements ?? bag.msg_elements;
    if (Array.isArray(elements)) {
      for (const element of elements) {
        if (!element || typeof element !== "object") continue;
        const fromElement = quoteFromExtItem(
          (element as { msg_idx?: unknown; msgIdx?: unknown }).msg_idx ??
            (element as { msgIdx?: unknown }).msgIdx,
        );
        if (fromElement) return fromElement;
      }
    }
    for (const key of ["message_scene", "messageScene"]) {
      const scene = bag[key];
      if (!scene || typeof scene !== "object") continue;
      const ext = (scene as { ext?: unknown }).ext;
      const id = quoteFromExt(ext);
      if (id) return id;
    }
  }
  return "";
}

function quoteFromExt(ext: unknown): string {
  if (!Array.isArray(ext)) return "";
  for (const item of ext) {
    const id = quoteFromExtItem(item);
    if (id) return id;
  }
  return "";
}

function quoteFromExtItem(item: unknown): string {
  if (typeof item === "string") {
    const matched = /(?:^|[;\s])msg_idx=(\S+)/.exec(item);
    const id = (matched?.[1] ?? item).replace(/[;,]$/, "").trim();
    if (!id || id.startsWith("TMP_") || id.length > 200) return "";
    if (!/^[A-Za-z0-9_+=./:-]+$/.test(id)) return "";
    return id;
  }
  if (!item || typeof item !== "object") return "";
  const bag = item as Record<string, unknown>;
  if (typeof bag.msg_idx === "string" && bag.msg_idx && !bag.msg_idx.startsWith("TMP_")) {
    return bag.msg_idx;
  }
  if (bag.key === "msg_idx" && typeof bag.value === "string" && !bag.value.startsWith("TMP_")) {
    return bag.value;
  }
  return "";
}

export function extractModelText(result: unknown, depth = 0): string {
  if (depth > 4 || result == null) return "";
  if (typeof result === "string") return result;
  if (Array.isArray(result)) {
    return result
      .map((item) => extractModelText(item, depth + 1))
      .filter((part) => part.trim())
      .join("\n");
  }
  if (typeof result !== "object") return "";
  const bag = result as Record<string, unknown>;
  for (const key of ["text", "finalText", "output", "message", "reply"]) {
    const value = bag[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  if (typeof bag.content === "string" && bag.content.trim()) return bag.content;
  if (Array.isArray(bag.content)) {
    const joined = bag.content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
          return (part as { text: string }).text;
        }
        return "";
      })
      .filter((part) => part.trim())
      .join("\n");
    if (joined.trim()) return joined;
  }
  if (Array.isArray(bag.payloads)) {
    const joined = extractModelText(bag.payloads, depth + 1);
    if (joined.trim()) return joined;
  }
  for (const key of ["result", "data", "response"]) {
    const nested = extractModelText(bag[key], depth + 1);
    if (nested.trim()) return nested;
  }
  return "";
}

export const JSON_PLAN = `只输出一个 JSON 对象，不要其它文字：
{"pass":false,"quoteId":"","messageId":"","content":"","reason":"","readMessageIds":[]}
content 是要发到群里的一句话。messageId 必须复制你要接的那一行。
quoteId 只有该行写了才填（形如 REFIDX_），没有就留空。插件会尽量回复这一句：五分钟内的消息直接回复它；更早的消息在有 quoteId 时用引用。DSH 群历史通常没有 quoteId，这时只填 messageId。
readMessageIds 只在必须阅读某几条消息里的图片、文件或链接时填写，每项必须是窗口里的 messageId。能凭文字回复就留空数组。
不要编造不存在的 id。`;

const OMIT_NOTE =
  "窗口里的图片、文件和链接已换成 [图片]、[视频]、[文件]、[链接]，没有把内容交给你。只有必须看这些内容才能回复时，才把对应 messageId 放进 readMessageIds。";

export const SUMMON_REPLY_QUESTION =
  "有人在正文里叫了你的名字，但没有 @ 你。判断要不要回复这一句。只是随口提到名字、闲聊带过、并不是在跟你说话，就不要回。如果对方是在跟你说话，或这个话题值得深入讨论，或和世界观设计、文字创作有关，就回复，并尽量接住被叫到的那一句。";

export function buildAiGatePrompt(input: {
  groupOpenId: string;
  question: string;
  excerpt: string;
}): string {
  return [
    "你被单独叫起来做一次判断，不是在即时会话里接话。",
    "先看这个窗口里的群聊，只判断是否满足下面的条件。不满足就 pass=false，不要为了被叫醒而发言。",
    `群 OpenID：${input.groupOpenId}`,
    "",
    "条件：",
    input.question.trim(),
    "",
    "窗口：",
    input.excerpt,
    "",
    "若 pass=true：content 写一条主动回复，并尽量引用窗口里最值得接的那一句。",
    OMIT_NOTE,
    JSON_PLAN,
  ].join("\n");
}

export function buildSpeakPrompt(input: {
  groupOpenId: string;
  reason: string;
  excerpt: string;
}): string {
  return [
    "次数门和概率门已经通过，现在要主动说一句，不要再判断要不要开口。",
    "从窗口里选一句最值得接的话，优先用它的 quoteId 做引用回复。",
    "只说一句，口语、短、顺着上文，不要自我介绍，不要总结整个窗口。",
    `群 OpenID：${input.groupOpenId}`,
    `触发原因：${input.reason}`,
    "",
    "窗口：",
    input.excerpt,
    "",
    "这次 pass 固定为 true。",
    OMIT_NOTE,
    JSON_PLAN,
  ].join("\n");
}

/** 回复阶段补读：带上被点名消息的原文。模型还可以再要一轮。 */
export function buildReadBackPrompt(input: {
  groupOpenId: string;
  excerpt: string;
  disclosed: string;
}): string {
  return [
    "你已经决定要回复。下面先是略去图片、文件和链接的窗口，再是你点名要看的原文。",
    "原文里的图片已按分辨率缩小，每张不超过 1MB。",
    "写出最终要发到群里的一句话。如果还要再看别的消息里的图片、文件或链接，把那些 messageId 放进 readMessageIds，content 先留空。",
    "已经给过原文的消息不要再要。",
    `群 OpenID：${input.groupOpenId}`,
    "",
    "窗口：",
    input.excerpt,
    "",
    "点名阅读的原文：",
    input.disclosed,
    "",
    "这次 pass 固定为 true。",
    JSON_PLAN,
  ].join("\n");
}

export function emptyReplyPlan(): ReplyPlan {
  return { pass: false, content: "", quoteId: "", messageId: "", reason: "", readMessageIds: [] };
}

export function parseReplyPlan(raw: string, records: BufferRecord[]): ReplyPlan {
  const parsed = extractJsonObject(raw);
  if (!parsed) return emptyReplyPlan();
  const messageId = cleanId(parsed.messageId);
  const requestedQuote = cleanId(parsed.quoteId);
  const quoteId = resolveQuoteId(requestedQuote, messageId, records);
  const content = cleanContent(parsed.content);
  const pass = parsed.pass === true || parsed.pass === "true";
  const reason = typeof parsed.reason === "string" ? parsed.reason.trim().slice(0, 200) : "";
  const readMessageIds = cleanIdList(parsed.readMessageIds, records);
  return { pass, content, quoteId, messageId, reason, readMessageIds };
}

/**
 * DSH 群会话可能按人设直接说话，不一定输出 JSON。
 * 有 JSON 计划时仍按计划执行；没有 JSON 时把助手正文当作要发到群里的话。
 */
export function parseSessionReply(raw: string, records: BufferRecord[]): ReplyPlan {
  const parsed = extractJsonObject(raw);
  if (parsed) return parseReplyPlan(raw, records);
  // 模型显然在尝试输出 JSON 计划但格式坏了时宁可沉默，也不能把半截 JSON 或判断过程当群聊正文发出去。
  const trimmed = raw.trim();
  if (/^```/.test(trimmed) || /^\{/.test(trimmed) || /"(?:pass|quoteId|messageId|readMessageIds)"\s*:/.test(trimmed)) {
    return emptyReplyPlan();
  }
  const content = cleanContent(raw);
  if (!content) return emptyReplyPlan();
  return { pass: true, content, quoteId: "", messageId: "", reason: "session-text", readMessageIds: [] };
}

function cleanIdList(value: unknown, records: BufferRecord[]): string[] {
  if (!Array.isArray(value)) return [];
  const allowed = new Set(records.map((rec) => rec.messageId));
  const ids: string[] = [];
  for (const item of value) {
    const id = cleanId(item);
    if (!id || !allowed.has(id) || ids.includes(id)) continue;
    ids.push(id);
    if (ids.length >= 20) break;
  }
  return ids;
}

function resolveQuoteId(quoteId: string, messageId: string, records: BufferRecord[]): string {
  const allowed = new Set(records.map((rec) => rec.quoteId).filter((id): id is string => Boolean(id)));
  if (quoteId && allowed.has(quoteId)) return quoteId;
  if (messageId) {
    const found = records.find((rec) => rec.messageId === messageId && rec.quoteId);
    if (found?.quoteId) return found.quoteId;
  }
  return "";
}

function cleanId(value: unknown): string {
  if (typeof value !== "string") return "";
  const id = value.trim();
  if (!id || id.length > 500) return "";
  if (!/^[A-Za-z0-9_+=./:!-]+$/.test(id)) return "";
  return id;
}

function cleanContent(value: unknown): string {
  if (typeof value !== "string") return "";
  const text = value.replace(/\s+/g, " ").trim();
  if (!text) return "";
  return text.slice(0, CONTENT_MAX);
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(trimmed);
  const body = fence?.[1]?.trim() || trimmed;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const value = JSON.parse(body.slice(start, end + 1)) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    return value as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** 群被动回复大约 5 分钟内有效。留一点余量，避免卡在过期边界上。 */
export const PASSIVE_REPLY_MS = 4.5 * 60 * 1000;

export function canPassiveReply(timestampMs: number | undefined, nowMs: number): boolean {
  if (!timestampMs || timestampMs <= 0) return false;
  const age = nowMs - timestampMs;
  return age >= 0 && age <= PASSIVE_REPLY_MS;
}

/**
 * 主动或被动群消息。
 * replyToMessageId 只在五分钟窗口内写入 msg_id，用来回复那一条。
 * quoteId 写入 message_reference，用来挂引用气泡。
 */
export function buildGroupMessageBody(input: {
  content: string;
  quoteId?: string;
  replyToMessageId?: string;
  msgSeq: number;
}): Record<string, unknown> {
  const body: Record<string, unknown> = {
    msg_type: 0,
    content: input.content,
    msg_seq: input.msgSeq,
  };
  if (input.replyToMessageId) body.msg_id = input.replyToMessageId;
  if (input.quoteId) body.message_reference = { message_id: input.quoteId };
  return body;
}
