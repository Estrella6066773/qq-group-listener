/**
 * ReplyAction：POST /v2/groups/{group_openid}/messages 主动发言。
 * 有 quoteId 时附带 message_reference，引用缓冲里的某一句。
 * 引用被拒时再发一条不带引用的主动消息，避免这次开口整个丢掉。
 * 注意：dsh-im 的 QQ 群历史目前给不出 REFIDX quoteId；五分钟内仍可用 messageId 被动回复。
 */

import type { MuteAction } from "./mute.js";
import { buildGroupMessageBody, canPassiveReply } from "../proactive-reply.js";

export type ReplyLogger = {
  info?: (msg: string) => void;
  warn?: (msg: string) => void;
  error?: (msg: string) => void;
};

export type GroupReply = {
  sendGroupMessage(input: {
    groupOpenId: string;
    content: string;
    quoteId?: string;
    replyToMessageId?: string;
    replyToTimestampMs?: number;
  }): Promise<{ sent: boolean; quoted: boolean; reason?: string }>;
};

export class ReplyAction implements GroupReply {
  private seq = Math.floor(Math.random() * 100_000) + 1;

  constructor(
    private auth: Pick<MuteAction, "getAccessToken">,
    private logger: ReplyLogger = {},
    private dryRun = false,
  ) {}

  private nextSeq(): number {
    this.seq = (this.seq % 2_000_000_000) + 1;
    return this.seq;
  }

  async sendGroupMessage(input: {
    groupOpenId: string;
    content: string;
    quoteId?: string;
    replyToMessageId?: string;
    replyToTimestampMs?: number;
  }): Promise<{ sent: boolean; quoted: boolean; reason?: string }> {
    const content = input.content.trim();
    if (!input.groupOpenId || !content) {
      return { sent: false, quoted: false, reason: "missing groupOpenId or content" };
    }
    const passive = canPassiveReply(input.replyToTimestampMs, Date.now())
      ? input.replyToMessageId
      : undefined;
    const quoteId = input.quoteId;
    if (this.dryRun) {
      this.logger.warn?.(
        `qq-group-listener: DRY RUN proactive group=${input.groupOpenId} replyTo=${passive ?? ""} quote=${quoteId ?? ""} ${content.slice(0, 80)}`,
      );
      return { sent: true, quoted: Boolean(quoteId || passive), reason: "dryRun" };
    }

    const attempts: Array<{ replyToMessageId?: string; quoteId?: string }> = [
      { replyToMessageId: passive, quoteId },
    ];
    if (passive && quoteId) attempts.push({ quoteId });
    if (passive || quoteId) attempts.push({});

    let lastReason = "";
    for (const attempt of attempts) {
      const result = await this.post(input.groupOpenId, content, attempt);
      if (result.ok) {
        const quoted = Boolean(attempt.quoteId || attempt.replyToMessageId);
        this.logger.info?.(
          `qq-group-listener: proactive sent group=${input.groupOpenId} replyTo=${attempt.replyToMessageId ?? ""} quote=${attempt.quoteId ?? ""}`,
        );
        return {
          sent: true,
          quoted,
          ...(attempt.replyToMessageId || attempt.quoteId ? {} : { reason: "plain_fallback" }),
        };
      }
      lastReason = result.reason ?? "";
      this.logger.warn?.(
        `qq-group-listener: proactive attempt failed group=${input.groupOpenId} ${lastReason}`,
      );
    }
    this.logger.error?.(`qq-group-listener: proactive failed group=${input.groupOpenId} ${lastReason}`);
    return { sent: false, quoted: false, reason: lastReason };
  }

  private async post(
    groupOpenId: string,
    content: string,
    target: { replyToMessageId?: string; quoteId?: string },
  ): Promise<{ ok: boolean; reason?: string }> {
    try {
      const token = await this.auth.getAccessToken();
      const res = await fetch(
        `https://api.sgroup.qq.com/v2/groups/${encodeURIComponent(groupOpenId)}/messages`,
        {
          method: "POST",
          headers: {
            Authorization: `QQBot ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(
            buildGroupMessageBody({
              content,
              quoteId: target.quoteId,
              replyToMessageId: target.replyToMessageId,
              msgSeq: this.nextSeq(),
            }),
          ),
        },
      );
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        return { ok: false, reason: `HTTP ${res.status} ${text.slice(0, 200)}` };
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }
}
