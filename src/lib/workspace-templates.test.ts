import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { BridgeConfig } from "./config.js";
import {
  createWorkspaceTemplate,
  deleteWorkspaceTemplate,
  getWorkspaceTemplate,
  listWorkspaceTemplates,
  updateWorkspaceTemplate,
} from "./workspace-templates.js";
import { createWorkspace, readWorkspaceAgentsMd } from "./workspaces.js";

const tmpDirs: string[] = [];

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function testConfig(): BridgeConfig {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-templates-"));
  tmpDirs.push(dir);
  return { workspace: dir, sessionsLogPath: path.join(dir, "sessions.log") } as BridgeConfig;
}

describe("workspace templates", () => {
  it("creates, lists, updates and deletes templates", async () => {
    const config = testConfig();
    expect(await listWorkspaceTemplates(config)).toEqual([]);

    const created = await createWorkspaceTemplate(config, { name: " Python ", content: "# py" });
    expect(created.name).toBe("Python");
    const [summary] = await listWorkspaceTemplates(config);
    expect(summary).toMatchObject({ id: created.id, name: "Python", bytes: 4 });
    expect(summary).not.toHaveProperty("content");

    await updateWorkspaceTemplate(config, created.id, { content: "# python rules" });
    expect((await getWorkspaceTemplate(config, created.id)).content).toBe("# python rules");

    await deleteWorkspaceTemplate(config, created.id);
    await expect(getWorkspaceTemplate(config, created.id)).rejects.toThrow("Template not found");
  });

  it("rejects invalid and duplicate names", async () => {
    const config = testConfig();
    await expect(createWorkspaceTemplate(config, { name: "  ", content: "" })).rejects.toThrow("1–64");
    await createWorkspaceTemplate(config, { name: "Docs", content: "" });
    await expect(createWorkspaceTemplate(config, { name: "docs", content: "" })).rejects.toThrow("already exists");
  });

  it("seeds AGENTS.md of a new workspace from the template", async () => {
    const config = testConfig();
    const tpl = await createWorkspaceTemplate(config, { name: "Base", content: "# Base rules\n" });
    const ws = await createWorkspace(config, "Project", tpl.id);
    const agents = await readWorkspaceAgentsMd(config, ws.id);
    expect(agents).toMatchObject({ exists: true, content: "# Base rules\n" });
  });

  it("creates an empty workspace without a template and rejects unknown templates", async () => {
    const config = testConfig();
    const ws = await createWorkspace(config, "Plain");
    expect((await readWorkspaceAgentsMd(config, ws.id)).exists).toBe(false);
    await expect(createWorkspace(config, "Bad", "tpl_0000000000000000")).rejects.toThrow("Template not found");
  });
});
