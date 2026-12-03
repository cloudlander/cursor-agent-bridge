import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { buildClaudeMemory, materializeClaudeContext } from "./claude-run-context.js";
import { testBridgeConfig } from "./test-bridge-config.js";

const dirs: string[] = [];
function tmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

let savedHome: string | undefined;
let home: string;
beforeEach(() => {
  savedHome = process.env.HOME;
  home = tmp("ctx-home-");
  process.env.HOME = home;
});
afterEach(() => {
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function workspace(): string {
  const ws = tmp("ctx-ws-");
  fs.writeFileSync(path.join(ws, "AGENTS.md"), "Use tabs.\n");
  fs.mkdirSync(path.join(ws, ".cursor", "rules"), { recursive: true });
  fs.writeFileSync(
    path.join(ws, ".cursor", "rules", "always.mdc"),
    "---\ndescription: x\nalwaysApply: true\n---\nAlways say hi.\n",
  );
  fs.writeFileSync(
    path.join(ws, ".cursor", "rules", "scoped.mdc"),
    "---\nalwaysApply: false\nglobs: '*.ts'\n---\nOnly for ts.\n",
  );
  return ws;
}

describe("buildClaudeMemory", () => {
  it("includes AGENTS.md and alwaysApply rules only", () => {
    const text = buildClaudeMemory(workspace())!;
    expect(text).toContain("Use tabs.");
    expect(text).toContain("Always say hi.");
    expect(text).not.toContain("Only for ts.");
    expect(text).not.toContain("alwaysApply");
  });

  it("is empty for a bare workspace", () => {
    expect(buildClaudeMemory(tmp("ctx-bare-"))).toBeUndefined();
  });
});

describe("materializeClaudeContext", () => {
  it("writes CLAUDE.md, links shared skills, and returns enabled MCP servers", () => {
    const skill = path.join(home, ".cursor", "skills", "my-skill");
    fs.mkdirSync(skill, { recursive: true });
    fs.writeFileSync(path.join(skill, "SKILL.md"), "---\nname: my-skill\n---\nbody");
    const builtin = path.join(home, ".cursor", "skills-cursor", "cursor-only");
    fs.mkdirSync(builtin, { recursive: true });
    fs.writeFileSync(path.join(builtin, "SKILL.md"), "---\nname: cursor-only\n---\n");
    fs.writeFileSync(
      path.join(home, ".cursor", "mcp.json"),
      JSON.stringify({ mcpServers: { a: { command: "a-bin" }, off: { command: "off-bin" } } }),
    );
    const stateDir = tmp("ctx-state-");
    const config = testBridgeConfig({ sessionsLogPath: path.join(stateDir, "sessions.log") });
    fs.writeFileSync(
      path.join(stateDir, "tools-state.json"),
      JSON.stringify({ version: 1, disabledMcps: ["off"] }),
    );

    const run = tmp("ctx-run-");
    fs.writeFileSync(path.join(run, "CLAUDE.md"), "Account note.\n");
    const { mcpServers } = materializeClaudeContext({
      config,
      workspaceDir: workspace(),
      runConfigDir: run,
      effectiveChatOnly: false,
    });

    const memory = fs.readFileSync(path.join(run, "CLAUDE.md"), "utf8");
    expect(memory).toContain("Account note.");
    expect(memory).toContain("Use tabs.");
    expect(fs.lstatSync(path.join(run, "skills", "my-skill")).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(run, "skills", "cursor-only"))).toBe(false);
    expect(mcpServers.map((s) => s.name)).toEqual(["a"]);
    expect(fs.existsSync(path.join(run, "settings.json"))).toBe(false);
  });

  it("denies file and shell tools for chat-only runs, keeping template rules", () => {
    const run = tmp("ctx-run-");
    fs.writeFileSync(
      path.join(run, "settings.json"),
      JSON.stringify({ permissions: { deny: ["WebFetch"], allow: ["Read"] }, theme: "dark" }),
    );
    materializeClaudeContext({
      config: testBridgeConfig(),
      workspaceDir: tmp("ctx-bare-"),
      runConfigDir: run,
      effectiveChatOnly: true,
    });
    const settings = JSON.parse(fs.readFileSync(path.join(run, "settings.json"), "utf8"));
    expect(settings.theme).toBe("dark");
    expect(settings.permissions.allow).toEqual(["Read"]);
    expect(settings.permissions.deny).toEqual(
      expect.arrayContaining(["WebFetch", "Bash", "Edit", "Write"]),
    );
  });
});
