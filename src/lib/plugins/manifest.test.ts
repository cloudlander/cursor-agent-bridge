import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

import { listConfigFields } from "./deploy.js";
import { analyzePlugin, collectVariables } from "./manifest.js";

describe("analyzePlugin", () => {
  it("discovers skills and env placeholders", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "plg-"));
    const skillDir = path.join(root, "skills", "demo-skill");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: demo-skill\ndescription: test\n---\n",
    );
    fs.mkdirSync(path.join(root, ".cursor-plugin"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".cursor-plugin", "plugin.json"),
      JSON.stringify({ name: "demo" }),
    );
    fs.writeFileSync(
      path.join(root, ".cursor-plugin", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          srv: { url: "https://example.com", headers: { Authorization: "Bearer ${env:MY_TOKEN}" } },
        },
      }),
    );
    const c = analyzePlugin(root);
    expect(c.skills).toHaveLength(1);
    expect(c.skills[0].name).toBe("demo-skill");
    expect(c.mcpServers.srv).toBeTruthy();
    expect(collectVariables(c.mcpServers).has("MY_TOKEN")).toBe(true);
  });

  it("reads userConfig fields and lists them with undeclared variables", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "plg-"));
    fs.mkdirSync(path.join(root, ".cursor-plugin"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".cursor-plugin", "plugin.json"),
      JSON.stringify({
        name: "demo",
        mcpServers: { srv: { url: "https://example.com/${env:OTHER_VAR}" } },
        userConfig: {
          SPLUNK_TOKEN: { title: "Token", required: true },
          SPLUNK_APP: { default: "app", sensitive: false },
          "bad name": { required: true },
        },
      }),
    );
    const c = analyzePlugin(root);
    expect(c.configFields.map((f) => f.name)).toEqual(["SPLUNK_TOKEN", "SPLUNK_APP"]);
    expect(listConfigFields(c)).toEqual([
      expect.objectContaining({ name: "SPLUNK_TOKEN", required: true, sensitive: true }),
      expect.objectContaining({ name: "SPLUNK_APP", default: "app", sensitive: false }),
      expect.objectContaining({ name: "OTHER_VAR", required: false, sensitive: false }),
    ]);
  });
});
