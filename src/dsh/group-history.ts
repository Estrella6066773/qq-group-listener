/**
 * group-history.sqlite 只读访问层。
 * 联动：IM 机器人插件 dsh-im 把 QQ 群入站消息落到 group-history.sqlite；
 * DSH 适配层轮询新增行，再交给 Intake 做策略路由、禁言、撤回和缓冲。
 * 启动时读取近期记录补全唤醒上下文。
 * 注意：只读打开，不写入 dsh-im 的表；rowid 当成单调序号使用。
 * 注意：QQ 渠道目前不把 reply_to_message_id 和引用索引写入这张表，引用气泡不能从群历史还原。
 */

import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export type GroupHistoryLogger = {
  debug?: (msg: string) => void;
  info?: (msg: string) => void;
  warn?: (msg: string) => void;
  error?: (msg: string) => void;
};

export type GroupHistoryAttachment = {
  name: string;
  mimeType: string;
  status: string;
  absPath: string;
};

export type GroupHistoryRow = {
  rowid: number;
  historyId: string;
  platformMessageId: string;
  platformGroupId: string;
  platformScope: string;
  senderId: string;
  senderName: string;
  sentAt: number;
  receivedAt: number;
  type: string;
  text: string;
  replyToMessageId: string;
  attachments: GroupHistoryAttachment[];
};

type RawRow = {
  historyRowid: number;
  historyId: string;
  platformMessageId: string;
  platformGroupId: string;
  platformScope: string;
  senderId: string;
  senderName: string;
  sentAt: number;
  receivedAt: number;
  type: string;
  text: string;
  replyToMessageId: string | null;
};

type RawAttachment = {
  messageId: string;
  name: string;
  mimeType: string;
  status: string;
  relativePath: string | null;
};

const SELECT_COLUMNS = `
  m.rowid AS historyRowid,
  m.id AS historyId,
  m.platform_message_id AS platformMessageId,
  g.platform_group_id AS platformGroupId,
  g.platform_scope AS platformScope,
  m.sender_id AS senderId,
  m.sender_name AS senderName,
  m.sent_at AS sentAt,
  m.received_at AS receivedAt,
  m.type AS type,
  m.text AS text,
  m.reply_to_message_id AS replyToMessageId
`;

function toRow(raw: RawRow): GroupHistoryRow {
  return {
    rowid: Number(raw.historyRowid),
    historyId: String(raw.historyId ?? ""),
    platformMessageId: String(raw.platformMessageId ?? ""),
    platformGroupId: String(raw.platformGroupId ?? "").trim().toUpperCase(),
    platformScope: String(raw.platformScope ?? ""),
    senderId: String(raw.senderId ?? ""),
    senderName: String(raw.senderName ?? ""),
    sentAt: Number(raw.sentAt) || 0,
    receivedAt: Number(raw.receivedAt) || 0,
    type: String(raw.type ?? "text"),
    text: String(raw.text ?? ""),
    replyToMessageId: String(raw.replyToMessageId ?? ""),
    attachments: [],
  };
}

function attachmentKind(mimeType: string, name: string): string {
  if (/^image\//i.test(mimeType) || /\.(?:jpe?g|png|gif|webp|bmp)$/i.test(name)) return "图片";
  if (/^video\//i.test(mimeType) || /\.(?:mp4|mov|webm)$/i.test(name)) return "视频";
  if (/^audio\//i.test(mimeType) || /\.(?:mp3|silk|amr|wav)$/i.test(name)) return "语音";
  return "文件";
}

/**
 * 把 dsh-im 的群历史行收成 Intake 能吃的正文。
 * 文本消息保留原文；纯附件消息在库里正文为空，这里补上附件名和本地路径。
 */
export function formatHistoryText(row: GroupHistoryRow): string {
  const lines: string[] = [];
  const text = row.text.trim();
  if (text) lines.push(row.text);
  row.attachments.forEach((attachment, index) => {
    const kind = attachmentKind(attachment.mimeType, attachment.name);
    const local = attachment.status === "ready" && attachment.absPath ? ` 本地:${attachment.absPath}` : "";
    lines.push(`[附件${index + 1}] 类型:${kind} 文件名:${attachment.name}${local}`);
  });
  if (lines.length > 0) return lines.join("\n");
  return row.type !== "text" ? `[${row.type}]` : "";
}

export class GroupHistorySource {
  private db: DatabaseSync | null = null;
  private lastErrorLogAt = 0;

  constructor(
    private readonly dbPath: string,
    private readonly logger: GroupHistoryLogger = {},
  ) {}

  get path(): string {
    return this.dbPath;
  }

  /** 数据库文件存在并可读时返回连接，否则返回 null。 */
  private ensureDb(): DatabaseSync | null {
    if (!fs.existsSync(this.dbPath)) return null;
    if (this.db) return this.db;
    try {
      // WAL 数据库由 dsh-im 以读写方式持有；只读连接在异常退出后可能打不开 -shm，
      // 所以先用正常连接打开，再立刻用 query_only 禁止任何写入。
      this.db = new DatabaseSync(this.dbPath);
      this.db.exec("PRAGMA busy_timeout = 3000; PRAGMA query_only = ON;");
      return this.db;
    } catch (err) {
      if (Date.now() - this.lastErrorLogAt > 60_000) {
        this.lastErrorLogAt = Date.now();
        this.logger.warn?.(
          `qq-group-listener: 打不开群历史数据库 ${this.dbPath}: ${err instanceof Error ? err.message : err}`,
        );
      }
      return null;
    }
  }

  available(): boolean {
    return this.ensureDb() !== null;
  }

  /** 当前最大 rowid；表为空时为 0。数据库不可用时返回 null。 */
  latestRowId(): number | null {
    const db = this.ensureDb();
    if (!db) return null;
    try {
      const row = db.prepare("SELECT COALESCE(MAX(rowid), 0) AS maxRowId FROM messages").get() as
        | { maxRowId?: number }
        | undefined;
      return Number(row?.maxRowId) || 0;
    } catch (err) {
      this.logError("latestRowId", err);
      return null;
    }
  }

  /** 返回指定群最近的记录，按从旧到新排列。 */
  recent(groupOpenId: string, limit: number): GroupHistoryRow[] {
    const db = this.ensureDb();
    if (!db || limit <= 0) return [];
    try {
      const rows = db
        .prepare(
          `SELECT ${SELECT_COLUMNS}
           FROM messages m
           JOIN groups g ON g.id = m.group_id
           WHERE g.channel = 'qq' AND UPPER(g.platform_group_id) = ?
           ORDER BY m.rowid DESC
           LIMIT ?`,
        )
        .all(groupOpenId.trim().toUpperCase(), Math.floor(limit)) as RawRow[];
      return this.withAttachments(db, rows.reverse().map(toRow));
    } catch (err) {
      this.logError("recent", err);
      return [];
    }
  }

  /** 返回 rowid 大于 afterRowId 的新 QQ 群消息，按从旧到新排列。 */
  fetchSince(afterRowId: number, limit = 200): GroupHistoryRow[] {
    const db = this.ensureDb();
    if (!db) return [];
    try {
      const rows = db
        .prepare(
          `SELECT ${SELECT_COLUMNS}
           FROM messages m
           JOIN groups g ON g.id = m.group_id
           WHERE g.channel = 'qq' AND m.rowid > ?
           ORDER BY m.rowid ASC
           LIMIT ?`,
        )
        .all(Math.floor(afterRowId), Math.max(1, Math.floor(limit))) as RawRow[];
      return this.withAttachments(db, rows.map(toRow));
    } catch (err) {
      this.logError("fetchSince", err);
      return [];
    }
  }

  /**
   * 给已取出的消息补上 dsh-im 附件表里的文件名和本地路径。
   * 联动：attachments.relative_path 相对 dsh-im 数据根目录，也就是 sqlite 所在目录。
   * 注意：附件表读失败时仍返回正文行，避免整批群消息丢掉。
   */
  private withAttachments(db: DatabaseSync, rows: GroupHistoryRow[]): GroupHistoryRow[] {
    const ids = rows.map((row) => row.historyId).filter(Boolean);
    if (ids.length === 0) return rows;
    try {
      const placeholders = ids.map(() => "?").join(",");
      const raw = db
        .prepare(
          `SELECT message_id AS messageId, name, mime_type AS mimeType, status, relative_path AS relativePath
           FROM attachments WHERE message_id IN (${placeholders})
           ORDER BY source_attachment_key ASC`,
        )
        .all(...ids) as RawAttachment[];
      const root = path.dirname(this.dbPath);
      const byMessage = new Map<string, GroupHistoryAttachment[]>();
      for (const item of raw) {
        const list = byMessage.get(item.messageId) ?? [];
        const relative = String(item.relativePath ?? "").trim();
        list.push({
          name: String(item.name ?? ""),
          mimeType: String(item.mimeType ?? ""),
          status: String(item.status ?? ""),
          absPath: relative ? path.join(root, relative) : "",
        });
        byMessage.set(item.messageId, list);
      }
      for (const row of rows) {
        row.attachments = byMessage.get(row.historyId) ?? [];
      }
    } catch (err) {
      this.logError("withAttachments", err);
    }
    return rows;
  }

  close(): void {
    try {
      this.db?.close();
    } catch {
      /* ignore */
    }
    this.db = null;
  }

  private logError(where: string, err: unknown): void {
    if (Date.now() - this.lastErrorLogAt < 60_000) return;
    this.lastErrorLogAt = Date.now();
    this.logger.warn?.(
      `qq-group-listener: 读取群历史失败（${where}）: ${err instanceof Error ? err.message : err}`,
    );
  }
}
