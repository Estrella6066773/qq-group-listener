/**
 * 决策回合：单独叫醒模型，只问要不要回复或执行。
 * 不把群消息直接放进即时会话。调用方不要在入站钩子里等待模型跑完。
 */

import fs from "node:fs";
import path from "node:path";
import type { PolicyPack } from "./types.js";

export type DecisionRequest = {
  groupOpenId: string;
  packId: string;
  reason: string;
  prompt: string;
};

export type DecisionRunner = (request: DecisionRequest) => Promise<void>;

/** 主动对话门要读回模型原文，再决定发不发、引用哪一句。 */
export type ModelAsk = (request: DecisionRequest) => Promise<string>;

const FALLBACK_PROMPT = `你被单独叫起来做一次决策，不是直接接话。
先看近期群聊，决定要不要回复，或者要不要执行一个已经允许的动作。
不需要就保持沉默。不要因为被叫醒而硬找话说。
若决定回复：只输出插件要求的 JSON，把要发到群里的那句话写进 content，由插件代发，一次只发一条。
若决定执行：直接做，不要再开一轮询问。
若都不做：pass 为 false，不填写 content，不要发送群消息。`;

export function readDecisionPrompt(pack: PolicyPack): string {
  const name = pack.batchDecision?.promptFile;
  if (!name) return FALLBACK_PROMPT;
  const file = path.join(pack.packDir, name);
  try {
    if (fs.existsSync(file)) return fs.readFileSync(file, "utf8");
  } catch {
    /* 用内置提示词 */
  }
  return FALLBACK_PROMPT;
}

export function buildDecisionPrompt(input: {
  groupOpenId: string;
  reason: string;
  excerpt: string;
  policyPrompt: string;
}): string {
  return [
    "你被单独叫起来做一次决策，不是在即时会话里直接接话。",
    "先判断要不要回复，或要不要执行动作。不需要就保持沉默，不要为了被叫醒而发言。",
    `群 OpenID：${input.groupOpenId}`,
    `触发原因：${input.reason}`,
    "",
    "近期缓冲（每行发言成员显示为「昵称 (成员OpenID)」，正文里的 <@OpenID> 表示 @ 该成员）：",
    input.excerpt || "（缓冲为空）",
    "",
    "策略包要求：",
    input.policyPrompt.trim(),
  ].join("\n");
}
