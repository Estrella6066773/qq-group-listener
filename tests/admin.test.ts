import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { bindPackGroup, buildOverview } from "../src/admin.js";
import { PackRegistry } from "../src/policy/load.js";
import { BufferStore } from "../src/store/buffer.js";
import { BatchGate } from "../src/store/batch-gate.js";

describe("admin overview", () => {
  it("includes the bound DSH session for each group", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "qgl-admin-"));
    fs.mkdirSync(path.join(root, "packs", "silent-buffer"), { recursive: true });
    fs.mkdirSync(path.join(root, "config"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "packs", "silent-buffer", "pack.yaml"),
      "id: silent-buffer\nversion: '1'\nroute:\n  default:\n    wake: false\n    buffer: true\n",
    );
    fs.writeFileSync(path.join(root, "config", "groups.yaml"), "groups:\n  GROUP1: silent-buffer\n");
    const registry = new PackRegistry(root);
    const buffer = new BufferStore(path.join(root, "buffer"));
    const overview = buildOverview({
      rootDir: root,
      dataDir: root,
      dryRun: true,
      registry,
      buffer,
      gate: new BatchGate(buffer),
      sessionForGroup: () => "session-66b729a6",
    });
    expect(overview.batches[0]?.sessionId).toBe("session-66b729a6");
    bindPackGroup(
      {
        rootDir: root,
        dataDir: root,
        dryRun: true,
        registry,
        buffer,
        gate: new BatchGate(buffer),
      },
      "group2",
      "silent-buffer",
    );
    expect(registry.packIdForGroup("GROUP2")).toBe("silent-buffer");
  });
});
