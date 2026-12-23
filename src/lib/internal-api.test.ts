import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { writeCatalogEntry } from "./app-catalog.js";
import { BRIDGE_AGENT_PROMPT_SEPARATOR, BRIDGE_FILE_TAG_INSTRUCTION } from "./bridge-context-preamble.js";
import { listChatSessions } from "./chat-store.js";
import type { BridgeConfig } from "./config.js";
import { appsDirOf } from "./dynamic-apps.js";
import {
  createInternalApiHandler,
  internalApiEnvFor,
  internalAppToken,
  startInternalApi,
  stopInternalApi,
} from "./internal-api.js";
import { testBridgeConfig } from "./test-bridge-config.js";

const SECRET = "s".repeat(64);
let dir: string;
let config: BridgeConfig;
let server: http.Server | undefined;

function registerApp(name: string): void {
  const now = new Date().toISOString();
  writeCatalogEntry(appsDirOf(config), {
    name,
    port: 4000,
    ttlMs: 45_000,
    registeredAt: now,
    heartbeatAt: now,
    desired: "running",
  });
}

async function listen(runAgent?: Parameters<typeof createInternalApiHandler>[2]): Promise<string> {
  server = http.createServer(createInternalApiHandler(config, SECRET, runAgent));
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

type Resp = { status: number; body: any };

async function call(
  base: string,
  method: string,
  url: string,
  opts: { app?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<Resp> {
  const app = opts.app ?? "case-copilot";
  const res = await fetch(`${base}${url}`, {
    method,
    headers: {
      authorization: `Bearer ${opts.token ?? internalAppToken(SECRET, app)}`,
      "x-bridge-app": app,
      "content-type": "application/json",
      ...opts.headers,
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined };
}

async function waitFor(base: string, id: string, want: string): Promise<any> {
  for (let i = 0; i < 100; i++) {
    const { body } = await call(base, "GET", `/internal/agent/jobs/${id}`);
    if (body.job.status === want) return body.job;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`job never reached ${want}`);
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "internal-api-"));
  config = testBridgeConfig({
    workspace: dir,
    sessionsLogPath: path.join(dir, "state", "sessions.log"),
    chatOnlyWorkspace: false,
  });
  registerApp("case-copilot");
  registerApp("other-app");
});

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
  await stopInternalApi();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("internal api auth", () => {
  it("rejects missing, wrong, cross-app, browser and unregistered callers", async () => {
    const base = await listen();
    expect((await call(base, "GET", "/internal/ping")).status).toBe(200);
    expect((await call(base, "GET", "/internal/ping", { token: "x".repeat(64) })).status).toBe(401);
    const crossApp = await call(base, "GET", "/internal/ping", {
      app: "other-app",
      token: internalAppToken(SECRET, "case-copilot"),
    });
    expect(crossApp.status).toBe(401);
    expect((await call(base, "GET", "/internal/ping", { headers: { origin: "https://evil.example" } })).status).toBe(401);
    expect((await call(base, "GET", "/internal/ping", { app: "ghost" })).status).toBe(401);
    const bare = await fetch(`${base}/internal/ping`);
    expect(bare.status).toBe(401);
  });
});

describe("internal api jobs", () => {
  it("runs a job and returns the output only on the job resource", async () => {
    const seen: { mode?: string; chatOnly?: boolean; prompt?: unknown; cwd?: string } = {};
    const base = await listen({
      runAgent: async (_c, cwd, chatOnly, args, _t, prompt) => {
        seen.cwd = cwd;
        seen.chatOnly = chatOnly;
        seen.prompt = prompt;
        seen.mode = args[args.indexOf("--mode") + 1];
        return { code: 0, stdout: "hello", stderr: "" };
      },
    });
    const created = await call(base, "POST", "/internal/agent/jobs", {
      body: { prompt: "analyze", mode: "plan", model: "m1" },
    });
    expect(created.status).toBe(202);
    expect(created.body.job.output).toBeUndefined();
    const job = await waitFor(base, created.body.jobId, "done");
    expect(job.output).toBe("hello");
    expect(job.model).toBe("m1");
    expect(seen).toMatchObject({ mode: "plan", chatOnly: false, cwd: path.resolve(dir) });
    expect(seen.prompt).toBe(`${BRIDGE_FILE_TAG_INSTRUCTION}${BRIDGE_AGENT_PROMPT_SEPARATOR}analyze`);
    const list = await call(base, "GET", "/internal/agent/jobs");
    expect(list.body.jobs[0].output).toBeUndefined();
  });

  it("records the job as a read-only chat session", async () => {
    const base = await listen({ runAgent: async () => ({ code: 0, stdout: "report", stderr: "" }) });
    const created = await call(base, "POST", "/internal/agent/jobs", {
      body: { prompt: "analyze case", title: "Case 1182943" },
    });
    await waitFor(base, created.body.jobId, "done");
    let found: any;
    for (let i = 0; i < 100 && !found; i++) {
      const { sessions } = await listChatSessions(config);
      found = sessions.find((s) => s.id === `api_internal_${created.body.jobId}` && s.messageCount === 2);
      if (!found) await new Promise((r) => setTimeout(r, 10));
    }
    expect(found).toMatchObject({ source: "api", title: "case-copilot: Case 1182943", readOnly: true });
  });

  it("reports an agent failure", async () => {
    const base = await listen({ runAgent: async () => ({ code: 2, stdout: "", stderr: "boom\n" }) });
    const created = await call(base, "POST", "/internal/agent/jobs", { body: { prompt: "x" } });
    const job = await waitFor(base, created.body.jobId, "failed");
    expect(job.error).toEqual({ code: "agent_failed", message: "boom" });
  });

  it("validates the request", async () => {
    const base = await listen();
    expect((await call(base, "POST", "/internal/agent/jobs", { body: { prompt: " " } })).status).toBe(400);
    expect((await call(base, "POST", "/internal/agent/jobs", { body: { prompt: "x", mode: "yolo" } })).status).toBe(400);
    const ws = await call(base, "POST", "/internal/agent/jobs", { body: { prompt: "x", workspace: "nope" } });
    expect(ws.status).toBe(404);
    const acct = await call(base, "POST", "/internal/agent/jobs", { body: { prompt: "x", account: "gone" } });
    expect(acct.status).toBe(409);
    const bad = await fetch(`${base}/internal/agent/jobs`, {
      method: "POST",
      headers: { authorization: `Bearer ${internalAppToken(SECRET, "case-copilot")}`, "x-bridge-app": "case-copilot" },
      body: "{",
    });
    expect(bad.status).toBe(400);
  });

  it("keeps jobs private to their app", async () => {
    const base = await listen({ runAgent: async () => ({ code: 0, stdout: "ok", stderr: "" }) });
    const created = await call(base, "POST", "/internal/agent/jobs", { body: { prompt: "x" } });
    const other = await call(base, "GET", `/internal/agent/jobs/${created.body.jobId}`, { app: "other-app" });
    expect(other.status).toBe(404);
    const otherCancel = await call(base, "DELETE", `/internal/agent/jobs/${created.body.jobId}`, { app: "other-app" });
    expect(otherCancel.status).toBe(404);
    expect((await call(base, "GET", "/internal/agent/jobs", { app: "other-app" })).body.jobs).toEqual([]);
  });

  it("cancels a running job", async () => {
    let started!: () => void;
    const running = new Promise<void>((resolve) => (started = resolve));
    const base = await listen({
      runAgent: (_c, _w, _o, _a, _t, _p, _d, signal) =>
        new Promise((_resolve, reject) => {
          started();
          signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    });
    const created = await call(base, "POST", "/internal/agent/jobs", { body: { prompt: "x" } });
    await running;
    const del = await call(base, "DELETE", `/internal/agent/jobs/${created.body.jobId}`);
    expect(del.body).toEqual({ cancelled: true });
    const job = await waitFor(base, created.body.jobId, "cancelled");
    expect(job.endedAt).toBeTypeOf("number");
    const again = await call(base, "DELETE", `/internal/agent/jobs/${created.body.jobId}`);
    expect(again.body).toEqual({ cancelled: false });
  });

  it("runs isolated jobs in a temp dir that is not the workspace", async () => {
    let cwd = "";
    let chatOnly = false;
    const base = await listen({
      runAgent: async (_c, workspaceDir, isolated) => {
        cwd = workspaceDir;
        chatOnly = isolated;
        return { code: 0, stdout: "ok", stderr: "" };
      },
    });
    const created = await call(base, "POST", "/internal/agent/jobs", { body: { prompt: "x", isolated: true } });
    await waitFor(base, created.body.jobId, "done");
    expect(chatOnly).toBe(true);
    expect(cwd).not.toBe(path.resolve(dir));
    expect(created.body.job.workspaceId).toBeUndefined();
  });

  it("streams status and done events", async () => {
    const base = await listen({ runAgent: async () => ({ code: 0, stdout: "streamed", stderr: "" }) });
    const created = await call(base, "POST", "/internal/agent/jobs", { body: { prompt: "x" } });
    const res = await fetch(`${base}/internal/agent/jobs/${created.body.jobId}/events`, {
      headers: { authorization: `Bearer ${internalAppToken(SECRET, "case-copilot")}`, "x-bridge-app": "case-copilot" },
    });
    const text = await res.text();
    expect(text).toContain("event: done");
    expect(text).toContain('"output":"streamed"');
  });
});

describe("internal api tools", () => {
  it("lists MCP servers and skills and rejects an unknown account", async () => {
    const base = await listen();
    const ok = await call(base, "GET", "/internal/agent/tools");
    expect(ok.status).toBe(200);
    expect(Array.isArray(ok.body.skills)).toBe(true);
    for (const m of ok.body.mcp) {
      expect(m).toEqual({ name: expect.any(String), status: expect.any(String), enabled: expect.any(Boolean) });
    }
    const unknown = await call(base, "GET", "/internal/agent/tools?account=nope");
    expect(unknown.status).toBe(409);
    expect(unknown.body.error.code).toBe("account_unavailable");
  });
});

describe("internal api mcp", () => {
  const fake = fileURLToPath(new URL("./__tests__/fake-mcp-stdio-server.mjs", import.meta.url));
  let savedHome: string | undefined;

  beforeEach(() => {
    savedHome = process.env.HOME;
    process.env.HOME = dir;
    fs.mkdirSync(path.join(dir, "cfg"));
    config.configDirs = [path.join(dir, "cfg")];
    fs.writeFileSync(
      path.join(dir, "cfg", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          local: { command: process.execPath, args: [fake] },
          off: { command: process.execPath, args: [fake] },
          oauth: { url: "https://mcp.example/oauth" },
        },
      }),
    );
    fs.mkdirSync(path.join(dir, "state"), { recursive: true });
    fs.writeFileSync(path.join(dir, "state", "tools-state.json"), JSON.stringify({ version: 1, disabledMcps: ["off"] }));
  });

  afterEach(() => {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
  });

  it("lists only servers an app can call directly", async () => {
    const base = await listen();
    const res = await call(base, "GET", "/internal/mcp/servers");
    expect(res.status).toBe(200);
    expect(res.body.servers).toEqual([{ name: "local", transport: "stdio", status: "unknown" }]);
  });

  it("lists tools and calls one without a model", async () => {
    const base = await listen();
    const tools = await call(base, "GET", "/internal/mcp/servers/local/tools");
    expect(tools.status).toBe(200);
    expect(tools.body.tools.map((t: { name: string }) => t.name)).toContain("echo");

    const result = await call(base, "POST", "/internal/mcp/servers/local/tools/echo", {
      body: { arguments: { text: "hi" } },
    });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ content: [{ type: "text", text: "hi" }], isError: false });

    const failed = await call(base, "POST", "/internal/mcp/servers/local/tools/boom", { body: {} });
    expect(failed.body.isError).toBe(true);
  });

  it("hides disabled and OAuth servers behind the same 404", async () => {
    const base = await listen();
    for (const name of ["off", "oauth", "ghost"]) {
      const tools = await call(base, "GET", `/internal/mcp/servers/${name}/tools`);
      expect(tools.status).toBe(404);
      expect(tools.body.error.code).toBe("server_not_found");
      const invoked = await call(base, "POST", `/internal/mcp/servers/${name}/tools/echo`, { body: {} });
      expect(invoked.status).toBe(404);
      expect(invoked.body.error.code).toBe("server_not_found");
    }
  });

  it("validates the call and reports unknown tools and timeouts", async () => {
    const base = await listen();
    const url = "/internal/mcp/servers/local/tools";
    expect((await call(base, "POST", `${url}/echo`, { body: { arguments: [] } })).status).toBe(400);
    expect((await call(base, "POST", `${url}/echo`, { body: { timeoutMs: "x" } })).status).toBe(400);
    const missing = await call(base, "POST", `${url}/nope`, { body: {} });
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe("tool_not_found");
    const slow = await call(base, "POST", `${url}/slow`, { body: { arguments: { ms: 5000 }, timeoutMs: 1000 } });
    expect(slow.status).toBe(504);
    expect(slow.body.error.code).toBe("timeout");
  });

  it("requires app credentials", async () => {
    const base = await listen();
    expect((await call(base, "GET", "/internal/mcp/servers", { token: "x".repeat(64) })).status).toBe(401);
    expect((await call(base, "POST", "/internal/mcp/servers/local/tools/echo", { token: "x".repeat(64), body: {} })).status).toBe(401);
  });
});

describe("internal api workspaces", () => {
  it("creates a named workspace once and finds it again", async () => {
    const base = await listen({ runAgent: async () => ({ code: 0, stdout: "ok", stderr: "" }) });
    const first = await call(base, "POST", "/internal/workspaces/ensure", { body: { name: "cases" } });
    expect(first.status).toBe(201);
    const second = await call(base, "POST", "/internal/workspaces/ensure", { body: { name: "CASES" } });
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({ id: first.body.id, created: false });
    const created = await call(base, "POST", "/internal/agent/jobs", { body: { prompt: "x", workspace: "cases" } });
    expect(created.body.job.workspaceId).toBe(first.body.id);
  });

  it("lists every workspace with path and settings, Default included", async () => {
    const base = await listen();
    const made = await call(base, "POST", "/internal/workspaces/ensure", { body: { name: "cases" } });
    const { status, body } = await call(base, "GET", "/internal/workspaces");
    expect(status).toBe(200);
    const def = body.workspaces.find((w: any) => w.isDefault);
    expect(def).toMatchObject({ id: "default", path: dir, archived: false, isApiWorkspace: true, hasAgentsMd: false });
    const row = body.workspaces.find((w: any) => w.id === made.body.id);
    expect(row).toMatchObject({ name: "cases", isDefault: false, isApiWorkspace: false, hasAgentsMd: false, reviewer: null });
    expect(path.isAbsolute(row.path)).toBe(true);
    expect(row.path.endsWith(made.body.id)).toBe(true);
    expect(row.agentsMd).toBeUndefined();
  });

  it("returns one workspace by id or name with its AGENTS.md", async () => {
    const base = await listen();
    const made = await call(base, "POST", "/internal/workspaces/ensure", { body: { name: "cases" } });
    const empty = await call(base, "GET", `/internal/workspaces/${made.body.id}`);
    expect(empty.body.workspace.agentsMd).toEqual({ exists: false, content: null });
    fs.writeFileSync(path.join(empty.body.workspace.path, "AGENTS.md"), "# rules\n");
    const byName = await call(base, "GET", "/internal/workspaces/cases");
    expect(byName.status).toBe(200);
    expect(byName.body.workspace).toMatchObject({ id: made.body.id, hasAgentsMd: true });
    expect(byName.body.workspace.agentsMd).toEqual({ exists: true, content: "# rules\n" });
    const def = await call(base, "GET", "/internal/workspaces/default");
    expect(def.body.workspace).toMatchObject({ isDefault: true, path: dir });
  });

  it("answers 404 for an unknown workspace and keeps writes out of the internal API", async () => {
    const base = await listen();
    const missing = await call(base, "GET", "/internal/workspaces/nope");
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe("workspace_not_found");
    expect((await call(base, "DELETE", "/internal/workspaces/default")).status).toBe(404);
    expect((await call(base, "PATCH", "/internal/workspaces/default", { body: { name: "x" } })).status).toBe(404);
  });
});

describe("internal api startup", () => {
  it("binds loopback, persists a private secret and hands apps their own token", async () => {
    expect(internalApiEnvFor("case-copilot")).toEqual({});
    const handle = await startInternalApi(config);
    const env = internalApiEnvFor("case-copilot");
    expect(env.BRIDGE_INTERNAL_URL).toBe(`http://127.0.0.1:${handle.port}`);
    expect(env.BRIDGE_APP_NAME).toBe("case-copilot");
    expect(env.BRIDGE_INTERNAL_TOKEN).not.toBe(internalApiEnvFor("other-app").BRIDGE_INTERNAL_TOKEN);

    const stateFile = path.join(dir, "state", "internal-api.json");
    expect(fs.statSync(stateFile).mode & 0o777).toBe(0o600);
    const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    expect(state.port).toBe(handle.port);

    const res = await fetch(`${env.BRIDGE_INTERNAL_URL}/internal/ping`, {
      headers: { authorization: `Bearer ${env.BRIDGE_INTERNAL_TOKEN}`, "x-bridge-app": "case-copilot" },
    });
    expect(res.status).toBe(200);

    await stopInternalApi();
    const again = await startInternalApi(config);
    expect(internalApiEnvFor("case-copilot").BRIDGE_INTERNAL_TOKEN).toBe(env.BRIDGE_INTERNAL_TOKEN);
    expect(again.port).toBeGreaterThan(0);
  });
});
