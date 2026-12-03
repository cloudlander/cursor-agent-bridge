import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runAgentSync } from "./agent-runner.js";
import { readClaudeAccount, readClaudeSecrets } from "./claude-account-store.js";
import {
  claudeOnboardingOptions,
  getClaudeOnboardSession,
  redactSecrets,
  resetClaudeOnboardingForTests,
  startClaudeOnboarding,
  verifyClaudeAccount,
  type ClaudeOnboardDeps,
} from "./claude-account-onboarding.js";
import { ApiError } from "./plugins/store.js";
import { testBridgeConfig } from "./test-bridge-config.js";

vi.mock("./agent-runner.js", () => ({ runAgentSync: vi.fn() }));

let home: string;
let savedHome: string | undefined;
let savedRuntimeDir: string | undefined;
let accountsDir: string;

const KEY = "sk-ant-secret-key-1234567890";

function fakeRuntime(version = "0.0.0-test") {
  return { installed: true, version, dir: "/tmp/runtime" };
}

function deps(overrides: Partial<ClaudeOnboardDeps> = {}): ClaudeOnboardDeps {
  return {
    installRuntime: vi.fn().mockResolvedValue(fakeRuntime()),
    verify: vi.fn().mockResolvedValue({ ok: true }),
    ...overrides,
  };
}

function config() {
  return testBridgeConfig({ configDirs: [] });
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-onboard-"));
  savedHome = process.env.HOME;
  savedRuntimeDir = process.env.CURSOR_BRIDGE_CLAUDE_RUNTIME_DIR;
  process.env.HOME = home;
  process.env.CURSOR_BRIDGE_CLAUDE_RUNTIME_DIR = path.join(home, "runtimes");
  accountsDir = path.join(home, ".cursor-api-proxy", "accounts");
  resetClaudeOnboardingForTests();
});

afterEach(() => {
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  if (savedRuntimeDir === undefined) delete process.env.CURSOR_BRIDGE_CLAUDE_RUNTIME_DIR;
  else process.env.CURSOR_BRIDGE_CLAUDE_RUNTIME_DIR = savedRuntimeDir;
  fs.rmSync(home, { recursive: true, force: true });
  vi.mocked(runAgentSync).mockReset();
});

function start(
  input: Record<string, unknown>,
  d: ClaudeOnboardDeps = deps(),
  cfg = config(),
) {
  return startClaudeOnboarding(cfg, input, d);
}

describe("claudeOnboardingOptions", () => {
  it("lists profiles without the fixed switch variables or the executable override", () => {
    const o = claudeOnboardingOptions();
    const bedrock = o.profiles.find((p) => p.id === "bedrock")!;
    expect(bedrock.required).toEqual(["AWS_REGION"]);
    expect(o.profiles.find((p) => p.id === "vertex")!.required).not.toContain(
      "CLAUDE_CODE_USE_VERTEX",
    );
    expect(o.advanced).not.toContain("CLAUDE_CODE_EXECUTABLE");
    expect(o.secretKeys).toContain("ANTHROPIC_API_KEY");
    expect(o.secretKeys).not.toContain("AWS_REGION");
  });
});

describe("startClaudeOnboarding validation", () => {
  const cases: Array<[string, Record<string, unknown>, number, RegExp]> = [
    ["unknown profile", { profile: "nope", secrets: {} }, 400, /sign-in method/i],
    ["missing secrets object", { profile: "direct" }, 400, /secrets/],
    ["missing required key", { profile: "direct", secrets: {} }, 400, /ANTHROPIC_API_KEY is required/],
    [
      "key outside the profile",
      { profile: "direct", secrets: { ANTHROPIC_API_KEY: KEY, NODE_OPTIONS: "--require x" } },
      400,
      /NODE_OPTIONS/,
    ],
    [
      "executable override",
      { profile: "direct", secrets: { ANTHROPIC_API_KEY: KEY, CLAUDE_CODE_EXECUTABLE: "/bin/sh" } },
      400,
      /CLAUDE_CODE_EXECUTABLE/,
    ],
    [
      "non-string value",
      { profile: "direct", secrets: { ANTHROPIC_API_KEY: 5 } },
      400,
      /must be a string/,
    ],
  ];

  it.each(cases)("rejects %s", (_name, input, status, message) => {
    let error: unknown;
    try {
      start(input);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(status);
    expect((error as ApiError).message).toMatch(message);
    expect(fs.existsSync(accountsDir)).toBe(false);
  });

  it("rejects a folder name that already exists", () => {
    fs.mkdirSync(path.join(accountsDir, "taken"), { recursive: true });
    expect(() =>
      start({ profile: "direct", name: "taken", secrets: { ANTHROPIC_API_KEY: KEY } }),
    ).toThrow(/already exists/);
  });
});

describe("startClaudeOnboarding", () => {
  it("installs, verifies and registers the account", async () => {
    const d = deps();
    const cfg = config();
    const { session, done } = start(
      {
        profile: "direct",
        name: "claude-work",
        label: "Claude (work)",
        secrets: { ANTHROPIC_API_KEY: ` ${KEY} `, ANTHROPIC_BASE_URL: "" },
      },
      d,
      cfg,
    );
    expect(session.status).toBe("running");
    await done;

    const dir = path.join(accountsDir, "claude-work");
    expect(getClaudeOnboardSession(session.sessionId)).toMatchObject({
      status: "success",
      step: "register",
      accountName: "claude-work",
    });
    expect(d.verify).toHaveBeenCalledWith(cfg, dir);
    expect(readClaudeAccount(dir)).toMatchObject({
      label: "Claude (work)",
      profile: "direct",
      runtimeVersion: "0.0.0-test",
    });
    expect(readClaudeAccount(dir)?.verifiedAt).toBeTruthy();
    expect(readClaudeAccount(dir)?.fingerprint).toMatch(/^[0-9a-f]{12}$/);
    expect(readClaudeSecrets(dir)).toEqual({ ANTHROPIC_API_KEY: KEY });
    expect(fs.statSync(path.join(dir, "secrets.env")).mode & 0o777).toBe(0o600);
    expect(cfg.configDirs.map((p) => path.resolve(p))).toContain(path.resolve(dir));
    expect(JSON.stringify(session)).not.toContain(KEY);
  });

  it("sets the Bedrock switch itself", async () => {
    const { done } = start({
      profile: "bedrock",
      name: "bedrock",
      secrets: { AWS_REGION: "us-east-1", AWS_BEARER_TOKEN_BEDROCK: "bearer-token-123456" },
    });
    await done;
    expect(readClaudeSecrets(path.join(accountsDir, "bedrock"))).toMatchObject({
      CLAUDE_CODE_USE_BEDROCK: "1",
      AWS_REGION: "us-east-1",
    });
  });

  it("removes the account and masks the credential when verification fails", async () => {
    const cfg = config();
    const { session, done } = start(
      { profile: "direct", name: "bad", secrets: { ANTHROPIC_API_KEY: KEY } },
      deps({
        verify: vi.fn().mockResolvedValue({ ok: false, error: `Invalid API key ${KEY}` }),
      }),
      cfg,
    );
    await done;
    expect(session.status).toBe("failed");
    expect(session.step).toBe("verify");
    expect(session.error).toBe("Invalid API key ••••");
    expect(fs.existsSync(path.join(accountsDir, "bad"))).toBe(false);
    expect(cfg.configDirs).toEqual([]);
  });

  it("keeps nothing when the runtime install fails, and allows a retry", async () => {
    const { session, done } = start(
      { profile: "direct", name: "no-net", secrets: { ANTHROPIC_API_KEY: KEY } },
      deps({ installRuntime: vi.fn().mockRejectedValue(new Error("npm install exited with code 1")) }),
    );
    await done;
    expect(session).toMatchObject({ status: "failed", step: "install" });
    expect(session.error).toMatch(/npm install/);
    expect(fs.existsSync(path.join(accountsDir, "no-net"))).toBe(false);

    const retry = start({ profile: "direct", name: "no-net", secrets: { ANTHROPIC_API_KEY: KEY } });
    await retry.done;
    expect(retry.session.status).toBe("success");
  });

  it("streams install output into the session log", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { session, done } = start(
      { profile: "direct", name: "slow", secrets: { ANTHROPIC_API_KEY: KEY } },
      deps({
        installRuntime: vi.fn(async (onProgress) => {
          onProgress("npm http fetch GET 200 https://registry.npmjs.org/x 10ms");
          await gate;
          return fakeRuntime();
        }),
      }),
    );
    await vi.waitFor(() => expect(session.log).toHaveLength(1));
    expect(session).toMatchObject({ status: "running", step: "install" });
    release();
    await done;
    expect(session.status).toBe("success");
  });

  it("allows one add at a time", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const first = start(
      { profile: "direct", name: "one", secrets: { ANTHROPIC_API_KEY: KEY } },
      deps({ installRuntime: vi.fn(() => gate.then(() => fakeRuntime())) }),
    );
    expect(getClaudeOnboardSession(undefined)?.sessionId).toBe(first.session.sessionId);
    expect(() =>
      start({ profile: "direct", name: "two", secrets: { ANTHROPIC_API_KEY: "other-key-0987654321" } }),
    ).toThrow(/being added/);
    release();
    await first.done;
  });

  it("rejects a credential that is already added", async () => {
    const cfg = config();
    await start({ profile: "direct", name: "first", secrets: { ANTHROPIC_API_KEY: KEY } }, deps(), cfg).done;
    let error: unknown;
    try {
      start({ profile: "direct", name: "second", secrets: { ANTHROPIC_API_KEY: KEY } }, deps(), cfg);
    } catch (e) {
      error = e;
    }
    expect((error as ApiError).status).toBe(409);
    expect((error as ApiError).message).toMatch(/already added/);
    expect(fs.existsSync(path.join(accountsDir, "second"))).toBe(false);
  });
});

describe("verifyClaudeAccount", () => {
  const run = (result: { code: number; stdout: string; stderr: string }) =>
    vi.mocked(runAgentSync).mockResolvedValue(result);

  it("accepts a normal reply", async () => {
    run({ code: 0, stdout: "OK", stderr: "" });
    await expect(verifyClaudeAccount(config(), "/tmp/acct")).resolves.toEqual({ ok: true });
    const call = vi.mocked(runAgentSync).mock.calls[0]!;
    expect(call[6]).toBe("/tmp/acct");
    expect(call[2]).toBe(true);
  });

  it("reports Claude's rejection of the key", async () => {
    run({
      code: 1,
      stdout: "Invalid API key · Fix external API key",
      stderr: "Authentication required",
    });
    const result = await verifyClaudeAccount(config(), "/tmp/acct");
    expect(result).toEqual({ ok: false, error: "Invalid API key · Fix external API key" });
  });

  it("fails on an empty reply and on a thrown error", async () => {
    run({ code: 0, stdout: "", stderr: "" });
    expect((await verifyClaudeAccount(config(), "/tmp/acct")).ok).toBe(false);
    vi.mocked(runAgentSync).mockRejectedValue(new Error("Claude Code runtime is not installed"));
    expect(await verifyClaudeAccount(config(), "/tmp/acct")).toEqual({
      ok: false,
      error: "Claude Code runtime is not installed",
    });
  });

  it("removes its scratch workspace", async () => {
    run({ code: 0, stdout: "OK", stderr: "" });
    await verifyClaudeAccount(config(), "/tmp/acct");
    const workspace = vi.mocked(runAgentSync).mock.calls[0]![1];
    expect(fs.existsSync(workspace)).toBe(false);
  });
});

describe("redactSecrets", () => {
  it("masks credential values only", () => {
    expect(
      redactSecrets("key=abcdef123 region=us-east-1", {
        ANTHROPIC_API_KEY: "abcdef123",
        AWS_REGION: "us-east-1",
      }),
    ).toBe("key=•••• region=us-east-1");
  });
});
