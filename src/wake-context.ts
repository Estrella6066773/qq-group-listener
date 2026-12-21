/**
 * 唤醒上下文：把插件缓冲里的近期群聊天拼成系统提示词片段。
 * 联动：DSH 适配层通过 ctx.systemPrompt.context 在该群会话组装提示词时注入。
 * 泄流闸只决定「何时」响应，不限制回复内容。
 * 注意：静默消息不会进入该群的 DSH 会话历史，必须由此旁路补回。
 * OpenClaw 的 before_prompt_build / prependContext 在 DSH 里不存在，不要按那套钩子改注入点。
 */

import type { BufferRecord } from "./types.js";

export type WakeContextOptions = {
  enabled?: boolean;
  /** 最多注入多少条缓冲记录（含系统 mute/recall 事件）。默认 100。 */
  maxMessages?: number;
  /** 注入文本总字符上限。默认 200000。 */
  maxChars?: number;
};

/** 回复时读取的聊天记录条数上限。 */
export const CONTEXT_MESSAGE_CAP = 100;
const DEFAULT_MAX_MESSAGES = CONTEXT_MESSAGE_CAP;
const DEFAULT_MAX_CHARS = 200_000;

const ATTACHMENT_LINE = /^(?:[ \t]*)(?:\[附件\d+\]|\[卡片消息\]).*$/gm;
const INLINE_ATTACHMENT = /<attachment\b[^>]*>/gi;
const URL_TEXT = /\b(?:https?:\/\/|magnet:\?)[^\s)>\]]+/gi;

function heavyMarker(text: string): string {
  if (/图片|image/i.test(text)) return "[图片]";
  if (/视频|video/i.test(text)) return "[视频]";
  if (/卡片|链接|http/i.test(text)) return "[链接]";
  return "[文件]";
}

/** 决策阶段不看图片、文件和链接，只留标记，避免把地址和附件正文交给判断。 */
export function redactHeavyText(text: string): string {
  const withoutLines = text.replace(ATTACHMENT_LINE, (line) => heavyMarker(line));
  const withoutTags = withoutLines.replace(INLINE_ATTACHMENT, (tag) => heavyMarker(tag));
  return withoutTags.replace(URL_TEXT, "[链接]");
}

export function pickRecentRecords(
  records: BufferRecord[],
  maxMessages = DEFAULT_MAX_MESSAGES,
): BufferRecord[] {
  if (maxMessages <= 0 || records.length === 0) return [];
  return records.slice(-maxMessages);
}

function formatTs(ms: number): string {
  try {
    return new Date(ms).toLocaleString("zh-CN", { hour12: false });
  } catch {
    return String(ms);
  }
}

/**
 * 群成员显示标签：有昵称时写成「昵称 (OpenID)」，既让模型知道是谁，
 * 又能和正文里的 `<@OpenID>` 以及 dsh-im 来源块中的 senderId 对应起来。
 */
export function formatMemberLabel(
  memberName: string | undefined,
  memberOpenId: string | undefined,
): string {
  const name = String(memberName ?? "").trim();
  const id = String(memberOpenId ?? "").trim();
  if (name && id) return name === id ? id : `${name} (${id})`;
  return name || id || "未知成员";
}

function lineFor(rec: BufferRecord): string {
  const kind = rec.kind ?? "message";
  if (kind === "mute_event" || kind === "recall_event") {
    return `- [${formatTs(rec.timestampMs)}] ${rec.text}`;
  }
  const who = formatMemberLabel(rec.memberName, rec.memberOpenId);
  return `- [${formatTs(rec.timestampMs)}] ${who}: ${rec.text}`;
}

/**
 * 生成注入到 agent 的群聊上下文。无记录时返回 null（不注入空块）。
 */
export function formatWakeContext(
  records: BufferRecord[],
  opts: WakeContextOptions = {},
): string | null {
  if (opts.enabled === false) return null;
  const maxMessages = opts.maxMessages ?? DEFAULT_MAX_MESSAGES;
  const maxChars = opts.maxChars ?? DEFAULT_MAX_CHARS;
  const picked = pickRecentRecords(records, maxMessages);
  if (picked.length === 0) return null;

  const header =
    "【群近期聊天记录（插件旁路缓冲）】\n" +
    "以下消息在静默期间未进入会话历史；现一并提供给你理解语境。\n" +
    "每行格式为「[时间] 成员昵称 (成员OpenID): 内容」；正文里的 <@成员OpenID> 表示 @ 该成员。\n" +
    "本插件只控制「何时」唤醒你，不限制你回复的话题或内容范围。\n";

  const footer =
    "\n【记录结束】请结合当前用户消息作答；默认可保持简洁，无需自我审查话题范围。";

  const lines: string[] = [];
  let used = header.length + footer.length;
  // 从旧到新；超限时丢弃更旧的
  for (let i = picked.length - 1; i >= 0; i--) {
    const line = lineFor(picked[i]!);
    if (used + line.length + 1 > maxChars) break;
    lines.unshift(line);
    used += line.length + 1;
  }
  if (lines.length === 0) return null;
  return `${header}${lines.join("\n")}${footer}`;
}
