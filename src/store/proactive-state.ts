/**
 * 主动对话门状态：每个群一份 JSON，跨重启保留各管道的次数游标。
 * 联动：Intake 在求值前读取、求值后写回。
 */

import fs from "node:fs";
import path from "node:path";
import { emptyCursor, emptyProactiveState } from "../policy/gates.js";
import { atomicWriteJson } from "./buffer.js";
import type { PipelineCursor, ProactiveState } from "../types.js";

export class ProactiveStore {
  constructor(private dir: string) {}

  private file(groupOpenId: string): string {
    return path.join(this.dir, `${groupOpenId.toUpperCase()}.proactive.json`);
  }

  load(groupOpenId: string): ProactiveState {
    const file = this.file(groupOpenId);
    try {
      if (!fs.existsSync(file)) return emptyProactiveState();
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<ProactiveState>;
      const pipelines: Record<string, PipelineCursor> = {};
      for (const [id, cursor] of Object.entries(parsed.pipelines ?? {})) {
        const raw = cursor ?? {};
        pipelines[id] = {
          seen: Math.max(0, Math.floor(Number(raw.seen) || 0)),
          step: Math.max(0, Math.floor(Number(raw.step) || 0)),
          awaitingAi: raw.awaitingAi === true,
          awaitingSinceMs: Math.max(0, Math.floor(Number(raw.awaitingSinceMs) || 0)),
          windowStartedMs: Math.max(0, Math.floor(Number(raw.windowStartedMs) || 0)),
        };
      }
      return {
        lastMessageId: typeof parsed.lastMessageId === "string" ? parsed.lastMessageId : "",
        pipelines,
      };
    } catch {
      return emptyProactiveState();
    }
  }

  save(groupOpenId: string, state: ProactiveState): void {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      atomicWriteJson(this.file(groupOpenId), state);
    } catch {
      /* 门状态写失败不能挡住入站 */
    }
  }

  resetPipeline(groupOpenId: string, pipelineId: string, nowMs = Date.now()): void {
    const state = this.load(groupOpenId);
    state.pipelines[pipelineId] = { ...emptyCursor(), windowStartedMs: nowMs };
    this.save(groupOpenId, state);
  }
}
