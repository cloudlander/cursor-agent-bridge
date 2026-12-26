import { execSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import type { BridgeConfig } from "./config.js";
import { computeSessionStats, readLastLines } from "./session-log.js";
import {
  configDirsForAccountUsage,
  fetchCursorAccountSnapshot,
  type CursorAccountDashboardSnapshot,
} from "./cursor-account-snapshot.js";
import { chatApiMatches, handleChatApi } from "./chat-api.js";
import { handleReviewRunApi, reviewRunApiMatches } from "./review-api.js";
import { handleReviewApi, reviewApiMatches } from "./review-settings.js";
import { handleWorkspaceApi, workspaceApiMatches } from "./workspaces.js";
import { handleWorkspaceTemplatesApi, workspaceTemplatesApiMatches } from "./workspace-templates.js";
import { handlePluginApi, pluginApiMatches } from "./plugins/plugin-api.js";
import { handleToolsApi, toolsApiMatches } from "./tools-api.js";
import {
  claudeAccountApiMatches,
  handleClaudeAccountApi,
} from "./claude-account-api.js";
import {
  handleMcpOAuthCallback,
  mcpOAuthCallbackMatches,
} from "./plugins/mcp-oauth-callback.js";
import {
  handleWorkspaceFile,
  workspaceFileMatches,
} from "./workspace-file.js";
import { removeManagedAccount } from "./account-registry.js";
import { isAccountDisabled, setAccountDisabled } from "./account-disabled.js";
import {
  getAccountConcurrencyLimit,
  setAccountConcurrencyLimit,
} from "./account-concurrency.js";
import { drainAccountQueues, getAccountStats } from "./account-pool.js";
import {
  cancelAgentLoginSession,
  consumeAgentLoginSession,
  getAgentLoginSession,
  resolveAgentAuthStatus,
  startAgentLoginSession,
} from "./agent-login.js";
import {
  appsDirOf,
  dynamicAppsMatches,
  handleDynamicApps,
  listApps,
} from "./dynamic-apps.js";
import {
  handleUpstreamSyncApi,
  upstreamSyncApiMatches,
} from "./upstream-sync.js";
import { getBridgePublicContext } from "./bridge-request-context.js";
import { prepareBridgeHtml } from "./bridge-html.js";
import { handleConfigPatch, liveConfigInfo } from "./runtime-config.js";
import { publicPath } from "./http-public-path.js";
import {
  cacheControlForPublicStaticRel,
  ifNoneMatchSatisfied,
  weakEtagFromStat,
} from "./public-static-cache.js";
import { resolvePublicEndpointUrls } from "./plugins/public-origin.js";
import {
  handleTerminalApi,
  terminalApiMatches,
} from "./terminal-api.js";

const ACCOUNT_USAGE_CACHE_MS = 45_000;
let accountUsageCache:
  | { key: string; snapshot: CursorAccountDashboardSnapshot }
  | undefined;

const PLIST_LABEL = "com.cursor-api-proxy";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
};

function packageRoot(): string {
  const fromEnv = process.env.CURSOR_API_PROXY_ROOT?.trim();
  if (fromEnv) {
    return path.resolve(fromEnv);
  }
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
}

const START_TIME = Date.now();

function json(res: http.ServerResponse, status: number, body: unknown): void {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": buf.length,
    "cache-control": "no-store",
  });
  res.end(buf);
}

function notFound(res: http.ServerResponse): void {
  res.writeHead(404, { "content-type": "text/plain" });
  res.end("not found\n");
}

export function safeJoin(
  root: string,
  rel: string,
  pathApi: path.PlatformPath = path,
): string | null {
  const target = pathApi.join(root, rel);
  const fromRoot = pathApi.relative(root, target);
  if (
    fromRoot === ".." ||
    fromRoot.startsWith(`..${pathApi.sep}`) ||
    pathApi.isAbsolute(fromRoot)
  ) {
    return null;
  }
  return target;
}

function serveFile(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  filePath: string,
  staticRel = "",
): void {
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) return notFound(res);
    const ext = path.extname(filePath).toLowerCase();
    const mime = MIME[ext] ?? "application/octet-stream";
    const etag = weakEtagFromStat(stat);
    const headers: http.OutgoingHttpHeaders = {
      "content-type": mime,
      "content-length": stat.size,
      "cache-control": cacheControlForPublicStaticRel(staticRel),
      etag,
    };
    if (ifNoneMatchSatisfied(req.headers["if-none-match"], etag)) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
    res.writeHead(200, headers);
    fs.createReadStream(filePath).pipe(res);
  });
}

function serveBridgeHtml(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  filePath: string,
): void {
  const ctx = getBridgePublicContext(req);
  if (!ctx) return serveFile(req, res, filePath);
  fs.readFile(filePath, (err, data) => {
    if (err) return notFound(res);
    const body = prepareBridgeHtml(data.toString("utf8"), ctx);
    const buf = Buffer.from(body);
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "content-length": buf.length,
      "cache-control": "no-cache",
    });
    res.end(buf);
  });
}

function launchdLoadedSync(): boolean {
  try {
    const out = execSync("launchctl list 2>/dev/null", { encoding: "utf8" });
    return out.split("\n").some((l) => l.trim().endsWith(PLIST_LABEL));
  } catch {
    return false;
  }
}

function storagePaths(config: BridgeConfig) {
  const storageDir = path.dirname(config.sessionsLogPath);
  const pidFile = path.join(storageDir, "proxy.pid");
  const serviceLog = path.join(storageDir, "proxy.log");
  return { storageDir, pidFile, serviceLog };
}

/** Cloudera AI Application worker (app.sh + CDSW env), not macOS ~/.local/bin launcher. */
/** Shell fragment used for CAI in-process restart (keepalive respawns after SIGTERM). */
export function caiRestartKillCommand(pid: number): string {
  return `sleep 0.5 && kill -TERM ${pid} 2>/dev/null || true`;
}

export function isCaiDeployment(): boolean {
  const root = packageRoot();
  if (!fs.existsSync(path.join(root, "app.sh"))) return false;
  const env = process.env;
  return Boolean(
    env.CDSW_API_KEY?.trim() ||
      env.CDSW_APP_PORT?.trim() ||
      env.CDSW_PUBLIC_PORT?.trim() ||
      env.CDSW_READONLY_PORT?.trim(),
  );
}

function getStatus(
  config: BridgeConfig,
  version: string,
  cb: (s: Record<string, unknown>) => void,
  req?: http.IncomingMessage,
): void {
  const ctx = req ? getBridgePublicContext(req) : undefined;
  const mount = ctx?.mount ?? "";
  const root = packageRoot();
  const publicDir = path.join(root, "public");
  const docsDir = path.join(root, "docs");
  const { storageDir, pidFile, serviceLog } = storagePaths(config);

  let pid: number | null = null;
  try {
    const raw = fs.readFileSync(pidFile, "utf8").trim();
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) pid = n;
  } catch {
    /* no pid file */
  }

  let running = pid === process.pid;
  if (!running && pid) {
    try {
      process.kill(pid, 0);
      running = true;
    } catch {
      running = false;
    }
  }

  const ownPidIsCurrent = pid === process.pid;
  if (!ownPidIsCurrent) {
    try {
      fs.mkdirSync(storageDir, { recursive: true });
      fs.writeFileSync(pidFile, String(process.pid));
      pid = process.pid;
      running = true;
    } catch {
      /* ignore */
    }
  }

  const home = process.env.HOME ?? process.env.USERPROFILE ?? "";
  const plistPath = path.join(home, "Library/LaunchAgents", `${PLIST_LABEL}.plist`);
  const launchdLoaded = process.platform === "darwin" ? launchdLoadedSync() : false;

  const env = process.env;
  const publicEndpoints = req
    ? resolvePublicEndpointUrls(req, config)
    : undefined;
  cb({
    running,
    pid,
    port: config.port,
    host: config.host,
    version,
    publicOpenAiApiBase: publicEndpoints?.openAiApiBase,
    publicCursorApiBase: publicEndpoints?.cursorApiBase,
    uptimeSeconds: Math.floor((Date.now() - START_TIME) / 1000),
    launchdLoaded,
    plistPath,
    packageRoot: root,
    publicDir,
    docsDir,
    storageDir,
    sessionsLogPath: config.sessionsLogPath,
    appsDir: appsDirOf(config),
    deployedApps: listApps(appsDirOf(config)).map((a) => ({
      ...a,
      url: publicPath(a.url, mount, config.appSegment),
      shortUrl: publicPath(a.shortUrl, mount, config.appSegment),
    })),
    serviceLog,
    pidFile,
    apiKeyConfigured: Boolean(env.CURSOR_API_KEY ?? env.CURSOR_AUTH_TOKEN),
    bridgeApiKeyRequired: Boolean(config.requiredKey),
    /** Plugins UI and `/api/plugins/*` never require a bridge API key. */
    pluginsRequireBridgeKey: false,
    node: process.version,
    platform: `${process.platform} ${process.arch}`,
    startedAt: new Date(START_TIME).toISOString(),
  });
}

function sanitizedBridgeConfig(
  config: BridgeConfig,
  _req?: http.IncomingMessage,
): Record<string, unknown> {
  return {
    agentBin: config.agentBin,
    useAcp: config.useAcp,
    host: config.host,
    port: config.port,
    defaultModel: config.defaultModel,
    mode: config.mode,
    force: config.force,
    approveMcps: config.approveMcps,
    strictModel: config.strictModel,
    workspace: config.workspace,
    timeoutMs: config.timeoutMs,
    sessionsLogPath: config.sessionsLogPath,
    chatOnlyWorkspace: config.chatOnlyWorkspace,
    verbose: config.verbose,
    maxMode: config.maxMode,
    requiredKey: Boolean(config.requiredKey),
    tlsEnabled: Boolean(config.tlsCertPath && config.tlsKeyPath),
    configDirsCount: config.configDirs.length,
    multiPort: config.multiPort,
    contextPreamble: config.contextPreamble,
    bridgePackageVersion: config.bridgePackageVersion,
    contextExtraConfigured: Boolean(config.contextExtra),
    ...liveConfigInfo(config),
  };
}

function runControl(
  action: string,
  config: BridgeConfig,
  cb: (err: Error | null, result?: { ok: boolean; action: string; scheduled: boolean }) => void,
): void {
  const allowed = ["start", "stop", "restart", "enable", "disable"];
  if (!allowed.includes(action)) {
    return cb(new Error(`invalid action: ${action}`));
  }
  const { serviceLog } = storagePaths(config);
  try {
    fs.mkdirSync(path.dirname(serviceLog), { recursive: true });
  } catch {
    /* ignore */
  }

  let shellCmd: string;
  if (action === "restart" && isCaiDeployment()) {
    // app.sh stop requires /healthz; exit directly so app.py keepalive restarts the CLI.
    shellCmd = caiRestartKillCommand(process.pid);
  } else if (action === "stop" && isCaiDeployment()) {
    const appSh = path.join(packageRoot(), "app.sh");
    if (!fs.existsSync(appSh)) {
      return cb(new Error(`CAI app.sh not found at ${appSh}`));
    }
    shellCmd = `sleep 0.4 && bash '${appSh.replace(/'/g, "'\\''")}' stop >> '${serviceLog.replace(/'/g, "'\\''")}' 2>&1`;
  } else {
    const home = process.env.HOME ?? process.env.USERPROFILE ?? "";
    const cliPath = path.join(home, ".local", "bin", "cursor-api-proxy");
    if (!fs.existsSync(cliPath)) {
      return cb(new Error(`CLI not found at ${cliPath} (see docs/WIKI.md)`));
    }
    shellCmd = `sleep 0.4 && '${cliPath.replace(/'/g, "'\\''")}' ${action} >> '${serviceLog.replace(/'/g, "'\\''")}' 2>&1`;
  }

  const child = spawn("sh", ["-c", shellCmd], {
    detached: true,
    stdio: "ignore",
    cwd: packageRoot(),
    env: process.env,
  });
  child.unref();
  cb(null, { ok: true, action, scheduled: true });
}

function parseQuery(url: string): Record<string, string> {
  const i = url.indexOf("?");
  const out: Record<string, string> = {};
  if (i < 0) return out;
  for (const kv of url.slice(i + 1).split("&")) {
    const [k, v = ""] = kv.split("=");
    if (k) out[decodeURIComponent(k)] = decodeURIComponent(v);
  }
  return out;
}

export type AdminDashboardOpts = {
  version: string;
  config: BridgeConfig;
};

export function adminDashboardMatches(
  req: http.IncomingMessage,
  config?: BridgeConfig,
): boolean {
  const url = req.url ?? "";
  const pathname = url.split("?")[0] ?? "";
  if (
    req.method === "GET" &&
    (pathname === "/" ||
      pathname === "/wiki" ||
      pathname === "/chat" ||
      pathname === "/plugins")
  )
    return true;
  if (dynamicAppsMatches(req, config)) return true;
  if (mcpOAuthCallbackMatches(req)) return true;
  if (pluginApiMatches(req)) return true;
  if (req.method === "GET" && pathname.startsWith("/static/")) return true;
  if (workspaceFileMatches(req)) return true;
  if (req.method === "GET" && pathname.startsWith("/api/")) return true;
  if (req.method === "POST" && pathname === "/api/control") return true;
  if (req.method === "PATCH" && pathname === "/api/config") return true;
  if (req.method === "POST" && pathname === "/api/log/clear") return true;
  if (req.method === "POST" && pathname === "/api/agent/chat") return true;
  if (reviewRunApiMatches(req)) return true;
  if (req.method === "GET" && pathname === "/api/agent-auth") return true;
  if (req.method === "GET" && pathname === "/api/agent-login/status") return true;
  if (req.method === "POST" && pathname === "/api/agent-login") return true;
  if (req.method === "POST" && pathname === "/api/agent-login/cancel") return true;
  if (req.method === "DELETE" && pathname === "/api/cursor-account") return true;
  if (req.method === "POST" && pathname === "/api/cursor-account/disabled") return true;
  if (req.method === "POST" && pathname === "/api/cursor-account/concurrency") return true;
  if (req.method === "POST" && pathname === "/api/apps/deploy") return true;
  if (upstreamSyncApiMatches(req)) return true;
  if (workspaceApiMatches(req)) return true;
  if (workspaceTemplatesApiMatches(req)) return true;
  if (toolsApiMatches(req)) return true;
  if (claudeAccountApiMatches(req)) return true;
  if (chatApiMatches(req)) return true;
  if (terminalApiMatches(req)) return true;
  return false;
}

export function handleAdminDashboard(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  opts: AdminDashboardOpts,
): void {
  const { config, version } = opts;
  const root = packageRoot();
  const publicDir = path.join(root, "public");
  const wikiFile = path.join(root, "docs", "WIKI.md");
  const url = req.url ?? "/";
  const pathname = url.split("?")[0] ?? "/";
  const q = parseQuery(url);
  const protocol =
    config.tlsCertPath && config.tlsKeyPath ? "https" : "http";
  const reqUrl = new URL(url, `${protocol}://${req.headers.host || "localhost"}`);

  if (mcpOAuthCallbackMatches(req)) {
    handleMcpOAuthCallback(req, res, reqUrl);
    return;
  }

  if (req.method === "GET" && pathname === "/") {
    return serveBridgeHtml(req, res, path.join(publicDir, "index.html"));
  }
  if (req.method === "GET" && pathname === "/wiki") {
    return serveBridgeHtml(req, res, path.join(publicDir, "wiki.html"));
  }
  if (req.method === "GET" && pathname === "/chat") {
    return serveBridgeHtml(req, res, path.join(publicDir, "chat.html"));
  }
  if (req.method === "GET" && pathname === "/plugins") {
    return serveBridgeHtml(req, res, path.join(publicDir, "plugins.html"));
  }
  if (dynamicAppsMatches(req, config) && handleDynamicApps(req, res, config)) {
    return;
  }
  if (pluginApiMatches(req)) {
    void handlePluginApi(req, res, config);
    return;
  }
  if (reviewApiMatches(req)) {
    void handleReviewApi(req, res, config);
    return;
  }
  if (reviewRunApiMatches(req)) {
    void handleReviewRunApi(req, res, config);
    return;
  }
  if (workspaceApiMatches(req)) {
    void handleWorkspaceApi(req, res, config);
    return;
  }
  if (workspaceTemplatesApiMatches(req)) {
    void handleWorkspaceTemplatesApi(req, res, config);
    return;
  }
  if (toolsApiMatches(req)) {
    void handleToolsApi(req, res, config);
    return;
  }
  if (claudeAccountApiMatches(req)) {
    void handleClaudeAccountApi(req, res, config);
    return;
  }
  if (chatApiMatches(req)) {
    void handleChatApi(req, res, config);
    return;
  }
  if (terminalApiMatches(req)) {
    handleTerminalApi(res, config);
    return;
  }
  if (upstreamSyncApiMatches(req)) {
    handleUpstreamSyncApi(req, res, config);
    return;
  }
  if (req.method === "GET" && pathname.startsWith("/static/")) {
    const rel = pathname.slice("/static/".length);
    const target = safeJoin(publicDir, rel);
    if (!target) return notFound(res);
    return serveFile(req, res, target, rel);
  }
  if (workspaceFileMatches(req)) {
    return handleWorkspaceFile(req, res, config);
  }

  if (req.method === "GET" && pathname === "/api/agent-auth") {
    return json(res, 200, resolveAgentAuthStatus(config));
  }
  if (req.method === "GET" && pathname === "/api/agent-login/status") {
    const sessionId = q.session ?? q.id;
    const session = getAgentLoginSession(sessionId);
    if (!session) {
      return json(res, 404, { error: "no active login session" });
    }
    if (
      session.status === "success" ||
      session.status === "failed" ||
      session.status === "cancelled"
    ) {
      if (session.status === "success") {
        accountUsageCache = undefined;
      }
      consumeAgentLoginSession(session.sessionId);
    }
    return json(res, 200, session);
  }
  if (req.method === "POST" && pathname === "/api/agent-login/cancel") {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let body: { sessionId?: string } = {};
      try {
        body = JSON.parse(raw || "{}") as { sessionId?: string };
      } catch {
        return json(res, 400, { error: "invalid json" });
      }
      cancelAgentLoginSession(body.sessionId);
      json(res, 200, { ok: true });
    });
    return;
  }
  if (req.method === "POST" && pathname === "/api/agent-login") {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let body: { accountName?: string } = {};
      try {
        body = JSON.parse(raw || "{}") as { accountName?: string };
      } catch {
        return json(res, 400, { error: "invalid json" });
      }
      void startAgentLoginSession(config, body.accountName).then((result) => {
        if (!result.ok) {
          const status = result.error?.includes("already") ? 409 : 500;
          json(res, status, {
            error: result.error,
            session: result.session,
          });
          return;
        }
        json(res, 200, result.session);
      });
    });
    return;
  }
  if (req.method === "GET" && pathname === "/api/status") {
    return getStatus(config, version, (s) => json(res, 200, s), req);
  }
  if (req.method === "GET" && pathname === "/api/config") {
    return json(res, 200, sanitizedBridgeConfig(config, req));
  }
  if (req.method === "PATCH" && pathname === "/api/config") {
    return handleConfigPatch(
      req,
      config,
      (status, body) => json(res, status, body),
      () => sanitizedBridgeConfig(config, req),
    );
  }
  if (req.method === "GET" && pathname === "/api/log") {
    const n = Math.min(5000, Math.max(1, Number(q.lines) || 100));
    return readLastLines(config.sessionsLogPath, n, (err, lines) => {
      if (err) return json(res, 500, { error: String(err) });
      json(res, 200, { path: config.sessionsLogPath, lines });
    });
  }
  if (req.method === "POST" && pathname === "/api/log/clear") {
    // Archive+truncate the sessions log.
    const logPath = config.sessionsLogPath;
    const dir = path.dirname(logPath);
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {
      /* ignore */
    }

    const archivedAt = new Date().toISOString().replace(/[:.]/g, "-");
    const archivePath = `${logPath}.${archivedAt}.archive`;

    try {
      if (fs.existsSync(logPath)) {
        const st = fs.statSync(logPath);
        if (st.size > 0) fs.renameSync(logPath, archivePath);
        else fs.writeFileSync(archivePath, "", "utf8");
      } else {
        fs.writeFileSync(archivePath, "", "utf8");
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return json(res, 500, { error: msg });
    }

    // Ensure dashboard polling continues to work immediately.
    try {
      fs.writeFileSync(logPath, "", "utf8");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return json(res, 500, { error: msg });
    }

    return json(res, 200, { archivePath });
  }
  if (req.method === "GET" && pathname === "/api/stats") {
    const hours = Math.min(168, Math.max(1, Number(q.hours) || 24));
    return readLastLines(config.sessionsLogPath, 20_000, (err, lines) => {
      if (err) return json(res, 500, { error: String(err) });
      json(res, 200, computeSessionStats(lines, hours));
    });
  }
  if (req.method === "DELETE" && pathname === "/api/cursor-account") {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let body: { configDir?: string } = {};
      try {
        body = JSON.parse(raw || "{}") as { configDir?: string };
      } catch {
        return json(res, 400, { error: "invalid json" });
      }
      const configDir = String(body.configDir ?? "").trim();
      if (!configDir) {
        return json(res, 400, { error: "configDir is required" });
      }
      const result = removeManagedAccount(config, configDir);
      if (!result.ok) {
        return json(res, 400, { error: result.error });
      }
      setAccountDisabled(configDir, false);
      accountUsageCache = undefined;
      json(res, 200, { ok: true });
    });
    return;
  }
  if (req.method === "POST" && pathname === "/api/cursor-account/disabled") {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let body: { configDir?: string; disabled?: unknown } = {};
      try {
        body = JSON.parse(raw || "{}") as typeof body;
      } catch {
        return json(res, 400, { error: "invalid json" });
      }
      const configDir = String(body.configDir ?? "").trim();
      if (!configDir) {
        return json(res, 400, { error: "configDir is required" });
      }
      if (typeof body.disabled !== "boolean") {
        return json(res, 400, { error: "disabled must be a boolean" });
      }
      const target = path.resolve(configDir);
      const known = configDirsForAccountUsage(config.configDirs).map((d) =>
        path.resolve(d),
      );
      if (!known.includes(target)) {
        return json(res, 404, { error: "Unknown account" });
      }
      if (
        body.disabled &&
        !known.some((d) => d !== target && !isAccountDisabled(d))
      ) {
        return json(res, 400, {
          error: "Cannot disable the only enabled Cursor account",
        });
      }
      try {
        setAccountDisabled(target, body.disabled);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return json(res, 500, { error: msg });
      }
      json(res, 200, { ok: true, disabled: body.disabled });
    });
    return;
  }
  if (req.method === "POST" && pathname === "/api/cursor-account/concurrency") {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let body: { configDir?: string; limit?: unknown } = {};
      try {
        body = JSON.parse(raw || "{}") as typeof body;
      } catch {
        return json(res, 400, { error: "invalid json" });
      }
      const configDir = String(body.configDir ?? "").trim();
      if (!configDir) {
        return json(res, 400, { error: "configDir is required" });
      }
      const limit = body.limit;
      if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 0) {
        return json(res, 400, {
          error: "limit must be a non-negative integer (0 = unlimited)",
        });
      }
      const target = path.resolve(configDir);
      const known = configDirsForAccountUsage(config.configDirs).map((d) =>
        path.resolve(d),
      );
      if (!known.includes(target)) {
        return json(res, 404, { error: "Unknown account" });
      }
      try {
        setAccountConcurrencyLimit(target, limit);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return json(res, 500, { error: msg });
      }
      drainAccountQueues();
      json(res, 200, { ok: true, concurrencyLimit: limit });
    });
    return;
  }
  if (req.method === "GET" && pathname === "/api/cursor-account") {
    const withDisabled = (
      snapshot: CursorAccountDashboardSnapshot,
    ): CursorAccountDashboardSnapshot => {
      const stats = new Map(
        getAccountStats().map((st) => [path.resolve(st.configDir), st]),
      );
      return {
        ...snapshot,
        accounts: snapshot.accounts.map((a) => {
          const st = a.configDir ? stats.get(path.resolve(a.configDir)) : undefined;
          return {
            ...a,
            disabled: isAccountDisabled(a.configDir),
            concurrencyLimit: getAccountConcurrencyLimit(a.configDir),
            activeRequests: st?.activeRequests ?? 0,
            queuedRequests: st?.queued ?? 0,
          };
        }),
      };
    };
    const cacheKey = config.configDirs.join("\0");
    const now = Date.now();
    if (
      accountUsageCache &&
      accountUsageCache.key === cacheKey &&
      now - Date.parse(accountUsageCache.snapshot.fetchedAt) <
        ACCOUNT_USAGE_CACHE_MS
    ) {
      return json(res, 200, withDisabled(accountUsageCache.snapshot));
    }
    void fetchCursorAccountSnapshot(
      config.configDirs,
      Math.round(ACCOUNT_USAGE_CACHE_MS / 1000),
    )
      .then((snapshot) => {
        accountUsageCache = { key: cacheKey, snapshot };
        json(res, 200, withDisabled(snapshot));
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        json(res, 500, { error: msg });
      });
    return;
  }
  if (req.method === "GET" && pathname === "/api/wiki") {
    fs.readFile(wikiFile, "utf8", (err, data) => {
      if (err) return json(res, 500, { error: "wiki not readable" });
      res.writeHead(200, {
        "content-type": "text/markdown; charset=utf-8",
        "cache-control": "no-cache",
      });
      res.end(data);
    });
    return;
  }
  if (req.method === "POST" && pathname === "/api/control") {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let body: { action?: string } = {};
      try {
        body = JSON.parse(raw || "{}") as { action?: string };
      } catch {
        return json(res, 400, { error: "invalid json" });
      }
      runControl(String(body.action ?? ""), config, (err, result) => {
        if (err) return json(res, 400, { error: err.message });
        json(res, 200, result);
      });
    });
    return;
  }

  notFound(res);
}
