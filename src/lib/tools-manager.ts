import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import { runClaudeMcpList, stripTerminalEscapes } from "./claude-mcp.js";
import { BUILTIN_SKILL_OWNER } from "./builtin-skills.js";
import type { BridgeConfig } from "./config.js";
import { mcpServersForAcp } from "./mcp-acp-bridge.js";
import type { AgentProviderId } from "./providers/types.js";
import { providerIdForConfigDir } from "./providers/registry.js";
import { resolveDeployTargets, defaultCursorConfigDir } from "./plugins/deploy.js";
import { probeMcpAuth } from "./mcp-auth-probe.js";
import { resolveMcpConfigDir, runMcpEnable } from "./plugins/mcp-enable.js";
import { ApiError, writeFileAtomic } from "./plugins/store.js";
import { deployStatusForMcpKey, listPluginDeployStatuses } from "./plugins/deploy-status.js";
import {
  listWorkspaces,
  sessionsStateDir,
  userWorkspacesRoot,
} from "./workspaces.js";

const OWNER_MARKER = ".cursor-api-proxy-owner";
/** Owner marker for skills created through the Tools view (editable and deletable there). */
const USER_SKILL_OWNER = "bridge-user";
const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_SKILL_BYTES = 256 * 1024;
const MCP_CHECK_TIMEOUT_MS = 90_000;
const MCP_CHECK_INTERVAL_MS = 5 * 60_000;
const MCP_CHECK_FIRST_DELAY_MS = 15_000;
const MCP_AUTH_PROBE_TIMEOUT_MS = 20_000;

export type McpHealth = "ok" | "unavailable" | "auth_required" | "disabled" | "deploying" | "unknown";

export type McpToolInfo = {
  name: string;
  source: "plugin" | "user";
  transport: "stdio" | "remote";
  detail: string;
  enabled: boolean;
  status: McpHealth;
  statusDetail?: string;
};

export type SkillInfo = {
  name: string;
  description: string;
  source: "user" | "plugin" | "cursor" | "external" | "builtin";
  editable: boolean;
};

export type ToolsSummary = {
  /** Agent whose MCP client the statuses come from. */
  provider: AgentProviderId;
  overall: McpHealth;
  unavailable: string[];
  authRequired: string[];
  /** Plugin MCP servers whose plugin is still being deployed (not an error). */
  deploying: string[];
  checking: boolean;
  checkedAt: number | null;
  error?: string;
  /** Truncated/corrupt CLI OAuth token files; they make `agent mcp login` fail before printing a URL. */
  brokenAuthFiles: BrokenMcpAuthFile[];
};

export type BrokenMcpAuthFile = { file: string; reason: "empty" | "invalid_json" };

/**
 * `~/.cursor/projects/<slug>/mcp-auth.json` holds the CLI's MCP OAuth tokens. An interrupted
 * or concurrent write leaves it empty (or cut off); the CLI then dies with
 * "Unexpected end of JSON input" on `mcp login`. Deleting the file is safe: it only
 * stores tokens that cannot be read anyway.
 */
export function findBrokenMcpAuthFiles(cursorDir = defaultCursorConfigDir()): BrokenMcpAuthFile[] {
  const out: BrokenMcpAuthFile[] = [];
  const check = (file: string) => {
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      return;
    }
    if (!text.trim()) {
      out.push({ file, reason: "empty" });
      return;
    }
    try {
      JSON.parse(text);
    } catch {
      out.push({ file, reason: "invalid_json" });
    }
  };
  check(path.join(cursorDir, "mcp-auth.json"));
  let projects: string[] = [];
  try {
    projects = fs.readdirSync(path.join(cursorDir, "projects"));
  } catch {
    /* no projects yet */
  }
  for (const p of projects) check(path.join(cursorDir, "projects", p, "mcp-auth.json"));
  return out;
}

// ───────────────────────── MCP config ─────────────────────────

type RawMcpDef = Record<string, unknown>;

export function readConfiguredMcpServers(configDir: string): Record<string, RawMcpDef> {
  const file = path.join(configDir, "mcp.json");
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return {};
  }
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const map =
    obj.mcpServers && typeof obj.mcpServers === "object"
      ? (obj.mcpServers as Record<string, unknown>)
      : obj;
  const out: Record<string, RawMcpDef> = {};
  for (const [k, v] of Object.entries(map)) {
    if (v && typeof v === "object" && !Array.isArray(v)) out[k] = v as RawMcpDef;
  }
  return out;
}

/** Describe a server without env values or headers (they hold secrets). */
export function describeMcpServer(def: RawMcpDef): {
  transport: "stdio" | "remote";
  detail: string;
} {
  if (typeof def.url === "string") {
    try {
      const u = new URL(def.url);
      return { transport: "remote", detail: `${u.origin}${u.pathname}` };
    } catch {
      return { transport: "remote", detail: "remote" };
    }
  }
  const args = Array.isArray(def.args)
    ? def.args.filter((a): a is string => typeof a === "string")
    : [];
  const cmd = typeof def.command === "string" ? def.command : "";
  return { transport: "stdio", detail: [cmd, ...args].join(" ").trim().slice(0, 200) };
}

// ───────────────────────── disabled state ─────────────────────────

type ToolsState = { version: 1; disabledMcps: string[] };

function toolsStatePath(config: BridgeConfig): string {
  return path.join(sessionsStateDir(config), "tools-state.json");
}

export function readDisabledMcps(config: BridgeConfig): string[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(toolsStatePath(config), "utf8")) as Partial<ToolsState>;
    if (!Array.isArray(parsed.disabledMcps)) return [];
    return parsed.disabledMcps.filter((n): n is string => typeof n === "string" && n.length > 0);
  } catch {
    return [];
  }
}

function writeDisabledMcps(config: BridgeConfig, names: string[]): void {
  const state: ToolsState = { version: 1, disabledMcps: [...new Set(names)].sort() };
  writeFileAtomic(toolsStatePath(config), JSON.stringify(state, null, 2), 0o600);
}

/** Cursor CLI keys per-workspace state by the path with runs of non-alphanumerics turned into "-". */
export function cursorProjectSlug(workspaceDir: string): string {
  let dir = path.resolve(workspaceDir);
  try {
    dir = fs.realpathSync(dir);
  } catch {
    /* keep resolved path */
  }
  return dir.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

function disabledFileFor(workspaceDir: string): string {
  return path.join(
    defaultCursorConfigDir(),
    "projects",
    cursorProjectSlug(workspaceDir),
    "mcp-disabled.json",
  );
}

function readDisabledFile(file: string): string[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    return Array.isArray(parsed) ? parsed.filter((n): n is string => typeof n === "string") : [];
  } catch {
    return [];
  }
}

function updateDisabledFile(
  workspaceDir: string,
  change: { add?: string[]; remove?: string[] },
): void {
  const file = disabledFileFor(workspaceDir);
  const current = readDisabledFile(file);
  const next = new Set(current);
  for (const n of change.add ?? []) next.add(n);
  for (const n of change.remove ?? []) next.delete(n);
  if (next.size === current.length && current.every((n) => next.has(n))) return;
  writeFileAtomic(file, JSON.stringify([...next], null, 2), 0o644);
}

/**
 * Make the CLI skip the servers disabled in the Tools view for this workspace.
 * Only adds names, so a server the user disabled through the CLI stays disabled.
 * Never throws: an agent run must not fail on this.
 */
export function syncDisabledMcpForWorkspace(config: BridgeConfig, workspaceDir: string): void {
  try {
    const disabled = readDisabledMcps(config);
    if (!disabled.length) return;
    updateDisabledFile(workspaceDir, { add: disabled });
  } catch {
    /* best effort */
  }
}

async function agentWorkspaceDirs(config: BridgeConfig): Promise<string[]> {
  const dirs = new Set<string>([config.workspace]);
  try {
    const root = userWorkspacesRoot(config);
    for (const rec of await listWorkspaces(config)) {
      if (!rec.dirName) continue;
      const dir = path.join(root, rec.dirName);
      if (fs.existsSync(dir)) dirs.add(dir);
    }
  } catch {
    /* default workspace only */
  }
  return [...dirs];
}

// ───────────────────────── MCP status check ─────────────────────────

type CheckState = {
  statuses: Map<string, ParsedStatus>;
  /** When the check that produced `statuses` started. */
  statusesFrom: number | null;
  checkedAt: number | null;
  checking: boolean;
  error?: string;
  inflight: Promise<void> | null;
};

/**
 * One check per agent: Cursor accounts share the CLI's MCP config and approvals
 * (key "cursor"); a Claude Code account has its own OAuth logins (key: its dir).
 */
const checks = new Map<string, CheckState>();
let monitorTimer: NodeJS.Timeout | null = null;

/** Auth-status tool per stdio server (null: has none), keyed by its launch command so edits re-probe. */
const authTools = new Map<string, { sig: string; tool: string | null }>();

function checkKey(configDir?: string): string {
  return providerIdForConfigDir(configDir) === "claude" && configDir
    ? path.resolve(configDir)
    : "cursor";
}

function checkState(configDir?: string): CheckState {
  const key = checkKey(configDir);
  let st = checks.get(key);
  if (!st) {
    st = { statuses: new Map(), statusesFrom: null, checkedAt: null, checking: false, inflight: null };
    checks.set(key, st);
  }
  return st;
}

const ANSI_RE = /\u001b\[[0-9;]*m/g;

const STATUS_LABELS: Record<string, string> = {
  unapproved: "Needs approval",
  error: "Connection error",
  loading: "Still loading",
};

type ParsedStatus = { status: McpHealth; detail?: string; needsApproval?: boolean };

/** Parse `agent mcp list` output: one `name: status` line per server. */
export function parseMcpListOutput(output: string): Map<string, ParsedStatus> {
  const out = new Map<string, ParsedStatus>();
  for (const line of output.replace(ANSI_RE, "").split(/\r?\n/)) {
    const m = /^(\S+):\s*(.+?)\s*$/.exec(line.trim());
    if (!m) continue;
    const raw = m[2].toLowerCase();
    if (/^not loaded \(needs approval\)$/.test(raw) || raw === "unapproved") {
      out.set(m[1], { status: "unavailable", detail: STATUS_LABELS.unapproved, needsApproval: true });
    } else if (/^error:\s*\S/.test(raw)) {
      out.set(m[1], { status: "unavailable", detail: m[2].replace(/^error:\s*/i, "") });
    } else if (!/^[a-z_]+$/.test(raw)) continue;
    else if (raw === "ready") out.set(m[1], { status: "ok" });
    else if (raw === "disabled") out.set(m[1], { status: "disabled" });
    else if (raw === "requires_authentication") {
      out.set(m[1], { status: "auth_required", detail: "Authentication required" });
    } else out.set(m[1], { status: "unavailable", detail: STATUS_LABELS[raw] ?? raw });
  }
  return out;
}

/** Parse `claude mcp list`: `name: target (HTTP) - ✔ Connected`, `… - ! Needs authentication`, `… - ✘ Failed to connect — why`. */
export function parseClaudeMcpListOutput(output: string): Map<string, ParsedStatus> {
  const out = new Map<string, ParsedStatus>();
  for (const line of stripTerminalEscapes(output).split(/\r?\n/)) {
    // The mark before the text varies (✔ ✓ ! ✘ ⏸); the text is what counts.
    const m = /^(\S+): .*?\s-\s[^\sA-Za-z0-9]+\s*(.+?)\s*$/.exec(line.trim());
    if (!m) continue;
    const [, name, text] = m;
    if (/^connected\b/i.test(text)) out.set(name, { status: "ok" });
    else if (/^needs auth/i.test(text)) {
      out.set(name, { status: "auth_required", detail: "Authentication required" });
    } else if (/^failed to connect/i.test(text)) {
      const why = text.replace(/^failed to connect\s*—?\s*/i, "").trim();
      out.set(name, { status: "unavailable", detail: why || "Failed to connect" });
    } else out.set(name, { status: "unavailable", detail: text });
  }
  return out;
}

function runMcpList(config: BridgeConfig): Promise<string> {
  const env = { ...process.env, CURSOR_CONFIG_DIR: resolveMcpConfigDir(config) };
  return new Promise((resolve, reject) => {
    const child = spawn(config.agentBin, ["--workspace", config.workspace, "mcp", "list"], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("mcp list timed out"));
    }, MCP_CHECK_TIMEOUT_MS);
    child.stdout?.on("data", (c: Buffer) => (stdout += c.toString()));
    child.stderr?.on("data", (c: Buffer) => (stderr += c.toString()));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (code === 0 || stdout.trim()) resolve(stdout);
      else reject(new Error(stderr.trim().slice(0, 300) || `mcp list exited with ${code}`));
    });
  });
}

/**
 * Servers the CLI reports ready can still hold an expired login. When a stdio server
 * exposes an auth-status tool (see mcp-auth-probe.ts), downgrade it to auth_required.
 */
async function applyAuthProbes(
  config: BridgeConfig,
  statuses: Map<string, ParsedStatus>,
): Promise<void> {
  const servers = configuredServers(config);
  await Promise.all(
    [...statuses].map(async ([name, st]) => {
      const def = servers[name];
      if (st.status !== "ok" || !def || typeof def.command !== "string" || typeof def.url === "string") {
        return;
      }
      const sig = JSON.stringify([def.command, def.args]);
      const cached = authTools.get(name);
      const known = cached?.sig === sig ? cached.tool : undefined;
      if (known === null) return;
      const probe = await probeMcpAuth(def, {
        timeoutMs: MCP_AUTH_PROBE_TIMEOUT_MS,
        knownTool: known,
      });
      if (!probe) return;
      authTools.set(name, { sig, tool: probe.tool });
      if (probe.auth?.required) {
        statuses.set(name, {
          status: "auth_required",
          detail: probe.auth.detail || "Authentication required",
        });
      }
    }),
  );
}

/** Approve servers one at a time (the CLI rewrites its approvals file on each call). Returns failures by name. */
async function approveMcps(config: BridgeConfig, names: string[]): Promise<Map<string, string>> {
  const failed = new Map<string, string>();
  const dir = resolveMcpConfigDir(config);
  for (const name of names) {
    const { ok, output } = await runMcpEnable(config, name, dir);
    if (!ok) failed.set(name, output.trim().slice(0, 200) || "mcp enable failed");
  }
  return failed;
}

async function checkCursor(config: BridgeConfig, st: CheckState): Promise<void> {
  const configured = Object.keys(configuredServers(config));
  const disabled = new Set(readDisabledMcps(config));
  if (disabled.size) {
    for (const dir of await agentWorkspaceDirs(config)) {
      syncDisabledMcpForWorkspace(config, dir);
    }
  }
  if (configured.length && configured.every((n) => disabled.has(n))) {
    st.statuses = new Map();
    return;
  }
  let parsed = parseMcpListOutput(await runMcpList(config));
  // A checked server is an approved one: approve whatever the CLI still asks approval for.
  const pending = [...parsed]
    .filter(([name, status]) => status.needsApproval && !disabled.has(name))
    .map(([name]) => name);
  if (pending.length) {
    const failed = await approveMcps(config, pending);
    if (failed.size < pending.length) parsed = parseMcpListOutput(await runMcpList(config));
    for (const [name, msg] of failed) {
      parsed.set(name, { status: "unavailable", detail: `Approval failed: ${msg}` });
    }
  }
  await applyAuthProbes(config, parsed);
  st.statuses = parsed;
}

/** Claude Code has no approval step: it connects every server the Tools view leaves enabled. */
async function checkClaude(
  config: BridgeConfig,
  accountDir: string,
  st: CheckState,
): Promise<void> {
  const servers = mcpServersForAcp(config, config.workspace);
  if (!servers.length) {
    st.statuses = new Map();
    return;
  }
  const listed = parseClaudeMcpListOutput(
    await runClaudeMcpList(accountDir, servers, config.workspace),
  );
  const parsed = new Map([...listed].filter(([name]) => servers.some((s) => s.name === name)));
  await applyAuthProbes(config, parsed);
  st.statuses = parsed;
}

/** Run one status check for the account's agent; concurrent callers share it. */
export function refreshMcpStatus(config: BridgeConfig, configDir?: string): Promise<void> {
  const st = checkState(configDir);
  if (st.inflight) return st.inflight;
  st.checking = true;
  const startedAt = Date.now();
  st.inflight = (async () => {
    try {
      if (providerIdForConfigDir(configDir) === "claude" && configDir) {
        await checkClaude(config, configDir, st);
      } else {
        await checkCursor(config, st);
      }
      st.statusesFrom = startedAt;
      st.error = undefined;
    } catch (err) {
      st.error = err instanceof Error ? err.message : String(err);
    } finally {
      st.checkedAt = Date.now();
      st.checking = false;
      st.inflight = null;
    }
  })();
  return st.inflight;
}

/**
 * After a plugin deploy finishes, re-check every account checked so far (the Cursor CLI at
 * least). A check already running started before the deploy ended, so queue one after it.
 */
export function refreshMcpStatusAfterDeploy(config: BridgeConfig): void {
  if (process.env.VITEST === "true") return;
  const keys = new Set(["cursor", ...checks.keys()]);
  for (const key of keys) {
    const dir = key === "cursor" ? undefined : key;
    const st = checkState(dir);
    const again = () => void refreshMcpStatus(config, dir);
    if (st.inflight) void st.inflight.finally(again);
    else again();
  }
}

/** Start the periodic background check of the Cursor CLI (once per process). */
export function startToolsMonitor(config: BridgeConfig): void {
  if (monitorTimer) return;
  const tick = () => void refreshMcpStatus(config);
  const first = setTimeout(() => {
    tick();
    monitorTimer = setInterval(tick, MCP_CHECK_INTERVAL_MS);
    monitorTimer.unref();
  }, MCP_CHECK_FIRST_DELAY_MS);
  first.unref();
  // Mark started so later calls don't schedule a second loop before the first fires.
  monitorTimer = first;
}

// ───────────────────────── MCP listing ─────────────────────────

/** The CLI reads `~/.cursor/mcp.json`; plugin deploys also land in the bridge's config dir. */
export function configuredServers(config: BridgeConfig): Record<string, RawMcpDef> {
  return {
    ...readConfiguredMcpServers(resolveMcpConfigDir(config)),
    ...readConfiguredMcpServers(defaultCursorConfigDir()),
  };
}

/** MCP server definitions the Tools view leaves enabled, by name. */
export function readEnabledMcpServers(config: BridgeConfig): Record<string, RawMcpDef> {
  const disabled = new Set(readDisabledMcps(config));
  return Object.fromEntries(
    Object.entries(configuredServers(config)).filter(([name]) => !disabled.has(name)),
  );
}

export function listMcpTools(config: BridgeConfig, configDir?: string): McpToolInfo[] {
  const check = checkState(configDir);
  const disabled = new Set(readDisabledMcps(config));
  const servers = configuredServers(config);
  const deployKeys = [...listPluginDeployStatuses().values()]
    .filter((d) => d.state !== "deployed")
    .flatMap((d) => d.mcpKeys);
  const names = new Set([
    ...Object.keys(servers),
    ...check.statuses.keys(),
    ...disabled,
    ...deployKeys,
  ]);
  const out: McpToolInfo[] = [];
  for (const name of [...names].sort()) {
    const def = servers[name];
    const { transport, detail } = def
      ? describeMcpServer(def)
      : { transport: "stdio" as const, detail: "configured outside mcp.json" };
    const deploy = deployStatusForMcpKey(name);
    // A result from a check that started before the plugin finished deploying is stale.
    const cached =
      deploy?.finishedAt && (check.statusesFrom ?? 0) < deploy.finishedAt
        ? undefined
        : check.statuses.get(name);
    // Checked means approved: a server the CLI itself reports disabled is not checked.
    const enabled = !disabled.has(name) && cached?.status !== "disabled";
    let status: McpHealth = "unknown";
    let statusDetail: string | undefined;
    if (!enabled) status = "disabled";
    else if (deploy?.state === "installing" || deploy?.state === "deploying") {
      status = "deploying";
      statusDetail =
        deploy.state === "installing"
          ? "Plugin is being installed"
          : deploy.step === "setup"
            ? "Plugin is installing its dependencies (setup.sh)"
            : "Plugin is being deployed";
    } else if (deploy?.state === "failed") {
      status = "unavailable";
      statusDetail = `Plugin deploy failed: ${deploy.error ?? "unknown error"}`;
    } else if (cached) {
      status = cached.status;
      statusDetail = cached.detail;
    } else if (check.error) statusDetail = check.error;
    else if (check.checkedAt && !check.checking) {
      statusDetail =
        providerIdForConfigDir(configDir) === "claude"
          ? "Not loaded by Claude Code"
          : "Not loaded by the Cursor CLI";
    }
    out.push({
      name,
      source: name.startsWith("plugin-") ? "plugin" : "user",
      transport,
      detail,
      enabled,
      status,
      statusDetail,
    });
  }
  return out;
}

export function summarizeTools(mcp: McpToolInfo[], configDir?: string): ToolsSummary {
  const check = checkState(configDir);
  const unavailable = mcp.filter((m) => m.status === "unavailable").map((m) => m.name);
  const authRequired = mcp.filter((m) => m.status === "auth_required").map((m) => m.name);
  const deploying = mcp.filter((m) => m.status === "deploying").map((m) => m.name);
  const known = mcp.some(
    (m) => m.status === "ok" || m.status === "unavailable" || m.status === "auth_required",
  );
  const overall: McpHealth =
    unavailable.length || authRequired.length ? "unavailable" : known ? "ok" : "unknown";
  return {
    provider: providerIdForConfigDir(configDir),
    overall,
    unavailable,
    authRequired,
    deploying,
    checking: check.checking,
    checkedAt: check.checkedAt,
    error: check.error,
    brokenAuthFiles: providerIdForConfigDir(configDir) === "cursor" ? findBrokenMcpAuthFiles() : [],
  };
}

/**
 * Cached view. The background monitor keeps the Cursor CLI's fresh; a Claude
 * Code account is checked when someone asks for it and its result is stale.
 */
export function getToolsSnapshot(config: BridgeConfig, configDir?: string): {
  mcp: McpToolInfo[];
  skills: SkillInfo[];
  summary: ToolsSummary;
} {
  if (process.env.VITEST !== "true") {
    if (providerIdForConfigDir(configDir) === "cursor") startToolsMonitor(config);
    else {
      const st = checkState(configDir);
      if (!st.inflight && (!st.checkedAt || Date.now() - st.checkedAt > MCP_CHECK_INTERVAL_MS)) {
        void refreshMcpStatus(config, configDir);
      }
    }
  }
  const mcp = listMcpTools(config, configDir);
  return { mcp, skills: listSkills(), summary: summarizeTools(mcp, configDir) };
}

export async function setMcpEnabled(
  config: BridgeConfig,
  name: string,
  enabled: boolean,
): Promise<void> {
  const known = new Set([
    ...Object.keys(configuredServers(config)),
    ...[...checks.values()].flatMap((st) => [...st.statuses.keys()]),
  ]);
  const disabled = new Set(readDisabledMcps(config));
  if (!known.has(name) && !disabled.has(name)) {
    throw new ApiError(404, `unknown MCP server: ${name}`);
  }
  if (enabled) disabled.delete(name);
  else disabled.add(name);
  writeDisabledMcps(config, [...disabled]);
  for (const dir of await agentWorkspaceDirs(config)) {
    try {
      updateDisabledFile(dir, enabled ? { remove: [name] } : { add: [name] });
    } catch (err) {
      console.warn(
        `[cursor-api-proxy] cannot update MCP disabled list for ${dir}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }
  for (const st of checks.values()) st.statuses.delete(name);
  if (enabled) {
    const failed = await approveMcps(config, [name]);
    if (failed.size) console.warn(`[cursor-api-proxy] MCP approve ${name}: ${failed.get(name)}`);
  }
  // The approval is shared by every agent, so every checked account re-checks.
  for (const key of checks.keys()) void refreshMcpStatus(config, key === "cursor" ? undefined : key);
}

// ───────────────────────── skills ─────────────────────────

function skillsRoots(): { dir: string; source: SkillInfo["source"] }[] {
  const cursor = defaultCursorConfigDir();
  return [
    { dir: path.join(cursor, "skills"), source: "user" },
    { dir: path.join(cursor, "skills-cursor"), source: "cursor" },
  ];
}

function readOwner(dir: string): string | undefined {
  try {
    return fs.readFileSync(path.join(dir, OWNER_MARKER), "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

function unquoteYaml(v: string): string {
  const t = v.trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    try {
      return JSON.parse(t) as string;
    } catch {
      return t.slice(1, -1);
    }
  }
  if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) return t.slice(1, -1).replace(/''/g, "'");
  return t;
}

/** Top-level `key: value` pairs of a SKILL.md frontmatter, including `>`/`|` block scalars. */
export function parseFrontmatter(content: string): Record<string, string> | null {
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  if (!m) return null;
  const out: Record<string, string> = {};
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(lines[i]);
    if (!kv) continue;
    const block = /^([>|])[+-]?$/.exec(kv[2].trim());
    if (!block) {
      out[kv[1]] = unquoteYaml(kv[2]);
      continue;
    }
    const parts: string[] = [];
    while (i + 1 < lines.length && (/^\s/.test(lines[i + 1]) || lines[i + 1] === "")) {
      parts.push(lines[++i].trim());
    }
    out[kv[1]] = (block[1] === ">" ? parts.join(" ") : parts.join("\n")).trim();
  }
  return out;
}

function classifySkill(dir: string, root: SkillInfo["source"]): Pick<SkillInfo, "source" | "editable"> {
  if (root === "cursor") return { source: "cursor", editable: false };
  const owner = readOwner(dir);
  if (owner === USER_SKILL_OWNER) return { source: "user", editable: true };
  if (owner === BUILTIN_SKILL_OWNER) return { source: "builtin", editable: false };
  if (owner) return { source: "plugin", editable: false };
  return { source: "external", editable: false };
}

export function listSkills(): SkillInfo[] {
  const seen = new Map<string, SkillInfo>();
  for (const { dir: root, source } of skillsRoots()) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (seen.has(ent.name) || !(ent.isDirectory() || ent.isSymbolicLink())) continue;
      const dir = path.join(root, ent.name);
      const file = path.join(dir, "SKILL.md");
      let head: string;
      try {
        head = fs.readFileSync(file, "utf8").slice(0, 4096);
      } catch {
        continue;
      }
      const fm = parseFrontmatter(head) ?? {};
      seen.set(ent.name, {
        name: ent.name,
        description: fm.description ?? "",
        ...classifySkill(dir, source),
      });
    }
  }
  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Skill folders shared with other agents: user and plugin skills, not Cursor's own built-ins. */
export function listSharedSkillDirs(): Array<{ name: string; dir: string }> {
  const out = new Map<string, string>();
  for (const { dir: root, source } of skillsRoots()) {
    if (source === "cursor") continue;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (out.has(ent.name) || !(ent.isDirectory() || ent.isSymbolicLink())) continue;
      const dir = path.join(root, ent.name);
      if (fs.existsSync(path.join(dir, "SKILL.md"))) out.set(ent.name, dir);
    }
  }
  return [...out].map(([name, dir]) => ({ name, dir }));
}

function assertSkillName(name: string): void {
  if (!SKILL_NAME_RE.test(name)) {
    throw new ApiError(400, "skill name must be lowercase letters, digits and hyphens (max 64)");
  }
}

function findSkillDir(name: string): { dir: string; source: SkillInfo["source"] } | null {
  assertSkillName(name);
  for (const { dir: root, source } of skillsRoots()) {
    const dir = path.join(root, name);
    if (fs.existsSync(path.join(dir, "SKILL.md"))) return { dir, source };
  }
  return null;
}

export function readSkill(name: string): { name: string; content: string; editable: boolean } {
  const found = findSkillDir(name);
  if (!found) throw new ApiError(404, `skill not found: ${name}`);
  const content = fs.readFileSync(path.join(found.dir, "SKILL.md"), "utf8");
  return { name, content, editable: classifySkill(found.dir, found.source).editable };
}

/** Add the frontmatter Cursor requires when the pasted text has none. */
export function normalizeSkillContent(name: string, content: string, description?: string): string {
  const text = content.replace(/^\uFEFF/, "");
  const fm = parseFrontmatter(text);
  if (fm) {
    if (fm.name && fm.name !== name) {
      throw new ApiError(400, `frontmatter name "${fm.name}" must match skill name "${name}"`);
    }
    if (!fm.description) throw new ApiError(400, "skill frontmatter needs a description");
    return text.endsWith("\n") ? text : `${text}\n`;
  }
  const desc = (description ?? "").replace(/\s+/g, " ").trim();
  if (!desc) throw new ApiError(400, "description is required when the content has no frontmatter");
  return `---\nname: ${name}\ndescription: ${JSON.stringify(desc)}\n---\n\n${text.trim()}\n`;
}

export function saveSkill(
  config: BridgeConfig,
  name: string,
  content: string,
  description?: string,
): void {
  assertSkillName(name);
  if (Buffer.byteLength(content, "utf8") > MAX_SKILL_BYTES) {
    throw new ApiError(413, "skill content too large");
  }
  const existing = findSkillDir(name);
  if (existing && !classifySkill(existing.dir, existing.source).editable) {
    throw new ApiError(409, `skill "${name}" is managed by a plugin or Cursor and cannot be overwritten`);
  }
  const body = normalizeSkillContent(name, content, description);
  for (const target of resolveDeployTargets(config)) {
    const dir = path.join(target, "skills", name);
    const owner = readOwner(dir);
    if (fs.existsSync(dir) && owner !== USER_SKILL_OWNER) continue;
    fs.mkdirSync(dir, { recursive: true });
    writeFileAtomic(path.join(dir, "SKILL.md"), body, 0o644);
    fs.writeFileSync(path.join(dir, OWNER_MARKER), `${USER_SKILL_OWNER}\n`, "utf8");
  }
}

export function deleteSkill(config: BridgeConfig, name: string): void {
  const found = findSkillDir(name);
  if (!found) throw new ApiError(404, `skill not found: ${name}`);
  if (!classifySkill(found.dir, found.source).editable) {
    throw new ApiError(409, `skill "${name}" is managed by a plugin or Cursor and cannot be deleted`);
  }
  for (const target of resolveDeployTargets(config)) {
    const dir = path.join(target, "skills", name);
    if (readOwner(dir) === USER_SKILL_OWNER) fs.rmSync(dir, { recursive: true, force: true });
  }
}
