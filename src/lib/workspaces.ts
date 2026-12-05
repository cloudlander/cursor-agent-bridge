import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type * as http from "node:http";

import type { BridgeConfig } from "./config.js";
import { BodyTooLargeError, json, readBody, readBodyLimited } from "./http.js";
import { resolveWorkspace } from "./workspace.js";
import { getWorkspaceTemplate } from "./workspace-templates.js";
import { abortWebGeneration, listActiveGenerations } from "./web-chat-generation.js";

export const DEFAULT_WORKSPACE_ID = "default";
const WORKSPACE_ID_RE = /^ws_[0-9a-f]{16}$/;
/** Fixed id of the built-in "Archived Chats" workspace, created on first use. It keeps the `ws_<hex>` shape so id checks and file links accept it. */
export const ARCHIVE_WORKSPACE_ID = "ws_a4c41e0000000000";
const ARCHIVE_WORKSPACE_NAME = "Archived Chats";
const NAME_MAX = 64;

export type ReviewerMode = "ask" | "plan";
export type ReviewWorkspaceAccess = "none" | "read" | "write";

/** Review settings stored on a workspace; every field is independent and optional. */
export type ReviewerSettings = {
  account?: string;
  model?: string;
  mode?: ReviewerMode;
  workspaceAccess?: ReviewWorkspaceAccess;
};

export type WorkspaceRecord = {
  id: string;
  name: string;
  dirName: string | null;
  isDefault: boolean;
  createdAt: number;
  /** Hidden from the sidebar list but still searchable; the default workspace is never archived. */
  archived?: boolean;
  reviewer?: ReviewerSettings;
};

type RegistryFile = {
  version: 1;
  workspaces: WorkspaceRecord[];
  /** Workspace that `/v1/*` API requests run in. Missing or unknown means the default workspace. */
  apiWorkspaceId?: string;
};

class RegistryMutex {
  #tail = Promise.resolve();

  run<T>(operation: () => Promise<T> | T): Promise<T> {
    const prior = this.#tail;
    let release!: () => void;
    this.#tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    return prior.then(async () => {
      try {
        return await operation();
      } finally {
        release();
      }
    });
  }
}

const registryMutex = new RegistryMutex();

export function sessionsStateDir(config: BridgeConfig): string {
  return path.dirname(config.sessionsLogPath);
}

export function workspacesRegistryPath(config: BridgeConfig): string {
  return path.join(sessionsStateDir(config), "workspaces.json");
}

export function chatStoresDir(config: BridgeConfig): string {
  return path.join(sessionsStateDir(config), "chat-stores");
}

export function apiSessionsPath(config: BridgeConfig): string {
  return path.join(sessionsStateDir(config), "api-sessions.json");
}

export function legacyChatStorePath(config: BridgeConfig): string {
  return path.join(sessionsStateDir(config), "chat-store.json");
}

export function userWorkspacesRoot(config: BridgeConfig): string {
  return path.join(sessionsStateDir(config), "workspaces");
}

export function isWorkspaceId(id: string): boolean {
  return id === DEFAULT_WORKSPACE_ID || WORKSPACE_ID_RE.test(id);
}

export function workspaceChatStorePath(config: BridgeConfig, id: string): string {
  if (!isWorkspaceId(id)) throw new Error("Invalid workspace id");
  return path.join(chatStoresDir(config), `${id}.json`);
}

/** Strip surrounding whitespace and control characters. Empty or over 64 chars is rejected. */
export function normalizeWorkspaceName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/[\u0000-\u001F\u007F\u0080-\u009F]/g, "").trim();
  if (!cleaned || cleaned.length > NAME_MAX) return null;
  return cleaned;
}

function defaultRecord(now = Date.now()): WorkspaceRecord {
  return {
    id: DEFAULT_WORKSPACE_ID,
    name: "Default",
    dirName: null,
    isDefault: true,
    createdAt: now,
  };
}

function isRecord(value: unknown): value is WorkspaceRecord {
  if (!value || typeof value !== "object") return false;
  const row = value as WorkspaceRecord;
  if (typeof row.id !== "string" || !isWorkspaceId(row.id)) return false;
  if (typeof row.name !== "string" || !row.name.trim() || row.name.length > NAME_MAX) return false;
  if (row.archived !== undefined && typeof row.archived !== "boolean") return false;
  if (row.isDefault) {
    return row.id === DEFAULT_WORKSPACE_ID && row.dirName == null && !row.archived;
  }
  return row.dirName === row.id && WORKSPACE_ID_RE.test(row.id);
}

function sortRecords(records: WorkspaceRecord[]): WorkspaceRecord[] {
  return [...records].sort((a, b) => {
    if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
    return a.createdAt - b.createdAt;
  });
}

/** `apiWorkspaceId` undefined keeps the stored value; pass `null` to clear it. */
function writeRegistrySync(
  filePath: string,
  records: WorkspaceRecord[],
  apiWorkspaceId?: string | null,
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const payload: RegistryFile = { version: 1, workspaces: sortRecords(records) };
  const apiId = apiWorkspaceId === undefined ? readStoredApiWorkspaceId(filePath) : apiWorkspaceId;
  if (apiId) payload.apiWorkspaceId = apiId;
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), "utf8");
  fs.renameSync(tmp, filePath);
}

function readStoredApiWorkspaceId(filePath: string): string | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<RegistryFile>;
    return typeof parsed.apiWorkspaceId === "string" ? parsed.apiWorkspaceId : null;
  } catch {
    return null;
  }
}

function readRegistrySync(config: BridgeConfig): WorkspaceRecord[] {
  const filePath = workspacesRegistryPath(config);
  let records: WorkspaceRecord[] = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<RegistryFile>;
    if (Array.isArray(parsed.workspaces)) {
      records = parsed.workspaces.filter(isRecord);
    }
  } catch {
    records = [];
  }
  if (!records.some((row) => row.isDefault)) {
    records.unshift(defaultRecord());
    writeRegistrySync(filePath, records);
  }
  return sortRecords(records);
}

export async function listWorkspaces(config: BridgeConfig): Promise<WorkspaceRecord[]> {
  return registryMutex.run(() => readRegistrySync(config));
}

/** Id of the workspace API requests run in; falls back to the default workspace when unset or deleted. */
export async function getApiWorkspaceId(config: BridgeConfig): Promise<string> {
  return registryMutex.run(() => {
    const records = readRegistrySync(config);
    const stored = readStoredApiWorkspaceId(workspacesRegistryPath(config));
    return stored && records.some((row) => row.id === stored) ? stored : DEFAULT_WORKSPACE_ID;
  });
}

export async function setApiWorkspace(config: BridgeConfig, id: unknown): Promise<WorkspaceRecord> {
  if (typeof id !== "string" || !isWorkspaceId(id)) throw new Error("Workspace not found");
  if (id === ARCHIVE_WORKSPACE_ID) throw new Error("The Archived Chats workspace cannot be used for API requests");
  return registryMutex.run(() => {
    const records = readRegistrySync(config);
    const record = records.find((row) => row.id === id);
    if (!record) throw new Error("Workspace not found");
    writeRegistrySync(workspacesRegistryPath(config), records, record.isDefault ? null : record.id);
    return record;
  });
}

export async function getWorkspace(
  config: BridgeConfig,
  id: string,
): Promise<WorkspaceRecord | null> {
  if (!isWorkspaceId(id)) return null;
  const records = await listWorkspaces(config);
  return records.find((row) => row.id === id) ?? null;
}

/** Missing or unknown ids resolve to the default workspace. */
export async function resolveWorkspaceRecord(
  config: BridgeConfig,
  id: string | null | undefined,
): Promise<WorkspaceRecord> {
  const records = await listWorkspaces(config);
  const wanted = typeof id === "string" ? id.trim() : "";
  if (!wanted) return records.find((row) => row.isDefault) ?? defaultRecord();
  return records.find((row) => row.id === wanted) ?? records.find((row) => row.isDefault) ?? defaultRecord();
}

function containedPath(root: string, target: string): string {
  const realRoot = fs.realpathSync(root);
  const realTarget = fs.realpathSync(target);
  const rel = path.relative(realRoot, realTarget);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error("Workspace directory escapes the workspaces root");
  }
  return realTarget;
}

export function ensureUserWorkspaceDir(
  config: BridgeConfig,
  record: WorkspaceRecord,
): string {
  if (!record.dirName || record.dirName !== record.id || !WORKSPACE_ID_RE.test(record.dirName)) {
    throw new Error("Invalid workspace directory");
  }
  const root = userWorkspacesRoot(config);
  fs.mkdirSync(root, { recursive: true });
  const dir = path.join(root, record.dirName);
  fs.mkdirSync(dir, { recursive: true });
  return containedPath(root, dir);
}

export function workspaceIdForAgentCwd(
  config: BridgeConfig,
  cwd: string | undefined,
  records: WorkspaceRecord[],
): string {
  if (!cwd?.trim()) return DEFAULT_WORKSPACE_ID;
  let real: string;
  try {
    const resolved = path.resolve(cwd);
    real = fs.existsSync(resolved) ? fs.realpathSync(resolved) : resolved;
  } catch {
    return DEFAULT_WORKSPACE_ID;
  }
  const root = userWorkspacesRoot(config);
  for (const record of records) {
    if (!record.dirName || record.isDefault) continue;
    const dir = path.join(root, record.dirName);
    let realDir = dir;
    try {
      if (!fs.existsSync(dir)) continue;
      realDir = fs.realpathSync(dir);
    } catch {
      continue;
    }
    const rel = path.relative(realDir, real);
    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) return record.id;
  }
  return DEFAULT_WORKSPACE_ID;
}

export type ResolvedAgentWorkspace = {
  record: WorkspaceRecord;
  workspaceDir: string;
  tempDir?: string;
};

/**
 * Resolve an `X-Cursor-Workspace` value that is not an absolute path: a workspace
 * id or a workspace name (case-insensitive). Unknown or ambiguous values throw.
 */
async function resolveNamedWorkspace(
  config: BridgeConfig,
  value: string,
): Promise<ResolvedAgentWorkspace> {
  const records = await listWorkspaces(config);
  let record = records.find((row) => row.id === value);
  if (!record) {
    const lower = value.toLowerCase();
    const matches = records.filter((row) => row.name.toLowerCase() === lower);
    if (matches.length > 1) {
      throw new Error(
        `X-Cursor-Workspace "${value}" matches more than one workspace; use the workspace id or an absolute path`,
      );
    }
    record = matches[0];
  }
  if (!record) {
    throw new Error(
      `X-Cursor-Workspace "${value}" is neither an absolute path nor the name of a valid workspace`,
    );
  }
  const workspaceDir =
    record.isDefault || !record.dirName
      ? path.resolve(config.workspace)
      : ensureUserWorkspaceDir(config, record);
  return { record, workspaceDir };
}

/**
 * Web chat resolves cwd from a workspace id. API clients run in the workspace
 * selected for API requests, unless they send `X-Cursor-Workspace`, which wins.
 * The header is either an absolute directory path (must exist and stay under
 * `config.workspace`) or a workspace id/name from the registry. Anything else is
 * rejected, even in chat-only mode. The agent always runs in the absolute path.
 * Chat-only mode still uses a temp directory.
 */
export async function resolveAgentWorkspace(
  config: BridgeConfig,
  opts: {
    workspaceId?: string | null;
    headerWs?: string | string[] | null;
    chatOnly: boolean;
    fromWebChat: boolean;
  },
): Promise<ResolvedAgentWorkspace> {
  let record = await resolveWorkspaceRecord(
    config,
    opts.fromWebChat ? opts.workspaceId : await getApiWorkspaceId(config),
  );
  const rawHeader = Array.isArray(opts.headerWs) ? opts.headerWs[0] : opts.headerWs;
  const header = typeof rawHeader === "string" ? rawHeader.trim() : "";
  let headerDir: string | undefined;
  if (!opts.fromWebChat && header) {
    if (path.isAbsolute(header)) {
      headerDir = resolveWorkspace(config, header, false).workspaceDir;
    } else {
      const named = await resolveNamedWorkspace(config, header);
      record = named.record;
      headerDir = named.workspaceDir;
    }
  }
  if (opts.chatOnly) {
    const ws = resolveWorkspace(config, undefined, true);
    return { record, workspaceDir: ws.workspaceDir, tempDir: ws.tempDir };
  }
  if (headerDir) return { record, workspaceDir: headerDir };
  if (record.isDefault || !record.dirName) {
    return { record, workspaceDir: path.resolve(config.workspace) };
  }
  return { record, workspaceDir: ensureUserWorkspaceDir(config, record) };
}

/** A non-empty `templateId` seeds the new workspace's AGENTS.md from that template. */
export async function createWorkspace(
  config: BridgeConfig,
  name: unknown,
  templateId?: unknown,
): Promise<WorkspaceRecord> {
  const cleaned = normalizeWorkspaceName(name);
  if (!cleaned) throw new Error("Workspace name must be 1–64 characters");
  const template =
    typeof templateId === "string" && templateId
      ? await getWorkspaceTemplate(config, templateId)
      : null;
  return registryMutex.run(() => {
    const records = readRegistrySync(config);
    const id = `ws_${crypto.randomBytes(8).toString("hex")}`;
    const record: WorkspaceRecord = {
      id,
      name: cleaned,
      dirName: id,
      isDefault: false,
      createdAt: Date.now(),
    };
    const dir = ensureUserWorkspaceDir(config, record);
    if (template) {
      try {
        fs.writeFileSync(path.join(dir, AGENTS_MD_NAME), template.content, "utf8");
      } catch (error) {
        fs.rmSync(dir, { recursive: true, force: true });
        throw error;
      }
    }
    records.push(record);
    writeRegistrySync(workspacesRegistryPath(config), records);
    return record;
  });
}

/**
 * The built-in "Archived Chats" workspace; created hidden (`archived`) on first use.
 * An existing record is returned as is, so a rename or un-archive by the user sticks.
 */
export async function ensureArchiveWorkspace(config: BridgeConfig): Promise<WorkspaceRecord> {
  return registryMutex.run(() => {
    const records = readRegistrySync(config);
    const existing = records.find((row) => row.id === ARCHIVE_WORKSPACE_ID);
    if (existing) return existing;
    const record: WorkspaceRecord = {
      id: ARCHIVE_WORKSPACE_ID,
      name: ARCHIVE_WORKSPACE_NAME,
      dirName: ARCHIVE_WORKSPACE_ID,
      isDefault: false,
      createdAt: Date.now(),
      archived: true,
    };
    ensureUserWorkspaceDir(config, record);
    records.push(record);
    writeRegistrySync(workspacesRegistryPath(config), records);
    return record;
  });
}

export async function renameWorkspace(
  config: BridgeConfig,
  id: string,
  name: unknown,
): Promise<WorkspaceRecord> {
  const cleaned = normalizeWorkspaceName(name);
  if (!cleaned) throw new Error("Workspace name must be 1–64 characters");
  if (!isWorkspaceId(id)) throw new Error("Workspace not found");
  return registryMutex.run(() => {
    const records = readRegistrySync(config);
    const record = records.find((row) => row.id === id);
    if (!record) throw new Error("Workspace not found");
    record.name = cleaned;
    writeRegistrySync(workspacesRegistryPath(config), records);
    return record;
  });
}

/** Archived workspaces stay fully functional; only the sidebar list hides them. */
export async function setWorkspaceArchived(
  config: BridgeConfig,
  id: string,
  archived: unknown,
): Promise<WorkspaceRecord> {
  if (typeof archived !== "boolean") throw new Error("archived must be a boolean");
  if (id === DEFAULT_WORKSPACE_ID) throw new Error("The default workspace cannot be archived");
  if (!isWorkspaceId(id)) throw new Error("Workspace not found");
  return registryMutex.run(() => {
    const records = readRegistrySync(config);
    const record = records.find((row) => row.id === id);
    if (!record || record.isDefault) throw new Error("Workspace not found");
    if (archived && readStoredApiWorkspaceId(workspacesRegistryPath(config)) === id) {
      throw new Error("Workspace is used for API requests; choose another API workspace before archiving it");
    }
    if (archived) record.archived = true;
    else delete record.archived;
    writeRegistrySync(workspacesRegistryPath(config), records);
    return record;
  });
}

/** `update` gets the stored settings and returns the new ones (`undefined` clears them); it may throw to reject. */
export async function updateWorkspaceReviewer(
  config: BridgeConfig,
  id: string,
  update: (current: ReviewerSettings | undefined, record: WorkspaceRecord) => ReviewerSettings | undefined,
): Promise<WorkspaceRecord> {
  if (!isWorkspaceId(id)) throw new Error("Workspace not found");
  return registryMutex.run(() => {
    const records = readRegistrySync(config);
    const record = records.find((row) => row.id === id);
    if (!record) throw new Error("Workspace not found");
    const next = update(record.reviewer, record);
    if (next && Object.keys(next).length > 0) record.reviewer = next;
    else delete record.reviewer;
    writeRegistrySync(workspacesRegistryPath(config), records);
    return record;
  });
}

export async function deleteWorkspace(
  config: BridgeConfig,
  id: string,
): Promise<void> {
  if (id === DEFAULT_WORKSPACE_ID) throw new Error("The default workspace cannot be deleted");
  if (id === ARCHIVE_WORKSPACE_ID) throw new Error("The Archived Chats workspace cannot be deleted");
  if (!isWorkspaceId(id)) throw new Error("Workspace not found");
  return registryMutex.run(() => {
    const records = readRegistrySync(config);
    const record = records.find((row) => row.id === id);
    if (!record || record.isDefault) throw new Error("Workspace not found");
    const storePath = workspaceChatStorePath(config, id);
    if (fs.existsSync(storePath)) fs.rmSync(storePath, { force: true });
    if (record.dirName) {
      const root = userWorkspacesRoot(config);
      const dir = path.join(root, record.dirName);
      if (fs.existsSync(dir)) {
        const real = containedPath(root, dir);
        fs.rmSync(real, { recursive: true, force: true });
      }
    }
    const filePath = workspacesRegistryPath(config);
    writeRegistrySync(
      filePath,
      records.filter((row) => row.id !== id),
      readStoredApiWorkspaceId(filePath) === id ? null : undefined,
    );
  });
}

export const AGENTS_MD_NAME = "AGENTS.md";
export const AGENTS_MD_MAX_BYTES = 1024 * 1024;

/** Directory the agent runs in for web chat; the Cursor CLI reads `AGENTS.md` from here. */
export async function workspaceAgentDir(config: BridgeConfig, id: string): Promise<{ dir: string; isDefault: boolean }> {
  const record = await getWorkspace(config, id);
  if (!record) throw new Error("Workspace not found");
  if (record.isDefault || !record.dirName) {
    return { dir: path.resolve(config.workspace), isDefault: true };
  }
  return { dir: ensureUserWorkspaceDir(config, record), isDefault: false };
}

/** Agents can create files in a user workspace, so a symlinked AGENTS.md there is refused. */
function agentsMdPath(dir: string, isDefault: boolean): string {
  const file = path.join(dir, AGENTS_MD_NAME);
  if (!isDefault) {
    try {
      if (fs.lstatSync(file).isSymbolicLink()) throw new Error("AGENTS.md must not be a symlink");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return file;
}

export async function readWorkspaceAgentsMd(
  config: BridgeConfig,
  id: string,
): Promise<{ path: string; content: string; exists: boolean }> {
  const { dir, isDefault } = await workspaceAgentDir(config, id);
  const file = agentsMdPath(dir, isDefault);
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) throw new Error("AGENTS.md is not a regular file");
    if (stat.size > AGENTS_MD_MAX_BYTES) throw new Error("AGENTS.md is too large to edit (limit 1 MB)");
    return { path: file, content: fs.readFileSync(file, "utf8"), exists: true };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { path: file, content: "", exists: false };
    throw error;
  }
}

export async function writeWorkspaceAgentsMd(
  config: BridgeConfig,
  id: string,
  content: unknown,
): Promise<{ path: string; bytes: number }> {
  if (typeof content !== "string") throw new Error("content must be a string");
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes > AGENTS_MD_MAX_BYTES) throw new Error("AGENTS.md is too large (limit 1 MB)");
  const { dir, isDefault } = await workspaceAgentDir(config, id);
  const file = agentsMdPath(dir, isDefault);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    // Keep the mode of an existing file; rename would otherwise reset it.
    let mode: number | undefined;
    try { mode = fs.statSync(file).mode & 0o777; } catch { /* new file */ }
    fs.writeFileSync(tmp, content, { encoding: "utf8", mode });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return { path: file, bytes };
}

export function workspaceApiMatches(req: http.IncomingMessage): boolean {
  const pathname = (req.url ?? "").split("?")[0] ?? "";
  if (pathname !== "/api/workspaces" && !pathname.startsWith("/api/workspaces/")) return false;
  return (
    req.method === "GET" ||
    req.method === "POST" ||
    req.method === "PUT" ||
    req.method === "PATCH" ||
    req.method === "DELETE"
  );
}

function workspaceIdFromPath(pathname: string): string | null {
  const prefix = "/api/workspaces/";
  if (!pathname.startsWith(prefix)) return null;
  const rest = pathname.slice(prefix.length);
  if (!rest || rest.includes("/")) return null;
  return decodeURIComponent(rest);
}

const AGENTS_MD_ROUTE = /^\/api\/workspaces\/([^/]+)\/agents-md$/;

async function handleAgentsMdApi(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  config: BridgeConfig,
  id: string,
): Promise<void> {
  const fail = (error: unknown) => {
    const message = error instanceof Error ? error.message : "Invalid request";
    const status = message === "Workspace not found" ? 404 : 400;
    json(res, status, { error: { message, code: status === 404 ? "not_found" : "invalid_request" } });
  };
  if (req.method === "GET") {
    try {
      json(res, 200, await readWorkspaceAgentsMd(config, id));
    } catch (error) {
      fail(error);
    }
    return;
  }
  if (req.method === "PUT") {
    let body: { content?: unknown };
    try {
      body = JSON.parse(await readBodyLimited(req, AGENTS_MD_MAX_BYTES * 2)) as { content?: unknown };
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        json(res, 413, { error: { message: "AGENTS.md is too large (limit 1 MB)", code: "payload_too_large" } });
        return;
      }
      json(res, 400, { error: { message: "Invalid JSON", code: "invalid_json" } });
      return;
    }
    try {
      json(res, 200, { ok: true, ...(await writeWorkspaceAgentsMd(config, id, body.content)) });
    } catch (error) {
      fail(error);
    }
    return;
  }
  json(res, 404, { error: { message: "Not found", code: "not_found" } });
}

export async function handleWorkspaceApi(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  config: BridgeConfig,
): Promise<void> {
  const pathname = (req.url ?? "").split("?")[0] ?? "";

  if (req.method === "GET" && pathname === "/api/workspaces") {
    const workspaces = await listWorkspaces(config);
    json(res, 200, { workspaces, apiWorkspaceId: await getApiWorkspaceId(config) });
    return;
  }

  if (req.method === "PUT" && pathname === "/api/workspaces/api-workspace") {
    let body: { id?: unknown };
    try {
      body = JSON.parse(await readBody(req)) as { id?: unknown };
    } catch {
      json(res, 400, { error: { message: "Invalid JSON", code: "invalid_json" } });
      return;
    }
    try {
      const workspace = await setApiWorkspace(config, body.id);
      json(res, 200, { ok: true, apiWorkspaceId: workspace.id, workspace });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Invalid workspace";
      const status = message === "Workspace not found" ? 404 : 400;
      json(res, status, { error: { message, code: status === 404 ? "not_found" : "invalid_request" } });
    }
    return;
  }

  if (req.method === "POST" && pathname === "/api/workspaces") {
    let body: { name?: unknown; templateId?: unknown };
    try {
      body = JSON.parse(await readBody(req)) as { name?: unknown; templateId?: unknown };
    } catch {
      json(res, 400, { error: { message: "Invalid JSON", code: "invalid_json" } });
      return;
    }
    try {
      const workspace = await createWorkspace(config, body.name, body.templateId);
      json(res, 200, { workspace });
      return;
    } catch (error) {
      const message = error instanceof Error ? error.message : "Invalid workspace";
      json(res, 400, { error: { message, code: "invalid_request" } });
      return;
    }
  }

  if (req.method === "POST" && pathname === "/api/workspaces/archive-target") {
    try {
      json(res, 200, { workspace: await ensureArchiveWorkspace(config) });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not create workspace";
      json(res, 500, { error: { message, code: "archive_failed" } });
    }
    return;
  }

  const agentsMd = AGENTS_MD_ROUTE.exec(pathname);
  if (agentsMd) {
    let wsId: string;
    try {
      wsId = decodeURIComponent(agentsMd[1]!);
    } catch {
      json(res, 404, { error: { message: "Workspace not found", code: "not_found" } });
      return;
    }
    await handleAgentsMdApi(req, res, config, wsId);
    return;
  }

  const id = workspaceIdFromPath(pathname);
  if (!id) {
    json(res, 404, { error: { message: "Not found", code: "not_found" } });
    return;
  }

  if (req.method === "PATCH") {
    let body: { name?: unknown; archived?: unknown };
    try {
      body = JSON.parse(await readBody(req)) as { name?: unknown; archived?: unknown };
    } catch {
      json(res, 400, { error: { message: "Invalid JSON", code: "invalid_json" } });
      return;
    }
    try {
      const workspace =
        body.archived !== undefined
          ? await setWorkspaceArchived(config, id, body.archived)
          : await renameWorkspace(config, id, body.name);
      json(res, 200, { workspace });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Invalid workspace";
      const status = message === "Workspace not found" ? 404 : 400;
      json(res, status, { error: { message, code: status === 404 ? "not_found" : "invalid_request" } });
    }
    return;
  }

  if (req.method === "DELETE") {
    try {
      if (id !== DEFAULT_WORKSPACE_ID && (await getWorkspace(config, id))) {
        for (const gen of listActiveGenerations()) {
          if (gen.workspaceId === id) abortWebGeneration(gen.threadId);
        }
      }
      await deleteWorkspace(config, id);
      json(res, 200, { ok: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Invalid workspace";
      const status = message === "Workspace not found" ? 404 : 400;
      json(res, status, { error: { message, code: status === 404 ? "not_found" : "invalid_request" } });
    }
    return;
  }

  json(res, 404, { error: { message: "Not found", code: "not_found" } });
}
