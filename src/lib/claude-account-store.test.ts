import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  claudeAccountFingerprint,
  formatSecretsEnv,
  isClaudeAccountDir,
  isVerifiedClaudeAccountDir,
  maskedClaudeSecrets,
  maskSecretValue,
  missingClaudeProfileEnv,
  parseSecretsEnv,
  readClaudeAccount,
  readClaudeSecrets,
  writeClaudeAccount,
} from "./claude-account-store.js";

const dirs: string[] = [];
function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-acct-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("secrets.env", () => {
  it("parses comments, export, and quotes", () => {
    expect(
      parseSecretsEnv(
        [
          "# comment",
          "export ANTHROPIC_API_KEY=sk-ant-123",
          'HTTPS_PROXY="http://proxy:8080"',
          "NAME='a b'",
          "bad line",
          "1BAD=x",
        ].join("\n"),
      ),
    ).toEqual({
      ANTHROPIC_API_KEY: "sk-ant-123",
      HTTPS_PROXY: "http://proxy:8080",
      NAME: "a b",
    });
  });

  it("round-trips values with spaces, quotes and newlines", () => {
    const vars = {
      ANTHROPIC_CUSTOM_HEADERS: 'X-A: 1\nX-B: "two"',
      ANTHROPIC_API_KEY: "sk-ant-plain",
    };
    expect(parseSecretsEnv(formatSecretsEnv(vars))).toEqual(vars);
  });
});

describe("masking", () => {
  it("masks credential keys only", () => {
    expect(maskSecretValue("ANTHROPIC_API_KEY", "sk-ant-api03-abcdefghijkl")).toBe(
      "sk-a…ijkl",
    );
    expect(maskSecretValue("CLAUDE_CODE_OAUTH_TOKEN", "short")).toBe("••••");
    expect(maskSecretValue("ANTHROPIC_BASE_URL", "https://gw.example")).toBe(
      "https://gw.example",
    );
  });
});

describe("account files", () => {
  it("writes account.json and a 0600 secrets.env", () => {
    const dir = path.join(tmp(), "claude-work");
    writeClaudeAccount(
      dir,
      { provider: "claude", label: "Work", profile: "direct", verifiedAt: "2026-12-02T00:00:00Z" },
      { ANTHROPIC_API_KEY: "sk-ant-api03-abcdefghijkl" },
    );
    expect(readClaudeAccount(dir)).toEqual({
      provider: "claude",
      label: "Work",
      profile: "direct",
      verifiedAt: "2026-12-02T00:00:00Z",
    });
    expect(isClaudeAccountDir(dir)).toBe(true);
    expect(isVerifiedClaudeAccountDir(dir)).toBe(true);
    expect(readClaudeSecrets(dir)).toEqual({ ANTHROPIC_API_KEY: "sk-ant-api03-abcdefghijkl" });
    expect(maskedClaudeSecrets(dir)).toEqual({ ANTHROPIC_API_KEY: "sk-a…ijkl" });
    expect(fs.existsSync(path.join(dir, "claude-home"))).toBe(true);
    if (process.platform !== "win32") {
      expect(fs.statSync(path.join(dir, "secrets.env")).mode & 0o777).toBe(0o600);
    }
  });

  it("treats Cursor dirs and unverified Claude dirs correctly", () => {
    const cursor = tmp();
    fs.writeFileSync(path.join(cursor, "cli-config.json"), "{}");
    expect(isClaudeAccountDir(cursor)).toBe(false);

    const draft = tmp();
    writeClaudeAccount(draft, { provider: "claude", label: "Draft", profile: "gateway" }, {});
    expect(isClaudeAccountDir(draft)).toBe(true);
    expect(isVerifiedClaudeAccountDir(draft)).toBe(false);
  });
});

describe("profiles", () => {
  it("reports the first missing required variable", () => {
    expect(missingClaudeProfileEnv("gateway", { ANTHROPIC_BASE_URL: "https://gw" })).toBe(
      "ANTHROPIC_AUTH_TOKEN",
    );
    expect(missingClaudeProfileEnv("direct", { ANTHROPIC_API_KEY: "k" })).toBeUndefined();
  });

  it("fingerprints by endpoint and credential", () => {
    const a = claudeAccountFingerprint("direct", { ANTHROPIC_API_KEY: "k1" });
    expect(a).toMatch(/^[0-9a-f]{12}$/);
    expect(claudeAccountFingerprint("direct", { ANTHROPIC_API_KEY: "k1" })).toBe(a);
    expect(claudeAccountFingerprint("direct", { ANTHROPIC_API_KEY: "k2" })).not.toBe(a);
    expect(
      claudeAccountFingerprint("gateway", {
        ANTHROPIC_BASE_URL: "https://gw",
        ANTHROPIC_AUTH_TOKEN: "k1",
      }),
    ).not.toBe(a);
  });
});
