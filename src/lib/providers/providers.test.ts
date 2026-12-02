import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AccountPool } from "../account-pool.js";
import { writeClaudeAccount } from "../claude-account-store.js";
import { createClaudeRunConfigDir } from "../run-config-dir.js";
import { CLAUDE_ACP_PACKAGE, resolveClaudeRuntime } from "../runtimes/claude-runtime.js";
import { testBridgeConfig } from "../test-bridge-config.js";
import { claudeProvider, claudeSessionModeId } from "./claude-provider.js";
import { cursorProvider } from "./cursor-provider.js";
import { providerForConfigDir, providerIdForConfigDir } from "./registry.js";
import { UnsupportedModeError } from "./types.js";

vi.mock("../token-cache.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../token-cache.js")>();
  return { ...actual, readKeychainToken: vi.fn().mockReturnValue(undefined) };
});

const dirs: string[] = [];
function tmp(prefix = "provider-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function claudeAccount(label = "Claude"): string {
  const dir = tmp("claude-account-");
  writeClaudeAccount(
    dir,
    { provider: "claude", label, profile: "direct", verifiedAt: "2026-12-02T00:00:00Z" },
    { ANTHROPIC_API_KEY: "sk-ant-test", HTTPS_PROXY: "http://proxy:3128" },
  );
  return dir;
}

function fakeRuntime(): string {
  const root = tmp("claude-runtime-");
  const status = resolveClaudeRuntime(undefined, {
    CURSOR_BRIDGE_CLAUDE_RUNTIME_DIR: root,
  });
  const entry = path.join(
    status.dir,
    "node_modules",
    ...CLAUDE_ACP_PACKAGE.split("/"),
    "dist",
    "index.js",
  );
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(entry, "");
  return root;
}

let savedRuntimeDir: string | undefined;
beforeEach(() => {
  savedRuntimeDir = process.env.CURSOR_BRIDGE_CLAUDE_RUNTIME_DIR;
});
afterEach(() => {
  if (savedRuntimeDir === undefined) delete process.env.CURSOR_BRIDGE_CLAUDE_RUNTIME_DIR;
  else process.env.CURSOR_BRIDGE_CLAUDE_RUNTIME_DIR = savedRuntimeDir;
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("provider registry", () => {
  it("maps account dirs to providers", () => {
    const cursor = tmp();
    fs.writeFileSync(path.join(cursor, "cli-config.json"), "{}");
    expect(providerIdForConfigDir(cursor)).toBe("cursor");
    expect(providerIdForConfigDir(undefined)).toBe("cursor");
    expect(providerForConfigDir(claudeAccount()).id).toBe("claude");
  });
});

describe("cursor provider", () => {
  it("builds the agent acp invocation as before", () => {
    const launch = cursorProvider.acpLaunch({
      config: testBridgeConfig({ acpArgs: ["acp"], acpEnv: { CURSOR_INVOKED_AS: "agent" } }),
      workspaceDir: "/ws",
      effectiveChatOnly: false,
      mode: "plan",
      model: "composer-2",
    });
    expect(launch.args).toEqual([
      "--workspace",
      "/ws",
      "acp",
      "--mode",
      "plan",
      "--model",
      "composer-2",
    ]);
    expect(launch.env).toEqual({ CURSOR_INVOKED_AS: "agent" });
    expect(launch.authMethodId).toBe("cursor_login");
    expect(launch.sessionModeId).toBeUndefined();
  });
});

describe("claude provider", () => {
  it("maps bridge modes to Claude permission modes", () => {
    expect(claudeSessionModeId("agent")).toBe("default");
    expect(claudeSessionModeId("plan")).toBe("plan");
    expect(() => claudeSessionModeId("ask")).toThrow(UnsupportedModeError);
    expect(claudeProvider.modes).toEqual(["agent", "plan"]);
  });

  it("launches the pinned adapter with the account's env only", () => {
    process.env.CURSOR_BRIDGE_CLAUDE_RUNTIME_DIR = fakeRuntime();
    const account = claudeAccount();
    const run = claudeProvider.openRunConfig(account);
    try {
      const launch = claudeProvider.acpLaunch({
        config: testBridgeConfig({ acpEnv: { CURSOR_API_KEY: "cursor-secret" } }),
        workspaceDir: "/ws",
        effectiveChatOnly: false,
        mode: "agent",
        model: "sonnet",
        accountDir: account,
        runConfigDir: run.dir,
      });
      expect(launch.command).toBe(process.execPath);
      expect(launch.args[0]).toMatch(/claude-agent-acp[\\/]dist[\\/]index\.js$/);
      expect(launch.env).toEqual({
        DISABLE_AUTOUPDATER: "1",
        ANTHROPIC_API_KEY: "sk-ant-test",
        HTTPS_PROXY: "http://proxy:3128",
        CLAUDE_CONFIG_DIR: run.dir,
      });
      expect(launch.skipAuthenticate).toBe(true);
      expect(launch.sessionModeId).toBe("default");
    } finally {
      run.dispose();
    }
  });

  it("loads workspace context into the run dir only for real runs", () => {
    process.env.CURSOR_BRIDGE_CLAUDE_RUNTIME_DIR = fakeRuntime();
    const account = claudeAccount();
    const ws = tmp("ws-");
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "Be brief.\n");
    const run = claudeProvider.openRunConfig(account);
    try {
      const req = {
        config: testBridgeConfig(),
        workspaceDir: ws,
        effectiveChatOnly: false,
        mode: "agent" as const,
        accountDir: account,
        runConfigDir: run.dir,
      };
      expect(claudeProvider.acpLaunch(req).mcpServers).toBeUndefined();
      expect(fs.existsSync(path.join(run.dir, "CLAUDE.md"))).toBe(false);
      const launch = claudeProvider.acpLaunch({ ...req, loadContext: true });
      expect(Array.isArray(launch.mcpServers)).toBe(true);
      expect(fs.readFileSync(path.join(run.dir, "CLAUDE.md"), "utf8")).toContain("Be brief.");
    } finally {
      run.dispose();
    }
  });

  it("fails clearly when the runtime is not installed", () => {
    process.env.CURSOR_BRIDGE_CLAUDE_RUNTIME_DIR = tmp("empty-runtime-");
    expect(() =>
      claudeProvider.acpLaunch({
        config: testBridgeConfig(),
        workspaceDir: "/ws",
        effectiveChatOnly: false,
        mode: "agent",
        accountDir: claudeAccount(),
      }),
    ).toThrow(/Claude Code runtime .* is not installed/);
  });
});

describe("claude run config dir", () => {
  it("copies the template and deletes the copy on dispose", () => {
    const template = tmp("claude-home-");
    fs.writeFileSync(path.join(template, "settings.json"), '{"a":1}');
    const run = createClaudeRunConfigDir(template);
    expect(fs.readFileSync(path.join(run.dir, "settings.json"), "utf8")).toBe('{"a":1}');
    fs.writeFileSync(path.join(run.dir, ".claude.json"), "{}");
    run.dispose();
    expect(fs.existsSync(run.dir)).toBe(false);
    expect(fs.readdirSync(template)).toEqual(["settings.json"]);
  });

  it("tolerates a missing template", () => {
    const run = createClaudeRunConfigDir(path.join(tmp(), "missing"));
    expect(fs.existsSync(run.dir)).toBe(true);
    run.dispose();
  });
});

describe("account pool by provider", () => {
  it("rotates Cursor and Claude accounts separately", () => {
    const cursor = tmp();
    const claude = claudeAccount();
    const pool = new AccountPool([claude, cursor]);
    expect(pool.getNextConfigDir()).toBe(cursor);
    expect(pool.getNextConfigDir()).toBe(cursor);
    expect(pool.getNextConfigDir("claude")).toBe(claude);
    expect(new AccountPool([claude]).getNextConfigDir()).toBeUndefined();
  });

  it("lists enabled account dirs of one provider", () => {
    const cursor = tmp();
    const claude = claudeAccount();
    const pool = new AccountPool([cursor, claude]);
    expect(pool.getConfigDirs("claude")).toEqual([claude]);
    expect(pool.getConfigDirs("cursor")).toEqual([cursor]);
  });
});
