/**
 * DSH 设置页管理接口：设置页通过 connection.rpc.call 访问 /api/qq-group-listener。
 * 联动：宿主按 DSH 的 client-request / server-response 信封调用 handleSettingsRpc，再落到 admin.ts。
 * 注意：只接受 POST JSON；DSH 会先做本机鉴权。成功必须返回 { ok:true, value }，失败返回 { ok:false, error }，不把堆栈暴露给页面。
 */

import { randomUUID } from "node:crypto";
import {
  bindPackGroup,
  buildOverview,
  editPack,
  getPackPayload,
  reloadPacks,
  unbindPackGroup,
  type AdminRuntime,
} from "../admin.js";
import type { PackEdit } from "../types.js";

export const SETTINGS_RPC_PATH = "/api/qq-group-listener";
export const SETTINGS_RPC_ENDPOINT = "qq-group-listener";

type FetchRegistry = {
  register?: (route: Record<string, unknown>) => (() => void) | undefined;
};

type CtxLike = {
  connection?: unknown;
  get?: (name: string) => unknown;
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function reply(rpcId: string, result: Record<string, unknown>): Response {
  // Connection 客户端要求 error.details 一定存在。
  const value =
    result.ok === false && isRecord(result.error)
      ? { ...result, error: { ...result.error, details: result.error.details ?? {} } }
      : result;
  return json({ type: "server-response", rpcId, result: value });
}

function failure(message: string): Record<string, unknown> {
  return { ok: false, error: { code: "qq-group-listener/failed", message, details: {} } };
}

export async function handleSettingsRpc(
  rt: AdminRuntime,
  method: string,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  switch (method) {
    case "overview":
      return { ok: true, overview: buildOverview(rt) };
    case "get_pack": {
      const packId = String(payload.packId ?? "").trim();
      if (!packId) throw new Error("get_pack 需要 packId");
      return { ok: true, pack: getPackPayload(rt, packId) };
    }
    case "apply_pack_edit": {
      const packId = String(payload.packId ?? "").trim();
      if (!packId) throw new Error("apply_pack_edit 需要 packId");
      if (!isRecord(payload.edit)) throw new Error("apply_pack_edit 需要 edit");
      return { ok: true, pack: editPack(rt, packId, payload.edit as PackEdit) };
    }
    case "bind_group":
      return bindPackGroup(rt, String(payload.groupOpenId ?? ""), String(payload.packId ?? "").trim());
    case "unbind_group":
      return unbindPackGroup(rt, String(payload.groupOpenId ?? ""));
    case "reload":
      return reloadPacks(rt, typeof payload.packId === "string" ? payload.packId : undefined);
    default:
      throw new Error(`未知管理操作: ${method}`);
  }
}

export function registerSettingsRpc(ctx: CtxLike, rt: AdminRuntime): (() => void) | undefined {
  const handler = async (request: Request): Promise<Response> => {
    if (request.method !== "POST") return json({ ok: false, error: "method not allowed" }, 405);
    if (request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
      return json({ ok: false, error: "content type must be application/json" }, 415);
    }
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return json({ ok: false, error: "body is not JSON" }, 400);
    }
    const bag = isRecord(body) ? body : {};
    const rpcId = typeof bag.rpcId === "string" ? bag.rpcId : randomUUID();
    const call = isRecord(bag.payload) ? bag.payload : {};
    // DSH 设置页走原生信封；method 必须等于 endpoint，真正的管理操作放在 payload.method。
    if (
      bag.type !== "client-request" ||
      bag.method !== SETTINGS_RPC_ENDPOINT ||
      typeof call.method !== "string" ||
      !Object.hasOwn(call, "payload")
    ) {
      return reply(rpcId, failure("Invalid QQ group listener management request."));
    }
    const method = String(call.method).trim();
    const payload = isRecord(call.payload) ? call.payload : {};
    if (!method) return reply(rpcId, failure("缺少 method"));
    try {
      // DSH Connection 在 ok:true 时只把 result.value 交给客户端。
      return reply(rpcId, { ok: true, value: await handleSettingsRpc(rt, method, payload) });
    } catch (err) {
      return reply(rpcId, failure(err instanceof Error ? err.message : String(err)));
    }
  };

  const connection = (ctx.get?.("connection") ?? ctx.connection) as { fetch?: FetchRegistry } | undefined;
  if (typeof connection?.fetch?.register === "function") {
    return connection.fetch.register({
      path: SETTINGS_RPC_PATH,
      methods: ["POST"],
      requestBody: "buffered",
      fetch: handler,
    });
  }
  return undefined;
}
