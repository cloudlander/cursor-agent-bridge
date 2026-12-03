import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runAcpStream, runAcpSync } from "./acp-client.js";
import { runAgentStream, runAgentSync } from "./agent-runner.js";
import { writeClaudeAccount } from "./claude-account-store.js";
import { run } from "./process.js";
import { CLAUDE_ACP_PACKAGE, claudeRuntimeDir } from "./runtimes/claude-runtime.js";
import { testBridgeConfig } from "./test-bridge-config.js";

vi.mock("./acp-client.js", () => ({
  runAcpSync: vi.fn().mockResolvedValue({ code: 0, stdout: "ok", stderr: "" }),
  runAcpStream: vi.fn().mockResolvedValue({ code: 0, stderr: "" }),
}));

vi.mock("./process.js", () => ({
  run: vi.fn().mockResolvedValue({ code: 0, stdout: "cli", stderr: "" }),
  runStreaming: vi.fn().mockResolvedValue({ code: 0, stderr: "" }),
}));

const dirs: string[] = [];
let savedRuntimeDir: string | undefined;
let account: string;

beforeEach(() => {
  vi.mocked(runAcpSync).mockClear();
  vi.mocked(runAcpStream).mockClear();
  vi.mocked(run).mockClear();
  savedRuntimeDir = process.env.CURSOR_BRIDGE_CLAUDE_RUNTIME_DIR;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "claude-runtime-"));
  dirs.push(root);
  process.env.CURSOR_BRIDGE_CLAUDE_RUNTIME_DIR = root;
  const entry = path.join(
    claudeRuntimeDir(),
    "node_modules",
    ...CLAUDE_ACP_PACKAGE.split("/"),
    "dist",
    "index.js",
  );
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(entry, "");
  account = fs.mkdtempSync(path.join(os.tmpdir(), "claude-account-"));
  dirs.push(account);
  writeClaudeAccount(
    account,
    { provider: "claude", label: "Claude", profile: "direct", verifiedAt: "2026-12-02T00:00:00Z" },
    { ANTHROPIC_API_KEY: "sk-ant-test" },
  );
});

afterEach(() => {
  if (savedRuntimeDir === undefined) delete process.env.CURSOR_BRIDGE_CLAUDE_RUNTIME_DIR;
  else process.env.CURSOR_BRIDGE_CLAUDE_RUNTIME_DIR = savedRuntimeDir;
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("Claude Code account runs", () => {
  it("runs the adapter over ACP with Claude's session mode, even with useAcp off", async () => {
    await runAgentSync(
      testBridgeConfig({ useAcp: false }),
      "/tmp/ws",
      false,
      ["--print", "--workspace", "/tmp/ws", "--model", "sonnet"],
      undefined,
      "hello",
      account,
    );
    expect(run).not.toHaveBeenCalled();
    const [command, args, , opts] = vi.mocked(runAcpSync).mock.calls[0]!;
    expect(command).toBe(process.execPath);
    expect(args[0]).toMatch(/claude-agent-acp/);
    expect(opts).toMatchObject({
      model: "sonnet",
      sessionModeId: "default",
      skipAuthenticate: true,
    });
    expect(opts.env?.ANTHROPIC_API_KEY).toBe("sk-ant-test");
    expect(opts.env?.CURSOR_CONFIG_DIR).toBeUndefined();
    const claudeConfig = opts.env?.CLAUDE_CONFIG_DIR ?? "";
    expect(claudeConfig).not.toBe("");
    expect(path.resolve(claudeConfig)).not.toBe(path.resolve(account));
    expect(fs.existsSync(claudeConfig)).toBe(false);
  });

  it("selects plan mode", async () => {
    await runAgentStream(
      testBridgeConfig({ useAcp: true }),
      "/tmp/ws",
      false,
      ["--print", "--mode", "plan", "--model", "opus"],
      () => {},
      undefined,
      "hello",
      account,
    );
    expect(vi.mocked(runAcpStream).mock.calls[0]![3]).toMatchObject({
      sessionModeId: "plan",
      model: "opus",
    });
  });

  it("rejects ask mode before spawning", () => {
    expect(() =>
      runAgentSync(
        testBridgeConfig({ useAcp: true }),
        "/tmp/ws",
        false,
        ["--print", "--mode", "ask", "--model", "sonnet"],
        undefined,
        "hello",
        account,
      ),
    ).toThrow(/Claude Code does not support ask mode/);
    expect(runAcpSync).not.toHaveBeenCalled();
  });
});
