import { describe, expect, it } from "vitest";
import { handleSettingsRpc, registerSettingsRpc, SETTINGS_RPC_ENDPOINT, SETTINGS_RPC_PATH } from "../src/dsh/rpc.js";
import { PackRegistry } from "../src/policy/load.js";
import { BufferStore } from "../src/store/buffer.js";
import { BatchGate } from "../src/store/batch-gate.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function runtime() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "qgl-rpc-"));
  fs.mkdirSync(path.join(root, "packs", "silent-buffer"), { recursive: true });
  fs.mkdirSync(path.join(root, "config"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "packs", "silent-buffer", "pack.yaml"),
    "id: silent-buffer\nversion: '1'\nroute:\n  default:\n    wake: false\n    buffer: true\n",
  );
  fs.writeFileSync(path.join(root, "config", "groups.yaml"), "groups:\n  GROUP1: silent-buffer\n");
  const registry = new PackRegistry(root);
  const buffer = new BufferStore(path.join(root, "buffer"));
  return {
    rootDir: root,
    dataDir: root,
    dryRun: true,
    registry,
    buffer,
    gate: new BatchGate(buffer),
    sessionForGroup: () => "session-1",
  };
}

describe("DSH settings RPC", () => {
  it("returns the bound session in overview", async () => {
    const result = await handleSettingsRpc(runtime(), "overview", {});
    expect(result.ok).toBe(true);
    expect((result.overview as { batches: Array<{ sessionId: string }> }).batches[0]?.sessionId).toBe("session-1");
  });

  it("registers the DSH client-request envelope on /api/qq-group-listener", async () => {
    let registered: { path?: string; fetch?: (request: Request) => Promise<Response> } | undefined;
    registerSettingsRpc(
      {
        connection: {
          fetch: {
            register: (route: Record<string, unknown>) => {
              registered = route as typeof registered;
              return () => undefined;
            },
          },
        },
      },
      runtime(),
    );
    expect(registered?.path).toBe(SETTINGS_RPC_PATH);
    const response = await registered!.fetch!(
      new Request(`http://127.0.0.1${SETTINGS_RPC_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "client-request",
          rpcId: "rpc-1",
          method: SETTINGS_RPC_ENDPOINT,
          payload: { method: "overview", payload: {} },
        }),
      }),
    );
    const body = (await response.json()) as {
      type: string;
      rpcId: string;
      result: { ok: boolean; value?: { overview?: { batches: Array<{ sessionId: string }> } } };
    };
    expect(body.type).toBe("server-response");
    expect(body.rpcId).toBe("rpc-1");
    expect(body.result.ok).toBe(true);
    expect(body.result.value?.overview?.batches[0]?.sessionId).toBe("session-1");
  });
});
