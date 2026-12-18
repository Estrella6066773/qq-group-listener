/**
 * 概率路由状态：每个群一份 JSON，跨重启保留上次命中和掷骰子进度。
 * 联动：Intake 在求值前读取、求值后写回。
 */

import fs from "node:fs";
import path from "node:path";
import { emptyChanceState } from "../policy/chance.js";
import { atomicWriteJson } from "./buffer.js";
import type { ChanceState } from "../types.js";

export class ChanceStore {
  constructor(private dir: string) {}

  private file(groupOpenId: string): string {
    return path.join(this.dir, `${groupOpenId.toUpperCase()}.chance.json`);
  }

  load(groupOpenId: string): ChanceState {
    const file = this.file(groupOpenId);
    try {
      if (!fs.existsSync(file)) return emptyChanceState();
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<ChanceState>;
      return {
        startedAtMs: Number(parsed.startedAtMs) || 0,
        lastTriggerAtMs: Number(parsed.lastTriggerAtMs) || 0,
        lastRollAtMs: Number(parsed.lastRollAtMs) || 0,
        messagesSinceRoll: Number(parsed.messagesSinceRoll) || 0,
        messagesSinceTrigger: Number(parsed.messagesSinceTrigger) || 0,
      };
    } catch {
      return emptyChanceState();
    }
  }

  save(groupOpenId: string, state: ChanceState): void {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      atomicWriteJson(this.file(groupOpenId), state);
    } catch {
      /* 概率状态写失败不能挡住入站 */
    }
  }
}
