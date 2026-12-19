#!/usr/bin/env node
/**
 * 把本仓库作为 DSH 插件包装进本地 profile。
 * 用法：node scripts/install-dsh.mjs [--profile desktop] [--dry-run]
 * 说明：用目录联接挂到 profile/node_modules，并写入 profile 的 bundles；同时清掉旧的 file:// insert。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const sourceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dshHome = path.resolve(process.env.DSH_HOME || path.join(os.homedir(), ".dsh"));

function argValue(flag, fallback) {
  const index = process.argv.indexOf(flag);
  if (index === -1) return fallback;
  const value = process.argv[index + 1];
  return value && !value.startsWith("--") ? value : fallback;
}

const profileName = argValue("--profile", process.env.DSH_PROFILE || "desktop");
const dryRun = process.argv.includes("--dry-run");
const profileDir = path.join(dshHome, "profiles", profileName);
const hostEntry = path.join(sourceRoot, "dist", "dsh", "index.js");
const clientEntry = path.join(sourceRoot, "dist", "dsh", "client.js");
const patchPath = path.join(profileDir, "cordis.patch.yml");
const profilePkgPath = path.join(profileDir, "package.json");
const linkPath = path.join(profileDir, "node_modules", "qq-group-listener");

export function stripLegacyInsert(text) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const keep = [];
  for (let i = 0; i < lines.length; ) {
    const trimmed = lines[i].trim();
    const startsInsert = /^-\s*insert:\s*$/.test(trimmed);
    const mentionsPlugin = /qq-group-listener/.test(lines[i]);
    if (!startsInsert && !mentionsPlugin) {
      keep.push(lines[i]);
      i += 1;
      continue;
    }
    let from = i;
    if (startsInsert) {
      let end = i + 1;
      const block = [lines[i]];
      while (end < lines.length) {
        const next = lines[end];
        const nextTrim = next.trim();
        if (nextTrim === "") {
          const following = lines.slice(end + 1).find((item) => item.trim() !== "");
          if (!following || !/^\s/.test(following)) break;
        } else if (!/^\s/.test(next) && !nextTrim.startsWith("#")) {
          break;
        }
        block.push(next);
        end += 1;
      }
      if (block.some((line) => /qq-group-listener/.test(line))) {
        i = end;
        continue;
      }
      keep.push(lines[i]);
      i += 1;
      continue;
    }
    // 旧安装脚本可能留下没有 insert 外壳的 file:// 行。
    if (from > 0 && /^-\s*insert:\s*$/.test(keep[keep.length - 1]?.trim() ?? "")) keep.pop();
    i += 1;
    while (i < lines.length) {
      const next = lines[i];
      const nextTrim = next.trim();
      if (nextTrim === "") break;
      if (!/^\s/.test(next) && !nextTrim.startsWith("#")) break;
      i += 1;
    }
  }
  const next = keep.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd();
  return next ? `${next}\n` : "";
}

function ensureBundle(profilePkg) {
  const next = { ...profilePkg };
  next.dependencies = { ...(profilePkg.dependencies ?? {}), "qq-group-listener": `file:${sourceRoot.replace(/\\/g, "/")}` };
  const bundles = [...(profilePkg.dsh?.profile?.bundles ?? [])];
  if (!bundles.includes("qq-group-listener")) bundles.push("qq-group-listener");
  next.dsh = {
    ...(profilePkg.dsh ?? {}),
    profile: {
      ...(profilePkg.dsh?.profile ?? {}),
      bundles,
    },
  };
  return next;
}

function linkPackage() {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  if (fs.existsSync(linkPath)) {
    const stat = fs.lstatSync(linkPath);
    if (stat.isSymbolicLink() || stat.isDirectory()) fs.rmSync(linkPath, { recursive: true, force: true });
  }
  fs.symlinkSync(sourceRoot, linkPath, "junction");
}

function install() {
  if (!fs.existsSync(profileDir)) {
    console.error(`找不到 DSH profile 目录：${profileDir}`);
    process.exit(1);
  }
  if (!fs.existsSync(hostEntry) || !fs.existsSync(clientEntry)) {
    console.error("找不到 DSH 插件产物。请先运行 npm run build:dsh");
    process.exit(1);
  }
  if (dryRun) {
    console.log(`[dry-run] 将联接 ${linkPath} -> ${sourceRoot}`);
    console.log(`[dry-run] 将把 qq-group-listener 写入 ${profilePkgPath} 的 bundles`);
    return;
  }

  linkPackage();

  const profilePkg = JSON.parse(fs.readFileSync(profilePkgPath, "utf8"));
  fs.writeFileSync(profilePkgPath, `${JSON.stringify(ensureBundle(profilePkg), null, 2)}\n`, "utf8");

  if (fs.existsSync(patchPath)) {
    const original = fs.readFileSync(patchPath, "utf8");
    const stripped = stripLegacyInsert(original);
    if (stripped !== original) fs.writeFileSync(patchPath, stripped, "utf8");
  }

  console.log(`已把 qq-group-listener 安装为 DSH 插件包：${linkPath}`);
  console.log("下一步：重启 DSH。设置页在「设置 → QQ冲浪指南」。");
}

const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) install();
