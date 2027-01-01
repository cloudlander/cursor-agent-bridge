import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";

import { allowedAccountConfigDirs, resolveAllowedAccountConfigDir } from "./account-config-dir.js";
import {
  acquireAccountSlot,
  getNextAccountConfigDir,
  isProviderBusy,
  reportRequestEnd,
  reportRequestError,
  reportRequestSuccess,
} from "./account-pool.js";
import { buildAgentFixedArgs } from "./agent-cmd-args.js";
import { runAgentSync, type AgentRunResult } from "./agent-runner.js";
import { BRIDGE_AGENT_PROMPT_SEPARATOR, BRIDGE_FILE_TAG_INSTRUCTION } from "./bridge-context-preamble.js";
import { recordApiSession } from "./chat-store.js";
import { isCatalogAppName, readCatalogEntry } from "./app-catalog.js";
import type { BridgeConfig } from "./config.js";
import { appsDirOf } from "./dynamic-apps.js";
import type { CursorExecutionMode } from "./execution-mode.js";
import { BodyTooLargeError, json, readBodyLimited, writeSseHeaders } from "./http.js";
import {
  callServerTool,
  closeAllMcpConnections,
  listDirectCallableServers,
  listServerTools,
  McpDirectError,
} from "./mcp-direct.js";
import { providerIdForConfigDir, getProvider } from "./providers/registry.js";
import { deleteSkill, getToolsSnapshot, readSkill, saveSkill } from "./tools-manager.js";
import { ApiError } from "./plugins/store.js";
import { resolveWorkspace } from "./workspace.js";
import {
  AGENTS_MD_NAME,
  createWorkspace,
  getApiWorkspaceId,
  listWorkspaces,
  readWorkspaceAgentsMd,
  sessionsStateDir,
  workspaceAgentDir,
  type WorkspaceRecord,
} from "./workspaces.js";

/**
 * Loopback-only API for apps deployed on this bridge. It listens on its own
 * 127.0.0.1 port, never on the public listener, so the CAI gateway and the
 * `/apps/{name}/` proxy cannot reach it. Each registered app gets a token
 * derived from a bridge secret; the supervisor hands it to the app through its
 * environment (`BRIDGE_INTERNAL_URL`, `BRIDGE_INTERNAL_TOKEN`, `BRIDGE_APP_NAME`).
 */

const STATE_FILE = "internal-api.json";
const BODY_MAX_CHARS = 2_000_000;
const OUTPUT_MAX_CHARS = 4_000_000;
const JOB_RETENTION_MS = 30 * 60_000;
const MIN_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 2 * 60 * 60_000;
const SSE_PING_MS = 15_000;
const JOB_PATH = /^\/internal\/agent\/jobs\/([A-Za-z0-9-]+)(\/events)?$/;
const SKILL_PATH = /^\/internal\/agent\/skills(?:\/([^/]+))?$/;
const MCP_TOOLS_PATH = /^\/internal\/mcp\/servers\/([^/]+)\/tools(?:\/([^/]+))?$/;
const WORKSPACE_PATH = /^\/internal\/workspaces\/([^/]+)$/;
const MODES: readonly CursorExecutionMode[] = ["agent", "ask", "plan"];

export type InternalJobStatus = "queued" | "running" | "done" | "failed" | "cancelled";

export type InternalJob = {
  id: string;
  app: string;
  status: InternalJobStatus;
  mode: CursorExecutionMode;
  model: string;
  /** Account directory name only; the full path stays inside the bridge. */
  account?: string;
  workspaceId?: string;
  isolated: boolean;
  queuePosition?: number;
  createdAt: number;
  startedAt?: number;
  endedAt?: number;
  output?: string;
  outputTruncated?: true;
  error?: { code: string; message: string };
};

type JobEntry = {
  job: InternalJob;
  abort: AbortController;
  listeners: Set<(job: InternalJob) => void>;
};

type RunAgent = (...args: Parameters<typeof runAgentSync>) => Promise<AgentRunResult>;

export type InternalApiDeps = { runAgent?: RunAgent };

type InternalState = { secret: string; port: number };

type Running = {
  server: http.Server;
  port: number;
  secret: string;
  config: BridgeConfig;
};

let running: Running | undefined;
const jobs = new Map<string, JobEntry>();

function statePath(config: BridgeConfig): string {
  return path.join(sessionsStateDir(config), STATE_FILE);
}

function loadState(config: BridgeConfig): InternalState {
  try {
    const raw = JSON.parse(fs.readFileSync(statePath(config), "utf8")) as Partial<InternalState>;
    if (typeof raw.secret === "string" && raw.secret.length >= 32) {
      const port = typeof raw.port === "number" && Number.isInteger(raw.port) ? raw.port : 0;
      return { secret: raw.secret, port };
    }
  } catch {
    /* first start or unreadable: make a new secret */
  }
  return { secret: crypto.randomBytes(32).toString("hex"), port: 0 };
}

function saveState(config: BridgeConfig, state: InternalState): void {
  const file = statePath(config);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function internalAppToken(secret: string, appName: string): string {
  return crypto.createHmac("sha256", secret).update(`bridge-app:${appName}`).digest("hex");
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

/** Env a launched app receives; empty until the internal listener is up. */
export function internalApiEnvFor(appName: string): Record<string, string> {
  if (!running || !isCatalogAppName(appName)) return {};
  return {
    BRIDGE_INTERNAL_URL: `http://127.0.0.1:${running.port}`,
    BRIDGE_INTERNAL_TOKEN: internalAppToken(running.secret, appName),
    BRIDGE_APP_NAME: appName,
    BRIDGE_URL: `http://127.0.0.1:${running.config.port}`,
  };
}

function fail(res: http.ServerResponse, status: number, code: string, message: string): void {
  json(res, status, { error: { code, message } });
}

function publicJob(job: InternalJob, withOutput: boolean): InternalJob {
  if (withOutput) return { ...job };
  const { output: _output, ...rest } = job;
  return rest;
}

function prune(now = Date.now()): void {
  for (const [id, { job }] of jobs) {
    if (job.endedAt !== undefined && now - job.endedAt > JOB_RETENTION_MS) jobs.delete(id);
  }
}

function emit(entry: JobEntry): void {
  for (const listener of entry.listeners) listener(entry.job);
}

function isTerminal(status: InternalJobStatus): boolean {
  return status === "done" || status === "failed" || status === "cancelled";
}

async function findWorkspace(config: BridgeConfig, wanted: string): Promise<WorkspaceRecord | undefined> {
  const records = await listWorkspaces(config);
  const byId = records.find((row) => row.id === wanted);
  if (byId) return byId;
  const lower = wanted.toLowerCase();
  const byName = records.filter((row) => row.name.toLowerCase() === lower);
  return byName.length === 1 ? byName[0] : undefined;
}

/** Read-only view of a workspace; AGENTS.md content is only returned by the single-workspace route. */
async function describeWorkspace(config: BridgeConfig, row: WorkspaceRecord, apiWorkspaceId: string) {
  let dir: string | null = null;
  let hasAgentsMd = false;
  try {
    dir = (await workspaceAgentDir(config, row.id)).dir;
    hasAgentsMd = fs.statSync(path.join(dir, AGENTS_MD_NAME)).isFile();
  } catch {
    // Missing directory or file: report what is known.
  }
  return {
    id: row.id,
    name: row.name,
    path: dir,
    isDefault: row.isDefault,
    archived: row.archived === true,
    isApiWorkspace: row.id === apiWorkspaceId,
    createdAt: row.createdAt,
    hasAgentsMd,
    reviewer: row.reviewer ?? null,
  };
}

async function readAgentsMdInfo(config: BridgeConfig, id: string): Promise<{ exists: boolean; content: string | null; error?: string }> {
  try {
    const { exists, content } = await readWorkspaceAgentsMd(config, id);
    return { exists, content: exists ? content : null };
  } catch (error) {
    // Symlinked or oversized AGENTS.md: the file is there but is not served.
    return { exists: true, content: null, error: error instanceof Error ? error.message : String(error) };
  }
}

/** An allowed account by full path or by its directory name. */
function resolveAccountDir(config: BridgeConfig, wanted: string): string | undefined {
  return (
    resolveAllowedAccountConfigDir(config, wanted) ??
    allowedAccountConfigDirs(config).find((dir) => path.basename(dir) === wanted)
  );
}

type JobRequest = {
  prompt: string;
  mode: CursorExecutionMode;
  model: string;
  configDir?: string;
  workspaceId?: string;
  isolated: boolean;
  timeoutMs: number;
  /** Sidebar title for the session this job is recorded as. */
  title?: string;
};

class RequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

async function parseJobRequest(config: BridgeConfig, body: Record<string, unknown>): Promise<JobRequest> {
  const prompt = typeof body.prompt === "string" ? body.prompt : "";
  if (!prompt.trim()) throw new RequestError(400, "invalid_request", "prompt required");

  const mode = body.mode === undefined ? "agent" : body.mode;
  if (typeof mode !== "string" || !MODES.includes(mode as CursorExecutionMode)) {
    throw new RequestError(400, "invalid_request", "mode must be agent, ask or plan");
  }

  const isolated = body.isolated === true;
  let workspaceId: string | undefined;
  if (!isolated) {
    const wanted = typeof body.workspace === "string" ? body.workspace.trim() : "";
    if (wanted) {
      const record = await findWorkspace(config, wanted);
      if (!record) throw new RequestError(404, "invalid_workspace", "Workspace not found; check its id or unique name");
      workspaceId = record.id;
    } else {
      workspaceId = await getApiWorkspaceId(config);
    }
  }

  let configDir: string | undefined;
  const account = typeof body.account === "string" ? body.account.trim() : "";
  if (account) {
    configDir = resolveAccountDir(config, account);
    if (!configDir) throw new RequestError(409, "account_unavailable", "Account is unknown or disabled");
  } else if (config.configDirs && config.configDirs.length > 0) {
    if (isProviderBusy("cursor")) {
      throw new RequestError(429, "account_busy", "All accounts are at their concurrency limit; retry later");
    }
    configDir = getNextAccountConfigDir("cursor");
  }

  const providerId = providerIdForConfigDir(configDir);
  if (!getProvider(providerId).modes.includes(mode as CursorExecutionMode)) {
    throw new RequestError(400, "unsupported_mode", `${providerId} does not support ${mode} mode`);
  }

  const rawModel = typeof body.model === "string" && body.model.trim() ? body.model.trim() : config.defaultModel;
  const model = providerId === "claude" ? rawModel.replace(/^claude\//i, "") || "default" : rawModel;

  const rawTimeout = typeof body.timeoutMs === "number" && Number.isFinite(body.timeoutMs) ? body.timeoutMs : config.timeoutMs;
  const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.round(rawTimeout)));

  const title = typeof body.title === "string" ? body.title.trim().slice(0, 200) : "";

  return {
    prompt,
    ...(title ? { title } : {}),
    mode: mode as CursorExecutionMode,
    model,
    configDir,
    workspaceId,
    isolated,
    timeoutMs,
  };
}

function startJob(
  config: BridgeConfig,
  app: string,
  request: JobRequest,
  deps: InternalApiDeps,
): InternalJob {
  const abort = new AbortController();
  const job: InternalJob = {
    id: crypto.randomUUID(),
    app,
    status: "queued",
    mode: request.mode,
    model: request.model,
    ...(request.configDir ? { account: path.basename(request.configDir) } : {}),
    ...(request.workspaceId ? { workspaceId: request.workspaceId } : {}),
    isolated: request.isolated,
    createdAt: Date.now(),
  };
  const entry: JobEntry = { job, abort, listeners: new Set() };
  jobs.set(job.id, entry);

  const finish = (patch: Partial<InternalJob>) => {
    if (isTerminal(job.status)) return;
    delete job.queuePosition;
    Object.assign(job, patch, { endedAt: Date.now() });
    emit(entry);
  };

  void (async () => {
    const runAgent = deps.runAgent ?? runAgentSync;
    let slot = false;
    let recordSession: ((assistantText: string) => void) | undefined;
    const startedAt = Date.now();
    try {
      slot = await acquireAccountSlot(request.configDir, abort.signal, (position) => {
        if (job.status !== "queued") return;
        job.queuePosition = position;
        emit(entry);
      });
      if (!slot || abort.signal.aborted) {
        finish({ status: "cancelled" });
        return;
      }
      delete job.queuePosition;
      job.status = "running";
      job.startedAt = Date.now();
      emit(entry);

      let workspaceDir: string;
      let tempDir: string | undefined;
      if (request.isolated) {
        const ws = resolveWorkspace(config, undefined, true);
        workspaceDir = ws.workspaceDir;
        tempDir = ws.tempDir;
      } else {
        workspaceDir = (await workspaceAgentDir(config, request.workspaceId!)).dir;
      }

      // Show the run in the chat sidebar (read-only API session, like /v1 calls).
      // Recorded now so a running job is visible, and again in `finally` with the result.
      const sessionBase = {
        api: "chat" as const,
        apiPath: "/internal/agent/jobs",
        model: request.model,
        mode: request.mode,
        provider: providerIdForConfigDir(request.configDir),
        messages: [{ role: "user", content: request.prompt }],
        sessionId: `api_internal_${job.id}`,
        cwd: workspaceDir,
        title: `${app}: ${request.title ?? "agent job"}`,
      };
      recordSession = (assistantText) =>
        void recordApiSession(config, { ...sessionBase, assistantText }).catch(() => undefined);
      recordSession("");

      const runConfig = { ...config, timeoutMs: request.timeoutMs };
      const cmdArgs = buildAgentFixedArgs(runConfig, workspaceDir, request.model, false, request.mode, request.isolated);
      const out = await runAgent(
        runConfig,
        workspaceDir,
        request.isolated,
        cmdArgs,
        tempDir,
        config.contextPreamble
          ? `${BRIDGE_FILE_TAG_INSTRUCTION}${BRIDGE_AGENT_PROMPT_SEPARATOR}${request.prompt}`
          : request.prompt,
        request.configDir,
        abort.signal,
      );
      if (abort.signal.aborted) {
        finish({ status: "cancelled" });
        return;
      }
      if (out.code !== 0) {
        reportRequestError(request.configDir, Date.now() - startedAt);
        finish({
          status: "failed",
          error: {
            code: "agent_failed",
            message: out.stderr.trim().split("\n").slice(-3).join("\n") || `Agent exited with code ${out.code}`,
          },
        });
        return;
      }
      reportRequestSuccess(request.configDir, Date.now() - startedAt);
      const truncated = out.stdout.length > OUTPUT_MAX_CHARS;
      finish({
        status: "done",
        output: truncated ? out.stdout.slice(0, OUTPUT_MAX_CHARS) : out.stdout,
        ...(truncated ? { outputTruncated: true as const } : {}),
      });
    } catch (error) {
      if (abort.signal.aborted) {
        finish({ status: "cancelled" });
      } else {
        reportRequestError(request.configDir, Date.now() - startedAt);
        finish({
          status: "failed",
          error: { code: "agent_failed", message: error instanceof Error ? error.message : "Agent run failed" },
        });
      }
    } finally {
      if (slot) reportRequestEnd(request.configDir);
      if (recordSession) {
        recordSession(
          job.status === "done"
            ? (job.output ?? "")
            : job.status === "failed"
              ? `Job failed: ${job.error?.message ?? "unknown error"}`
              : "Job cancelled.",
        );
      }
    }
  })();

  return job;
}

function cancelJob(entry: JobEntry): boolean {
  if (isTerminal(entry.job.status)) return false;
  entry.abort.abort();
  // A queued job leaves the queue on abort; a running one is stopped by the runner.
  entry.job.status = "cancelled";
  entry.job.endedAt = Date.now();
  delete entry.job.queuePosition;
  emit(entry);
  return true;
}

function streamEvents(req: http.IncomingMessage, res: http.ServerResponse, entry: JobEntry): void {
  writeSseHeaders(res);
  const send = (job: InternalJob) => {
    const done = isTerminal(job.status);
    res.write(`event: ${done ? "done" : "status"}\ndata: ${JSON.stringify(publicJob(job, done))}\n\n`);
    if (done) res.end();
  };
  send(entry.job);
  if (res.writableEnded) return;
  entry.listeners.add(send);
  const ping = setInterval(() => res.write(": ping\n\n"), SSE_PING_MS);
  ping.unref?.();
  req.on("close", () => {
    clearInterval(ping);
    entry.listeners.delete(send);
  });
}

function authenticate(req: http.IncomingMessage, secret: string, config: BridgeConfig): string | undefined {
  // Browsers always send Origin on cross-site requests; apps are server processes.
  if (req.headers.origin) return undefined;
  const header = req.headers.authorization ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  const app = typeof req.headers["x-bridge-app"] === "string" ? req.headers["x-bridge-app"].trim() : "";
  if (!token || !app || !isCatalogAppName(app)) return undefined;
  if (!safeEqual(token, internalAppToken(secret, app))) return undefined;
  // Deleting the app's registration revokes its access.
  if (!readCatalogEntry(appsDirOf(config), app)) return undefined;
  return app;
}

export function createInternalApiHandler(
  config: BridgeConfig,
  secret: string,
  deps: InternalApiDeps = {},
): http.RequestListener {
  return (req, res) => {
    void (async () => {
      try {
        const app = authenticate(req, secret, config);
        if (!app) return fail(res, 401, "unauthorized", "Invalid or missing app credentials");
        const pathname = (req.url ?? "").split("?")[0] ?? "";
        prune();

        if (req.method === "GET" && pathname === "/internal/ping") {
          return json(res, 200, { ok: true, app });
        }

        if (req.method === "GET" && pathname === "/internal/agent/accounts") {
          const accounts = allowedAccountConfigDirs(config).map((dir) => ({
            id: path.basename(dir),
            provider: providerIdForConfigDir(dir),
          }));
          return json(res, 200, { accounts });
        }

        if (req.method === "GET" && pathname === "/internal/agent/tools") {
          const raw = new URL(req.url ?? "/", "http://internal").searchParams.get("account")?.trim() ?? "";
          const dir = raw ? resolveAccountDir(config, raw) : undefined;
          if (raw && !dir) return fail(res, 409, "account_unavailable", "Account is unknown or disabled");
          const snapshot = getToolsSnapshot(config, dir);
          return json(res, 200, {
            mcp: snapshot.mcp.map((m) => ({ name: m.name, status: m.status, enabled: m.enabled })),
            skills: snapshot.skills.map((sk) => ({ name: sk.name })),
          });
        }

        const skillMatch = SKILL_PATH.exec(pathname);
        if (skillMatch) {
          try {
            const skillName = skillMatch[1] ? decodeURIComponent(skillMatch[1]) : undefined;
            if (!skillName && req.method === "GET") {
              const snapshot = getToolsSnapshot(config);
              return json(res, 200, {
                skills: snapshot.skills.map((sk) => ({ name: sk.name, source: sk.source, editable: sk.editable })),
              });
            }
            if (skillName && req.method === "GET") {
              const skill = readSkill(skillName);
              return json(res, 200, { skill });
            }
            if (skillName && req.method === "PUT") {
              const body = await readJson(req, res);
              if (!body) return;
              if (typeof body.content !== "string") return fail(res, 400, "invalid_request", "content (string) required");
              saveSkill(
                config,
                skillName,
                body.content,
                typeof body.description === "string" ? body.description : undefined,
              );
              return json(res, 200, { ok: true, skills: getToolsSnapshot(config).skills });
            }
            if (skillName && req.method === "DELETE") {
              deleteSkill(config, skillName);
              return json(res, 200, { ok: true, skills: getToolsSnapshot(config).skills });
            }
          } catch (error) {
            if (error instanceof ApiError) return fail(res, error.status, "skill_error", error.message);
            throw error;
          }
        }

        if (req.method === "GET" && pathname === "/internal/mcp/servers") {
          return json(res, 200, {
            servers: listDirectCallableServers(config).map((s) => ({
              name: s.name,
              transport: s.transport,
              status: s.status,
            })),
          });
        }

        const mcpMatch = MCP_TOOLS_PATH.exec(pathname);
        // GET lists a server's tools; POST calls one.
        const mcpRoute =
          mcpMatch && (req.method === "GET" ? !mcpMatch[2] : req.method === "POST" ? !!mcpMatch[2] : false);
        if (mcpMatch && mcpRoute) {
          let server: string;
          let tool: string | undefined;
          try {
            server = decodeURIComponent(mcpMatch[1]!);
            tool = mcpMatch[2] ? decodeURIComponent(mcpMatch[2]) : undefined;
          } catch {
            return fail(res, 404, "server_not_found", "MCP server not found");
          }
          try {
            if (!tool) return json(res, 200, { tools: await listServerTools(config, server) });
            const body = await readJson(req, res);
            if (!body) return;
            if (body.arguments !== undefined && (!body.arguments || typeof body.arguments !== "object" || Array.isArray(body.arguments))) {
              return fail(res, 400, "invalid_request", "arguments must be an object");
            }
            if (body.timeoutMs !== undefined && (typeof body.timeoutMs !== "number" || !Number.isFinite(body.timeoutMs))) {
              return fail(res, 400, "invalid_request", "timeoutMs must be a number");
            }
            const abort = new AbortController();
            res.on("close", () => {
              if (!res.writableEnded) abort.abort();
            });
            const startedAt = Date.now();
            let outcome = "ok";
            try {
              const result = await callServerTool(
                config,
                server,
                tool,
                (body.arguments as Record<string, unknown> | undefined) ?? {},
                { timeoutMs: body.timeoutMs as number | undefined, signal: abort.signal },
              );
              if (result.isError) outcome = "tool_error";
              return json(res, 200, result);
            } catch (error) {
              outcome = error instanceof McpDirectError ? error.code : "error";
              throw error;
            } finally {
              // Only names and timing: arguments and results can hold secrets.
              console.error(`[internal-api] app=${app} mcp=${server}/${tool} result=${outcome} ms=${Date.now() - startedAt}`);
            }
          } catch (error) {
            if (error instanceof McpDirectError) return fail(res, error.status, error.code, error.message);
            throw error;
          }
        }

        if (req.method === "GET" && pathname === "/internal/workspaces") {
          const records = await listWorkspaces(config);
          const apiId = await getApiWorkspaceId(config);
          return json(res, 200, {
            workspaces: await Promise.all(records.map((row) => describeWorkspace(config, row, apiId))),
          });
        }

        const workspaceMatch = WORKSPACE_PATH.exec(pathname);
        if (req.method === "GET" && workspaceMatch && workspaceMatch[1] !== "ensure") {
          let wanted: string;
          try {
            wanted = decodeURIComponent(workspaceMatch[1]!);
          } catch {
            return fail(res, 400, "invalid_request", "Invalid workspace id");
          }
          const record = await findWorkspace(config, wanted);
          if (!record) return fail(res, 404, "workspace_not_found", "Workspace not found");
          const info = await describeWorkspace(config, record, await getApiWorkspaceId(config));
          return json(res, 200, { workspace: { ...info, agentsMd: await readAgentsMdInfo(config, record.id) } });
        }

        if (req.method === "POST" && pathname === "/internal/workspaces/ensure") {
          const body = await readJson(req, res);
          if (!body) return;
          const name = typeof body.name === "string" ? body.name.trim() : "";
          if (!name) return fail(res, 400, "invalid_request", "name required");
          const existing = await findWorkspace(config, name);
          if (existing) return json(res, 200, { id: existing.id, name: existing.name, created: false });
          try {
            const record = await createWorkspace(config, name);
            return json(res, 201, { id: record.id, name: record.name, created: true });
          } catch (error) {
            return fail(res, 400, "invalid_request", error instanceof Error ? error.message : "Invalid name");
          }
        }

        if (req.method === "POST" && pathname === "/internal/agent/jobs") {
          const body = await readJson(req, res);
          if (!body) return;
          let request: JobRequest;
          try {
            request = await parseJobRequest(config, body);
          } catch (error) {
            if (error instanceof RequestError) {
              return json(
                res,
                error.status,
                { error: { code: error.code, message: error.message } },
                error.status === 429 ? { "Retry-After": "5" } : undefined,
              );
            }
            throw error;
          }
          const job = startJob(config, app, request, deps);
          console.error(`[internal-api] app=${app} job=${job.id} mode=${job.mode} model=${job.model}`);
          return json(res, 202, { jobId: job.id, job: publicJob(job, false) });
        }

        if (req.method === "GET" && pathname === "/internal/agent/jobs") {
          const list = [...jobs.values()].filter((e) => e.job.app === app).map((e) => publicJob(e.job, false));
          return json(res, 200, { jobs: list });
        }

        const match = JOB_PATH.exec(pathname);
        if (match) {
          const entry = jobs.get(match[1]!);
          // Another app's job looks the same as a missing one.
          if (!entry || entry.job.app !== app) return fail(res, 404, "not_found", "Job not found");
          if (req.method === "GET" && match[2]) return streamEvents(req, res, entry);
          if (req.method === "GET" && !match[2]) return json(res, 200, { job: publicJob(entry.job, true) });
          if (req.method === "DELETE" && !match[2]) {
            return json(res, 200, { cancelled: cancelJob(entry) });
          }
        }

        return fail(res, 404, "not_found", "Unknown internal route");
      } catch (error) {
        if (res.headersSent) return;
        const message = error instanceof Error ? error.message : String(error);
        fail(res, 500, "internal_error", message);
      }
    })();
  };
}

async function readJson(req: http.IncomingMessage, res: http.ServerResponse): Promise<Record<string, unknown> | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readBodyLimited(req, BODY_MAX_CHARS));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    return parsed as Record<string, unknown>;
  } catch (error) {
    if (error instanceof BodyTooLargeError) fail(res, 413, "payload_too_large", "Request body too large");
    else fail(res, 400, "invalid_json", "Invalid JSON object");
    return undefined;
  }
}

export type InternalApiHandle = { port: number; close(): Promise<void> };

/**
 * Start the loopback listener once per process. It reuses the port of the
 * previous run when free, so apps that outlive a bridge restart keep a valid URL.
 */
export async function startInternalApi(
  config: BridgeConfig,
  deps: InternalApiDeps = {},
): Promise<InternalApiHandle> {
  if (running) return { port: running.port, close: stopInternalApi };
  const state = loadState(config);
  const server = http.createServer(createInternalApiHandler(config, state.secret, deps));
  const listen = (port: number) =>
    new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => reject(err);
      server.once("error", onError);
      server.listen(port, "127.0.0.1", () => {
        server.off("error", onError);
        resolve();
      });
    });
  try {
    await listen(state.port);
  } catch (error) {
    if (state.port === 0 || (error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
    await listen(0);
  }
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  saveState(config, { secret: state.secret, port });
  running = { server, port, secret: state.secret, config };
  console.error(`[internal-api] listening on 127.0.0.1:${port} (apps only)`);
  return { port, close: stopInternalApi };
}

export async function stopInternalApi(): Promise<void> {
  const current = running;
  running = undefined;
  for (const entry of jobs.values()) cancelJob(entry);
  jobs.clear();
  await closeAllMcpConnections();
  if (!current) return;
  await new Promise<void>((resolve) => {
    current.server.closeAllConnections?.();
    current.server.close(() => resolve());
  });
}
