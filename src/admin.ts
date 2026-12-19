/**
 * 管理面：给 DSH 设置页和 qq_group_policy 共用的总览与编辑入口。
 * 联动：读 PackRegistry / BufferStore / BatchGate；写操作走 PackEditor。
 * 注意：出站 JSON 去掉 undefined，避免设置页解析失败。
 */

import fs from "node:fs";
import path from "node:path";
import { applyPackEdit, getPackView, toFeatureJson, unbindGroup } from "./policy/pack-editor.js";
import type { PackRegistry } from "./policy/load.js";
import { BatchGate } from "./store/batch-gate.js";
import type { BufferStore } from "./store/buffer.js";
import type { PackEdit } from "./types.js";

export type AdminRuntime = {
  rootDir: string;
  dataDir: string;
  dryRun: boolean;
  registry: PackRegistry;
  buffer: BufferStore;
  gate: BatchGate;
  /** 群 OpenID → 已绑定的 DSH 会话 id；没有会话时设置页显示未接入。 */
  sessionForGroup?: (groupOpenId: string) => string;
};

export function listPackIds(rootDir: string): string[] {
  const packsDir = path.join(rootDir, "packs");
  if (!fs.existsSync(packsDir)) return [];
  return fs
    .readdirSync(packsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .filter((id) => fs.existsSync(path.join(packsDir, id, "pack.yaml")))
    .sort();
}

export function buildOverview(rt: AdminRuntime) {
  const bindings = rt.registry.listBindings().groups;
  const packs = listPackIds(rt.rootDir).map((id) => {
    const pack = rt.registry.getPackById(id);
    return {
      id,
      version: pack?.version ?? "?",
      description: pack?.description ?? "",
      keywordCount: pack?.keywords.length ?? 0,
      hasBatch: Boolean(pack?.batchDecision),
    };
  });

  const batches = Object.keys(bindings).map((groupOpenId) => {
    const pack = rt.registry.getForGroup(groupOpenId);
    const sessionId = rt.sessionForGroup?.(groupOpenId) ?? "";
    if (!pack) {
      return {
        groupOpenId,
        packId: bindings[groupOpenId] ?? "",
        sessionId,
        ready: false,
        reasons: ["no_pack"],
        pendingCount: 0,
        lastMessageAtMs: 0,
        lastDecisionAtMs: 0,
        updatedAtMs: Date.now(),
        combine: "any",
      };
    }
    const status = rt.gate.refresh(groupOpenId, pack);
    return {
      groupOpenId: status.groupOpenId,
      packId: status.packId,
      sessionId,
      ready: status.ready,
      reasons: status.reasons,
      pendingCount: status.pendingCount,
      lastMessageAtMs: status.lastMessageAtMs,
      lastDecisionAtMs: status.lastDecisionAtMs,
      updatedAtMs: status.updatedAtMs,
      combine: status.combine,
    };
  });

  return toFeatureJson({
    rootDir: rt.rootDir,
    dataDir: rt.dataDir,
    dryRun: rt.dryRun,
    bindings,
    packs,
    batches,
  });
}

export function getPackPayload(rt: AdminRuntime, packId: string) {
  return getPackView(rt.registry, packId);
}

export function editPack(rt: AdminRuntime, packId: string, edit: PackEdit) {
  return applyPackEdit(rt.registry, packId, edit);
}

export function bindPackGroup(rt: AdminRuntime, groupOpenId: string, packId: string) {
  const gid = groupOpenId.trim().toUpperCase();
  if (!gid) throw new Error("bind_group 需要 groupOpenId");
  if (!rt.registry.getPackById(packId)) throw new Error(`策略包不存在: ${packId}`);
  rt.registry.bindGroup(gid, packId);
  return { ok: true, groupOpenId: gid, packId };
}

export function unbindPackGroup(rt: AdminRuntime, groupOpenId: string) {
  return unbindGroup(rt.registry, groupOpenId);
}

export function reloadPacks(rt: AdminRuntime, packId?: string) {
  if (packId) rt.registry.invalidatePack(packId);
  else rt.registry.invalidateAll();
  return { ok: true, reloaded: packId ?? "all" };
}
