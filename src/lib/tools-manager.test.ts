import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { testBridgeConfig } from "./test-bridge-config.js";
import {
  cursorProjectSlug,
  deleteSkill,
  describeMcpServer,
  findBrokenMcpAuthFiles,
  listMcpTools,
  listSkills,
  normalizeSkillContent,
  parseClaudeMcpListOutput,
  parseFrontmatter,
  parseMcpListOutput,
  readSkill,
  saveSkill,
  summarizeTools,
  syncDisabledMcpForWorkspace,
} from "./tools-manager.js";

describe("parseMcpListOutput", () => {
  it("maps CLI statuses to health", () => {
    const m = parseMcpListOutput(
      "a: ready\nb: disabled\nc: requires_authentication\nd: error\n\nnoise line\n",
    );
    expect(m.get("a")).toEqual({ status: "ok" });
    expect(m.get("b")).toEqual({ status: "disabled" });
    expect(m.get("c")).toEqual({ status: "auth_required", detail: "Authentication required" });
    expect(m.get("d")?.status).toBe("unavailable");
    expect(m.size).toBe(4);
  });

  it("keeps the message from `Error: …` status lines", () => {
    const m = parseMcpListOutput("a: Error: Connection failed\n");
    expect(m.get("a")).toEqual({ status: "unavailable", detail: "Connection failed" });
  });

  it("flags servers the CLI has not approved", () => {
    const m = parseMcpListOutput("a: not loaded (needs approval)\nWarning: something odd happened\n");
    expect(m.get("a")).toEqual({
      status: "unavailable",
      detail: "Needs approval",
      needsApproval: true,
    });
    expect(m.size).toBe(1);
  });
});

describe("parseClaudeMcpListOutput", () => {
  it("maps `claude mcp list` lines to health", () => {
    const m = parseClaudeMcpListOutput(
      [
        "Checking MCP server health…",
        "",
        "a: https://a.example/mcp (HTTP) - ✔ Connected",
        "e: https://e.example/mcp (HTTP) - ✓ Connected",
        "b: https://b.example/mcp (HTTP) - ! Needs authentication",
        "c: http://127.0.0.1:9/x (HTTP) - ✘ Failed to connect — ECONNREFUSED: nope - really",
        "d: /bin/cat  - ✘ Failed to connect",
      ].join("\n"),
    );
    expect(m.get("a")).toEqual({ status: "ok" });
    expect(m.get("b")).toEqual({ status: "auth_required", detail: "Authentication required" });
    expect(m.get("c")).toEqual({ status: "unavailable", detail: "ECONNREFUSED: nope - really" });
    expect(m.get("d")).toEqual({ status: "unavailable", detail: "Failed to connect" });
    expect(m.get("e")).toEqual({ status: "ok" });
    expect(m.size).toBe(5);
  });
});

describe("describeMcpServer", () => {
  it("hides env and headers", () => {
    expect(
      describeMcpServer({ command: "node", args: ["x.js"], env: { TOKEN: "secret" } }),
    ).toEqual({ transport: "stdio", detail: "node x.js" });
    expect(
      describeMcpServer({ url: "https://h.example/mcp?token=secret", headers: { a: "b" } }),
    ).toEqual({ transport: "remote", detail: "https://h.example/mcp" });
  });
});

describe("cursorProjectSlug", () => {
  it("collapses non-alphanumeric runs", () => {
    expect(
      cursorProjectSlug("/nonexistent/home/.cursor-api-proxy/workspaces/ws_2d4f"),
    ).toBe("nonexistent-home-cursor-api-proxy-workspaces-ws-2d4f");
  });
});

describe("parseFrontmatter", () => {
  it("reads block scalars and quoted values", () => {
    const fm = parseFrontmatter(
      '---\nname: x\ndescription: >-\n  first line\n  second line\nother: "a \\"q\\""\n---\nbody',
    );
    expect(fm).toEqual({ name: "x", description: "first line second line", other: 'a "q"' });
  });
});

describe("skill content", () => {
  it("adds frontmatter when missing", () => {
    const out = normalizeSkillContent("my-skill", "# Do it", "Use when testing");
    expect(parseFrontmatter(out)).toEqual({ name: "my-skill", description: "Use when testing" });
  });

  it("requires a description or frontmatter", () => {
    expect(() => normalizeSkillContent("my-skill", "# Do it")).toThrow(/description/);
  });

  it("rejects a mismatched frontmatter name", () => {
    expect(() =>
      normalizeSkillContent("a", "---\nname: b\ndescription: d\n---\nbody"),
    ).toThrow(/must match/);
  });
});

describe("tools on disk", () => {
  let home: string;
  let prevHome: string | undefined;

  beforeEach(() => {
    prevHome = process.env.HOME;
    home = fs.mkdtempSync(path.join(os.tmpdir(), "tools-manager-"));
    process.env.HOME = home;
  });

  afterEach(() => {
    process.env.HOME = prevHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  function config() {
    fs.mkdirSync(path.join(home, "state"), { recursive: true });
    return testBridgeConfig({
      sessionsLogPath: path.join(home, "state", "sessions.log"),
      workspace: path.join(home, "ws"),
      configDirs: [path.join(home, ".cursor")],
    });
  }

  it("flags empty or truncated MCP OAuth token files", () => {
    const cursor = path.join(home, ".cursor");
    const proj = (n: string) => path.join(cursor, "projects", n);
    for (const n of ["empty", "cut", "good"]) fs.mkdirSync(proj(n), { recursive: true });
    fs.writeFileSync(path.join(proj("empty"), "mcp-auth.json"), "");
    fs.writeFileSync(path.join(proj("cut"), "mcp-auth.json"), '{"a":{"tok');
    fs.writeFileSync(path.join(proj("good"), "mcp-auth.json"), "{}");
    expect(findBrokenMcpAuthFiles(cursor)).toEqual([
      { file: path.join(proj("cut"), "mcp-auth.json"), reason: "invalid_json" },
      { file: path.join(proj("empty"), "mcp-auth.json"), reason: "empty" },
    ]);
    expect(summarizeTools([]).brokenAuthFiles).toHaveLength(2);
  });

  it("saves, lists, reads and deletes a custom skill", () => {
    const cfg = config();
    saveSkill(cfg, "my-skill", "# Steps", "Use when testing");
    const listed = listSkills().find((s) => s.name === "my-skill");
    expect(listed).toMatchObject({ source: "user", editable: true, description: "Use when testing" });
    expect(readSkill("my-skill").content).toContain("# Steps");
    deleteSkill(cfg, "my-skill");
    expect(listSkills().some((s) => s.name === "my-skill")).toBe(false);
  });

  it("does not overwrite a skill owned by a plugin", () => {
    const cfg = config();
    const dir = path.join(home, ".cursor", "skills", "owned");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), "---\nname: owned\ndescription: d\n---\n");
    fs.writeFileSync(path.join(dir, ".cursor-api-proxy-owner"), "mkt/plugin\n");
    expect(() => saveSkill(cfg, "owned", "x", "d")).toThrow(/managed/);
    expect(() => deleteSkill(cfg, "owned")).toThrow(/managed/);
  });

  it("rejects bad skill names", () => {
    expect(() => saveSkill(config(), "../evil", "x", "d")).toThrow(/skill name/);
  });

  it("lists MCP servers with disabled state and summarizes health", () => {
    const cfg = config();
    fs.mkdirSync(path.join(home, ".cursor"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".cursor", "mcp.json"),
      JSON.stringify({ mcpServers: { one: { command: "x" }, "plugin-p-two": { url: "https://a/b" } } }),
    );
    fs.writeFileSync(
      path.join(home, "state", "tools-state.json"),
      JSON.stringify({ version: 1, disabledMcps: ["one"] }),
    );
    const mcp = listMcpTools(cfg);
    expect(mcp.map((m) => [m.name, m.enabled, m.status, m.source])).toEqual([
      ["one", false, "disabled", "user"],
      ["plugin-p-two", true, "unknown", "plugin"],
    ]);
    expect(summarizeTools(mcp).overall).toBe("unknown");
    expect(
      summarizeTools([{ ...mcp[1], status: "unavailable" }]).unavailable,
    ).toEqual(["plugin-p-two"]);
    const auth = summarizeTools([{ ...mcp[1], status: "auth_required" }]);
    expect(auth.authRequired).toEqual(["plugin-p-two"]);
    expect(auth.unavailable).toEqual([]);
    expect(auth.overall).toBe("unavailable");
  });

  it("keeps MCP status per Claude Code account", () => {
    const cfg = config();
    fs.mkdirSync(path.join(home, ".cursor"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".cursor", "mcp.json"),
      JSON.stringify({ mcpServers: { "plugin-p-two": { url: "https://a/b" } } }),
    );
    const claude = path.join(home, "accounts", "claude-a");
    fs.mkdirSync(claude, { recursive: true });
    fs.writeFileSync(
      path.join(claude, "account.json"),
      JSON.stringify({ provider: "claude", label: "A", profile: "direct", verifiedAt: "2026-01-01" }),
    );
    expect(summarizeTools(listMcpTools(cfg)).provider).toBe("cursor");
    expect(summarizeTools(listMcpTools(cfg, claude), claude).provider).toBe("claude");
    expect(listMcpTools(cfg, claude).map((m) => [m.name, m.status])).toEqual([
      ["plugin-p-two", "unknown"],
    ]);
  });

  it("adds disabled servers to a workspace's CLI disabled list without removing others", () => {
    const cfg = config();
    const ws = path.join(home, "ws");
    fs.mkdirSync(ws, { recursive: true });
    const file = path.join(home, ".cursor", "projects", cursorProjectSlug(ws), "mcp-disabled.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(["cli-disabled"]));
    fs.writeFileSync(
      path.join(home, "state", "tools-state.json"),
      JSON.stringify({ version: 1, disabledMcps: ["one"] }),
    );
    syncDisabledMcpForWorkspace(cfg, ws);
    expect(JSON.parse(fs.readFileSync(file, "utf8")).sort()).toEqual(["cli-disabled", "one"]);
  });
});
