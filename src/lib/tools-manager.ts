import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import type { BridgeConfig } from "./config.js";
import { resolveDeployTargets, defaultCursorConfigDir } from "./plugins/deploy.js";
import { probeMcpAuth } from "./mcp-auth-probe.js";
import { resolveMcpConfigDir, runMcpEnable } from "./plugins/mcp-enable.js";
import { ApiError, writeFileAtomic } from "./plugins/store.js";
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

export type McpHealth = "ok" | "unavailable" | "auth_required" | "disabled" | "unknown";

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
  source: "user" | "plugin" | "cursor" | "external";
  editable: boolean;
};

export type ToolsSummary = {
  overall: McpHealth;
  unavailable: string[];
  authRequired: string[];
  checking: boolean;
  checkedAt: number | null;
  error?: string;
};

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
  /** Auth-status tool per stdio server (null: has none), keyed by its launch command so edits re-probe. */
  authTools: Map<string, { sig: string; tool: string | null }>;
  checkedAt: number | null;
  checking: boolean;
  error?: string;
  inflight: Promise<void> | null;
  timer: NodeJS.Timeout | null;
};

const check: CheckState = {
  statuses: new Map(),
  authTools: new Map(),
  checkedAt: null,
  checking: false,
  inflight: null,
  timer: null,
};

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
      const cached = check.authTools.get(name);
      const known = cached?.sig === sig ? cached.tool : undefined;
      if (known === null) return;
      const probe = await probeMcpAuth(def, {
        timeoutMs: MCP_AUTH_PROBE_TIMEOUT_MS,
        knownTool: known,
      });
      if (!probe) return;
      check.authTools.set(name, { sig, tool: probe.tool });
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

/** Run one status check; concurrent callers share it. */
export function refreshMcpStatus(config: BridgeConfig): Promise<void> {
  if (check.inflight) return check.inflight;
  check.checking = true;
  check.inflight = (async () => {
    try {
      const configured = Object.keys(configuredServers(config));
      const disabled = new Set(readDisabledMcps(config));
      if (disabled.size) {
        for (const dir of await agentWorkspaceDirs(config)) {
          syncDisabledMcpForWorkspace(config, dir);
        }
      }
      if (configured.length && configured.every((n) => disabled.has(n))) {
        check.statuses = new Map();
      } else {
        let parsed = parseMcpListOutput(await runMcpList(config));
        // A checked server is an approved one: approve whatever the CLI still asks approval for.
        const pending = [...parsed]
          .filter(([name, st]) => st.needsApproval && !disabled.has(name))
          .map(([name]) => name);
        if (pending.length) {
          const failed = await approveMcps(config, pending);
          if (failed.size < pending.length) parsed = parseMcpListOutput(await runMcpList(config));
          for (const [name, msg] of failed) {
            parsed.set(name, { status: "unavailable", detail: `Approval failed: ${msg}` });
          }
        }
        await applyAuthProbes(config, parsed);
        check.statuses = parsed;
      }
      check.error = undefined;
    } catch (err) {
      check.error = err instanceof Error ? err.message : String(err);
    } finally {
      check.checkedAt = Date.now();
      check.checking = false;
      check.inflight = null;
    }
  })();
  return check.inflight;
}

/** Start the periodic background check (once per process). */
export function startToolsMonitor(config: BridgeConfig): void {
  if (check.timer) return;
  const tick = () => void refreshMcpStatus(config);
  const first = setTimeout(() => {
    tick();
    check.timer = setInterval(tick, MCP_CHECK_INTERVAL_MS);
    check.timer.unref();
  }, MCP_CHECK_FIRST_DELAY_MS);
  first.unref();
  // Mark started so later calls don't schedule a second loop before the first fires.
  check.timer = first;
}

// ───────────────────────── MCP listing ─────────────────────────

/** The CLI reads `~/.cursor/mcp.json`; plugin deploys also land in the bridge's config dir. */
function configuredServers(config: BridgeConfig): Record<string, RawMcpDef> {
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

export function listMcpTools(config: BridgeConfig): McpToolInfo[] {
  const disabled = new Set(readDisabledMcps(config));
  const servers = configuredServers(config);
  const names = new Set([...Object.keys(servers), ...check.statuses.keys(), ...disabled]);
  const out: McpToolInfo[] = [];
  for (const name of [...names].sort()) {
    const def = servers[name];
    const { transport, detail } = def
      ? describeMcpServer(def)
      : { transport: "stdio" as const, detail: "configured outside mcp.json" };
    const cached = check.statuses.get(name);
    // Checked means approved: a server the CLI itself reports disabled is not checked.
    const enabled = !disabled.has(name) && cached?.status !== "disabled";
    let status: McpHealth = "unknown";
    let statusDetail: string | undefined;
    if (!enabled) status = "disabled";
    else if (cached) {
      status = cached.status;
      statusDetail = cached.detail;
    } else if (check.error) statusDetail = check.error;
    else if (check.checkedAt && !check.checking) statusDetail = "Not loaded by the Cursor CLI";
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

export function summarizeTools(mcp: McpToolInfo[]): ToolsSummary {
  const unavailable = mcp.filter((m) => m.status === "unavailable").map((m) => m.name);
  const authRequired = mcp.filter((m) => m.status === "auth_required").map((m) => m.name);
  const known = mcp.some(
    (m) => m.status === "ok" || m.status === "unavailable" || m.status === "auth_required",
  );
  const overall: McpHealth =
    unavailable.length || authRequired.length ? "unavailable" : known ? "ok" : "unknown";
  return {
    overall,
    unavailable,
    authRequired,
    checking: check.checking,
    checkedAt: check.checkedAt,
    error: check.error,
  };
}

/** Cached view; the background monitor keeps it fresh. */
export function getToolsSnapshot(config: BridgeConfig): {
  mcp: McpToolInfo[];
  skills: SkillInfo[];
  summary: ToolsSummary;
} {
  if (process.env.VITEST !== "true") startToolsMonitor(config);
  const mcp = listMcpTools(config);
  return { mcp, skills: listSkills(), summary: summarizeTools(mcp) };
}

export async function setMcpEnabled(
  config: BridgeConfig,
  name: string,
  enabled: boolean,
): Promise<void> {
  const known = new Set([...Object.keys(configuredServers(config)), ...check.statuses.keys()]);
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
  check.statuses.delete(name);
  if (enabled) {
    const failed = await approveMcps(config, [name]);
    if (failed.size) console.warn(`[cursor-api-proxy] MCP approve ${name}: ${failed.get(name)}`);
  }
  void refreshMcpStatus(config);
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
