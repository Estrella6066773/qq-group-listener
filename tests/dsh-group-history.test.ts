import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { GroupHistorySource, formatHistoryText } from "../src/dsh/group-history.js";

function seedDb(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE groups (
      id TEXT PRIMARY KEY, channel TEXT NOT NULL, platform_scope TEXT NOT NULL DEFAULT '',
      platform_group_id TEXT NOT NULL, name TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY, group_id TEXT NOT NULL, platform_message_id TEXT NOT NULL,
      sender_id TEXT NOT NULL, sender_name TEXT NOT NULL DEFAULT '', sent_at INTEGER NOT NULL,
      received_at INTEGER NOT NULL, type TEXT NOT NULL, text TEXT NOT NULL,
      thread_id TEXT, reply_to_message_id TEXT
    );
    CREATE TABLE attachments (
      id TEXT PRIMARY KEY, message_id TEXT NOT NULL, source_attachment_key TEXT NOT NULL,
      name TEXT NOT NULL, mime_type TEXT NOT NULL, size_bytes INTEGER, relative_path TEXT,
      status TEXT NOT NULL, last_error TEXT NOT NULL DEFAULT ''
    );
  `);
  db.prepare(
    `INSERT INTO groups(id, channel, platform_scope, platform_group_id, name)
     VALUES ('g1', 'qq', 'app:1', 'C3E939C7B5642D6C67C990CFB945967E', 'test')`,
  ).run();
  db.prepare(
    `INSERT INTO messages(id, group_id, platform_message_id, sender_id, sender_name, sent_at, received_at, type, text, reply_to_message_id)
     VALUES ('m1', 'g1', 'mid-1', 'member-1', '甲', 1000, 1000, 'file', '', NULL)`,
  ).run();
  db.prepare(
    `INSERT INTO attachments(id, message_id, source_attachment_key, name, mime_type, relative_path, status)
     VALUES ('a1', 'm1', 'image:0', 'shot.jpg', 'image/jpeg', ?, 'ready')`,
  ).run(path.join("group-files", "g1", "m1", "fileid"));
  db.close();
}

describe("dsh-im group history mapping", () => {
  it("joins ready attachments and formats an inbound body with the local path", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qq-history-"));
    const dbPath = path.join(dir, "group-history.sqlite");
    seedDb(dbPath);
    const source = new GroupHistorySource(dbPath);
    const rows = source.recent("C3E939C7B5642D6C67C990CFB945967E", 10);
    source.close();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.attachments[0]?.name).toBe("shot.jpg");
    expect(rows[0]?.replyToMessageId).toBe("");
    const text = formatHistoryText(rows[0]!);
    expect(text).toContain("类型:图片");
    expect(text).toContain("文件名:shot.jpg");
    expect(text).toContain(path.join(dir, "group-files", "g1", "m1", "fileid"));
  });
});
