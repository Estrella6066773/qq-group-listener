import { describe, expect, it } from "vitest";
import { stripLegacyInsert } from "../scripts/install-dsh.mjs";

describe("install-dsh stripLegacyInsert", () => {
  it("removes a leftover file:// insert without touching other profile patches", () => {
    const original = `# patch
- id: ui-settings
  name: "@deepseek-ai/dsh-client-ui-settings"

- insert:
    - id: qq-group-listener
      name: "file:///D:/OneDrive/MyProjects/qq-group-listener/dist/dsh/index.js"
      config:
        dryRun: false

- id: mcp-api-manager
  name: '@deepseek-ai/dsh-mcp-client'
`;
    const stripped = stripLegacyInsert(original);
    expect(stripped).toContain("ui-settings");
    expect(stripped).toContain("mcp-api-manager");
    expect(stripped).not.toContain("qq-group-listener");
    expect(stripped).not.toContain("file://");
  });
});
