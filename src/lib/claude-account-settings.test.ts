import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  claudeAccountFingerprint,
  readClaudeAccount,
  readClaudeSecrets,
  writeClaudeAccount,
  type ClaudeAuthProfile,
} from "./claude-account-store.js";
import {
  getClaudeAccountSettings,
  updateClaudeAccountSettings,
  type ClaudeSettingsDeps,
} from "./claude-account-settings.js";
import { ApiError } from "./plugins/store.js";
import { testBridgeConfig } from "./test-bridge-config.js";

vi.mock("./agent-runner.js", () => ({ runAgentSync: vi.fn() }));

const TOKEN = "gw-token-secret-1234567890";
const NEW_TOKEN = "gw-token-rotated-0987654321";

let home: string;
let savedHome: string | undefined;
let accountsDir: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-settings-test-"));
  savedHome = process.env.HOME;
  process.env.HOME = home;
  accountsDir = path.join(home, ".cursor-api-proxy", "accounts");
});

afterEach(() => {
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  fs.rmSync(home, { recursive: true, force: true });
});

function addAccount(
  name: string,
  secrets: Record<string, string>,
  profile: ClaudeAuthProfile = "gateway",
): string {
  const dir = path.join(accountsDir, name);
  writeClaudeAccount(
    dir,
    {
      provider: "claude",
      label: name,
      profile,
      fingerprint: claudeAccountFingerprint(profile, secrets),
      verifiedAt: "2026-01-01T00:00:00.000Z",
    },
    secrets,
  );
  return dir;
}

function gateway(name = "gw", extra: Record<string, string> = {}): string {
  return addAccount(name, {
    ANTHROPIC_BASE_URL: "https://gw.example/v1",
    ANTHROPIC_AUTH_TOKEN: TOKEN,
    ...extra,
  });
}

function deps(ok = true): ClaudeSettingsDeps & { verify: ReturnType<typeof vi.fn> } {
  return {
    verify: vi.fn().mockResolvedValue(ok ? { ok: true } : { ok: false, error: `401 bad token ${NEW_TOKEN}` }),
  };
}

async function apiError(p: Promise<unknown>): Promise<ApiError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(ApiError);
    return e as ApiError;
  }
  throw new Error("expected an ApiError");
}

describe("getClaudeAccountSettings", () => {
  it("returns plain values and masked credentials, never the secret", () => {
    const dir = gateway("gw", { ENABLE_TOOL_SEARCH: "false", CLAUDE_CODE_EXECUTABLE: "/bin/claude" });
    const config = testBridgeConfig({ configDirs: [dir] });
    const s = getClaudeAccountSettings(config, dir);
    expect(s).toMatchObject({
      name: "gw",
      profile: "gateway",
      values: { ANTHROPIC_BASE_URL: "https://gw.example/v1", ENABLE_TOOL_SEARCH: "false" },
      masked: { ANTHROPIC_AUTH_TOKEN: "gw-t…7890" },
    });
    expect(JSON.stringify(s)).not.toContain(TOKEN);
    expect(JSON.stringify(s)).not.toContain("/bin/claude");
  });

  it("404s an account the bridge does not know or a Cursor account", () => {
    const dir = gateway();
    expect(() => getClaudeAccountSettings(testBridgeConfig({ configDirs: [] }), dir)).toThrow(
      /Unknown Claude Code account/,
    );
    const cursorDir = path.join(accountsDir, "cursor");
    fs.mkdirSync(cursorDir, { recursive: true });
    expect(() =>
      getClaudeAccountSettings(testBridgeConfig({ configDirs: [cursorDir] }), cursorDir),
    ).toThrow(/Unknown Claude Code account/);
  });
});

describe("updateClaudeAccountSettings", () => {
  it("saves advanced settings and the label without a test message", async () => {
    const dir = gateway("gw", { CLAUDE_CODE_EXECUTABLE: "/bin/claude", HTTPS_PROXY: "http://old" });
    const config = testBridgeConfig({ configDirs: [dir] });
    const d = deps();
    const result = await updateClaudeAccountSettings(
      config,
      {
        configDir: dir,
        label: "Gateway (work)",
        secrets: {
          ANTHROPIC_BASE_URL: "https://gw.example/v1",
          ANTHROPIC_AUTH_TOKEN: "",
          ENABLE_TOOL_SEARCH: "false",
          HTTPS_PROXY: "",
        },
      },
      d,
    );
    expect(result.verified).toBe(false);
    expect(d.verify).not.toHaveBeenCalled();
    expect(readClaudeSecrets(dir)).toEqual({
      ANTHROPIC_BASE_URL: "https://gw.example/v1",
      ANTHROPIC_AUTH_TOKEN: TOKEN,
      ENABLE_TOOL_SEARCH: "false",
      CLAUDE_CODE_EXECUTABLE: "/bin/claude",
    });
    expect(readClaudeAccount(dir)).toMatchObject({
      label: "Gateway (work)",
      verifiedAt: "2026-01-01T00:00:00.000Z",
    });
  });

  it("verifies a new credential on a staged copy, then saves it", async () => {
    const dir = gateway();
    const config = testBridgeConfig({ configDirs: [dir] });
    const d = deps();
    d.verify.mockImplementation(async (_cfg: unknown, staged: string) => {
      expect(staged).not.toBe(dir);
      expect(readClaudeSecrets(staged).ANTHROPIC_AUTH_TOKEN).toBe(NEW_TOKEN);
      expect(readClaudeSecrets(dir).ANTHROPIC_AUTH_TOKEN).toBe(TOKEN);
      return { ok: true };
    });
    const result = await updateClaudeAccountSettings(
      config,
      { configDir: dir, secrets: { ANTHROPIC_AUTH_TOKEN: NEW_TOKEN } },
      d,
    );
    expect(result.verified).toBe(true);
    expect(d.verify).toHaveBeenCalledOnce();
    const staged = d.verify.mock.calls[0]![1] as string;
    expect(fs.existsSync(staged)).toBe(false);
    expect(readClaudeSecrets(dir).ANTHROPIC_AUTH_TOKEN).toBe(NEW_TOKEN);
    const record = readClaudeAccount(dir)!;
    expect(record.fingerprint).toBe(
      claudeAccountFingerprint("gateway", readClaudeSecrets(dir)),
    );
    expect(record.verifiedAt).not.toBe("2026-01-01T00:00:00.000Z");
    expect(JSON.stringify(result)).not.toContain(NEW_TOKEN);
  });

  it("changes nothing and masks the credential when verification fails", async () => {
    const dir = gateway();
    const config = testBridgeConfig({ configDirs: [dir] });
    const before = fs.readFileSync(path.join(dir, "secrets.env"), "utf-8");
    const err = await apiError(
      updateClaudeAccountSettings(
        config,
        { configDir: dir, secrets: { ANTHROPIC_AUTH_TOKEN: NEW_TOKEN } },
        deps(false),
      ),
    );
    expect(err.status).toBe(400);
    expect(err.message).toMatch(/nothing was saved/);
    expect(err.message).not.toContain(NEW_TOKEN);
    expect(fs.readFileSync(path.join(dir, "secrets.env"), "utf-8")).toBe(before);
  });

  it("verifies a cleared credential and a changed base URL", async () => {
    const dir = addAccount("direct", {
      ANTHROPIC_API_KEY: "sk-ant-key-1234567890",
      ANTHROPIC_BASE_URL: "https://old.example",
    }, "direct");
    const config = testBridgeConfig({ configDirs: [dir] });
    const d = deps();
    await updateClaudeAccountSettings(
      config,
      { configDir: dir, secrets: { ANTHROPIC_BASE_URL: "" } },
      d,
    );
    expect(d.verify).toHaveBeenCalledOnce();
    expect(readClaudeSecrets(dir)).toEqual({ ANTHROPIC_API_KEY: "sk-ant-key-1234567890" });

    const g = gateway("gw2", { ANTHROPIC_CUSTOM_HEADERS: "x-team: a-long-header-value" });
    config.configDirs.push(g);
    await updateClaudeAccountSettings(
      config,
      { configDir: g, clear: ["ANTHROPIC_CUSTOM_HEADERS"] },
      d,
    );
    expect(d.verify).toHaveBeenCalledTimes(2);
    expect(readClaudeSecrets(g).ANTHROPIC_CUSTOM_HEADERS).toBeUndefined();
  });

  it("refuses to change the sign-in method", async () => {
    const dir = gateway();
    const err = await apiError(
      updateClaudeAccountSettings(
        testBridgeConfig({ configDirs: [dir] }),
        { configDir: dir, profile: "direct", secrets: { ANTHROPIC_API_KEY: "sk-ant-x-1234567890" } },
        deps(),
      ),
    );
    expect(err.status).toBe(400);
    expect(err.message).toMatch(/sign-in method cannot be changed/);
  });

  it("rejects removing a required value and keys outside the profile", async () => {
    const dir = gateway();
    const config = testBridgeConfig({ configDirs: [dir] });
    expect(
      (await apiError(updateClaudeAccountSettings(config, { configDir: dir, secrets: { ANTHROPIC_BASE_URL: "" } }, deps())))
        .message,
    ).toMatch(/ANTHROPIC_BASE_URL is required/);
    expect(
      (await apiError(updateClaudeAccountSettings(config, { configDir: dir, clear: ["ANTHROPIC_AUTH_TOKEN"] }, deps())))
        .message,
    ).toMatch(/ANTHROPIC_AUTH_TOKEN is required/);
    expect(
      (await apiError(updateClaudeAccountSettings(config, { configDir: dir, secrets: { CLAUDE_CODE_EXECUTABLE: "/bin/sh" } }, deps())))
        .message,
    ).toMatch(/CLAUDE_CODE_EXECUTABLE/);
    expect(
      (await apiError(updateClaudeAccountSettings(config, { configDir: dir, clear: ["NODE_OPTIONS"] }, deps())))
        .message,
    ).toMatch(/NODE_OPTIONS/);
  });

  it("rejects a credential another account already uses", async () => {
    const a = gateway("a");
    const b = addAccount("b", {
      ANTHROPIC_BASE_URL: "https://gw.example/v1",
      ANTHROPIC_AUTH_TOKEN: NEW_TOKEN,
    });
    const d = deps();
    const err = await apiError(
      updateClaudeAccountSettings(
        testBridgeConfig({ configDirs: [a, b] }),
        { configDir: b, secrets: { ANTHROPIC_AUTH_TOKEN: TOKEN } },
        d,
      ),
    );
    expect(err.status).toBe(409);
    expect(d.verify).not.toHaveBeenCalled();
    expect(readClaudeSecrets(b).ANTHROPIC_AUTH_TOKEN).toBe(NEW_TOKEN);
  });

  it("allows one save per account at a time", async () => {
    const dir = gateway();
    const config = testBridgeConfig({ configDirs: [dir] });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = deps();
    slow.verify.mockImplementation(() => gate.then(() => ({ ok: true })));
    const first = updateClaudeAccountSettings(
      config,
      { configDir: dir, secrets: { ANTHROPIC_AUTH_TOKEN: NEW_TOKEN } },
      slow,
    );
    const err = await apiError(
      updateClaudeAccountSettings(config, { configDir: dir, label: "x" }, deps()),
    );
    expect(err.status).toBe(409);
    release();
    await first;
  });
});
