import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { BridgeConfig } from "./config.js";
import { createRequestListener } from "./request-listener.js";
import type { ToolSessionRegistry } from "./tool-session-registry.js";

const tmpDirs: string[] = [];

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function testConfig(dir: string): BridgeConfig {
  return {
    agentBin: "agent",
    acpCommand: "agent",
    acpArgs: ["acp"],
    acpEnv: {},
    host: "127.0.0.1",
    port: 8765,
    defaultModel: "default",
    mode: "agent",
    force: false,
    approveMcps: false,
    strictModel: true,
    workspace: dir,
    timeoutMs: 30_000,
    sessionsLogPath: path.join(dir, "sessions.log"),
    chatOnlyWorkspace: true,
    chatOnlyWorkspaceExplicit: false,
    verbose: false,
    verboseFull: false,
    maxMode: false,
    promptViaStdin: false,
    useAcp: false,
    acpSkipAuthenticate: true,
    acpRawDebug: false,
    configDirs: [],
    multiPort: false,
    winCmdlineMax: 30_000,
    contextPreamble: false,
    appSegment: "cursor-agent",
    cdswBypassAuthentication: true,
    bridgePackageVersion: "test",
  };
}

async function withServer(
  fn: (
    post: (body: unknown) => Promise<{ status: number; body: { error?: { code?: string } } }>,
    base: string,
  ) => Promise<void>,
): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "review-api-"));
  tmpDirs.push(dir);
  const home = path.join(dir, "home");
  fs.mkdirSync(home, { recursive: true });
  const prevHome = process.env.HOME;
  process.env.HOME = home;
  const toolSessions = { closeAll: async () => undefined } as ToolSessionRegistry;
  const server = http.createServer(
    createRequestListener({ version: "test", config: testConfig(dir) }, { toolSessions }),
  );
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as { port: number }).port;
  const post = async (body: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/agent/review`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
    return { status: res.status, body: JSON.parse(await res.text()) };
  };
  try {
    await fn(post, `http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
  }
}

describe("POST /api/agent/review", () => {
  it("rejects invalid JSON and a missing reply", async () => {
    await withServer(async (post) => {
      expect((await post("{nope")).body.error?.code).toBe("invalid_json");
      const empty = await post({ reply: "   " });
      expect(empty.status).toBe(400);
      expect(empty.body.error?.code).toBe("invalid_request");
    });
  });

  it("404s for an unknown workspace", async () => {
    await withServer(async (post) => {
      const res = await post({ workspaceId: "ws_missing", reply: "hello" });
      expect(res.status).toBe(404);
      expect(res.body.error?.code).toBe("invalid_workspace");
    });
  });

  it("asks for a reviewer when none is configured", async () => {
    await withServer(async (post) => {
      const res = await post({ reply: "hello", userRequest: "hi" });
      expect(res.status).toBe(409);
      expect(res.body.error?.code).toBe("reviewer_not_configured");
    });
  });

  it("lists jobs and 404s when cancelling an unknown one", async () => {
    await withServer(async (_post, base) => {
      const list = await fetch(`${base}/api/agent/reviews`);
      expect(list.status).toBe(200);
      expect(await list.json()).toEqual({ jobs: [] });
      const del = await fetch(`${base}/api/agent/reviews/nope`, { method: "DELETE" });
      expect(del.status).toBe(404);
    });
  });
});

describe("POST /api/workspaces/:id/review-prompt/generate", () => {
  it("404s for an unknown workspace and needs an AGENTS.md", async () => {
    await withServer(async (_post, base) => {
      const missing = await fetch(`${base}/api/workspaces/ws_missing/review-prompt/generate`, { method: "POST" });
      expect(missing.status).toBe(404);
      const noAgents = await fetch(`${base}/api/workspaces/default/review-prompt/generate`, { method: "POST" });
      expect(noAgents.status).toBe(400);
      expect(((await noAgents.json()) as { error: { code: string } }).error.code).toBe("invalid_request");
    });
  });
});
