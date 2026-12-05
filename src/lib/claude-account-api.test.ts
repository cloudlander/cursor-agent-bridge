import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { claudeAccountApiMatches, handleClaudeAccountApi } from "./claude-account-api.js";
import { resetClaudeOnboardingForTests } from "./claude-account-onboarding.js";
import { testBridgeConfig } from "./test-bridge-config.js";

vi.mock("./agent-runner.js", () => ({
  runAgentSync: vi.fn().mockResolvedValue({ code: 0, stdout: "OK", stderr: "" }),
}));
vi.mock("./runtimes/claude-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./runtimes/claude-runtime.js")>()),
  installClaudeRuntime: vi.fn().mockResolvedValue({ installed: true, version: "0.0.0-test", dir: "/tmp" }),
}));

let home: string;
let savedHome: string | undefined;
let server: http.Server;
let base: string;

beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-api-"));
  savedHome = process.env.HOME;
  process.env.HOME = home;
  resetClaudeOnboardingForTests();
  const config = testBridgeConfig({ configDirs: [] });
  server = http.createServer((req, res) => {
    if (claudeAccountApiMatches(req)) void handleClaudeAccountApi(req, res, config);
    else res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise((r) => server.close(r));
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  fs.rmSync(home, { recursive: true, force: true });
});

const post = (body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${base}/api/claude-account`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

describe("/api/claude-account", () => {
  it("serves the form options", async () => {
    const res = await fetch(`${base}/api/claude-account/options`);
    const body = (await res.json()) as { profiles: Array<{ id: string }> };
    expect(res.status).toBe(200);
    expect(body.profiles.map((p) => p.id)).toContain("direct");
  });

  it("adds an account and reports progress by session id", async () => {
    const res = await post({
      profile: "direct",
      name: "api-acct",
      secrets: { ANTHROPIC_API_KEY: "sk-ant-api-test-1234567890" },
    });
    expect(res.status).toBe(202);
    const session = (await res.json()) as { sessionId: string };
    expect(session).toMatchObject({ status: "running", accountName: "api-acct" });

    await vi.waitFor(async () => {
      const status = (await (
        await fetch(`${base}/api/claude-account/status?session=${session.sessionId}`)
      ).json()) as { status: string };
      expect(status.status).toBe("success");
      expect(JSON.stringify(status)).not.toContain("sk-ant-api-test");
    });
  });

  it("returns validation errors with their status", async () => {
    const res = await post({ profile: "direct", secrets: {} });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/ANTHROPIC_API_KEY is required/);
  });

  it("rejects non-JSON bodies, bad JSON and cross-origin posts", async () => {
    const text = await fetch(`${base}/api/claude-account`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "x",
    });
    expect(text.status).toBe(415);
    const bad = await fetch(`${base}/api/claude-account`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{",
    });
    expect(bad.status).toBe(400);
    const cross = await post(
      { profile: "direct", secrets: { ANTHROPIC_API_KEY: "sk-ant-api-test-1234567890" } },
      { origin: "http://evil.example" },
    );
    expect(cross.status).toBe(403);
  });

  it("404s an unknown session", async () => {
    const res = await fetch(`${base}/api/claude-account/status?session=nope`);
    expect(res.status).toBe(404);
  });

  it("serves and saves account settings", async () => {
    const res = await post({
      profile: "direct",
      name: "edit-me",
      secrets: { ANTHROPIC_API_KEY: "sk-ant-api-test-1234567890" },
    });
    const { configDir } = (await res.json()) as { configDir: string };
    await vi.waitFor(async () => {
      const r = await fetch(`${base}/api/claude-account/settings?configDir=${encodeURIComponent(configDir)}`);
      expect(r.status).toBe(200);
    });

    const put = (body: unknown, headers: Record<string, string> = {}) =>
      fetch(`${base}/api/claude-account/settings`, {
        method: "PUT",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
    const saved = await put({ configDir, label: "Renamed", secrets: { ENABLE_TOOL_SEARCH: "false" } });
    expect(saved.status).toBe(200);
    const body = (await saved.json()) as { verified: boolean; settings: Record<string, unknown> };
    expect(body.verified).toBe(false);
    expect(body.settings).toMatchObject({ label: "Renamed", values: { ENABLE_TOOL_SEARCH: "false" } });
    expect(JSON.stringify(body)).not.toContain("sk-ant-api-test");

    expect((await put({ configDir, label: "x" }, { origin: "http://evil.example" })).status).toBe(403);
    expect((await put({ configDir: "/nope", label: "x" })).status).toBe(404);
  });
});
