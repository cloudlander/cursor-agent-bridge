import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type * as http from "node:http";

import type { BridgeConfig } from "./config.js";
import { BodyTooLargeError, json, readBody, readBodyLimited } from "./http.js";
import {
  DEFAULT_WORKSPACE_ID,
  getWorkspace,
  listWorkspaces,
  updateWorkspaceReviewer,
  readWorkspaceAgentsMd,
  workspaceAgentDir,
  type ReviewerMode,
  type ReviewerSettings,
  type ReviewWorkspaceAccess,
} from "./workspaces.js";

export const REVIEW_PROMPT_NAME = ".review-prompt.md";
export const REVIEW_PROMPT_MAX_BYTES = 256 * 1024;

const GENERATED_MARKER_RE = /^\s*<!--\s*generated-from:\s*sha256:([0-9a-f]+)\s*-->/;

export function hashAgentsMd(content: string): string {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex").slice(0, 16);
}

export function generatedFromMarker(hash: string): string {
  return `<!-- generated-from: sha256:${hash} -->`;
}

/** The AGENTS.md hash a stored prompt was generated from, if it carries the marker. */
export function parseGeneratedFrom(prompt: string): string | undefined {
  return GENERATED_MARKER_RE.exec(prompt)?.[1];
}

const FIELD_MAX = 256;
const MODES: readonly ReviewerMode[] = ["ask", "plan"];
const ACCESS: readonly ReviewWorkspaceAccess[] = ["none", "read", "write"];

export type ReviewSource = "workspace" | "default";

export type ResolvedReviewSettings = {
  workspaceId: string;
  /** `source: "none"` means no reviewer is configured; Review must ask the user to pick one. */
  reviewer:
    | { source: ReviewSource; account: string; model: string; mode: ReviewerMode | "agent" }
    | { source: "none" };
  workspaceAccess: { source: ReviewSource | "builtin"; value: ReviewWorkspaceAccess; downgraded?: true };
  /** Empty `content` with `source: "builtin"` means the code-level fallback rubric applies. */
  prompt: { source: ReviewSource | "builtin"; content: string };
  /** What this workspace stores itself, for editing overrides. */
  own: { reviewer: ReviewerSettings; promptExists: boolean };
};

function cleanString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value.replace(/[\u0000-\u001F\u007F\u0080-\u009F]/g, "").trim();
  return cleaned && cleaned.length <= FIELD_MAX ? cleaned : null;
}

/** Drop anything invalid from stored settings, e.g. from a hand-edited `workspaces.json`. */
export function sanitizeReviewer(raw: unknown): ReviewerSettings {
  const out: ReviewerSettings = {};
  if (!raw || typeof raw !== "object") return out;
  const row = raw as Record<string, unknown>;
  const account = cleanString(row.account);
  const model = cleanString(row.model);
  if (account && model) {
    out.account = account;
    out.model = model;
    out.mode = MODES.includes(row.mode as ReviewerMode) ? (row.mode as ReviewerMode) : "ask";
  }
  if (ACCESS.includes(row.workspaceAccess as ReviewWorkspaceAccess)) {
    out.workspaceAccess = row.workspaceAccess as ReviewWorkspaceAccess;
  }
  return out;
}

/**
 * Merge a partial update into stored settings. A key that is present with `null`
 * clears that field; an absent key keeps it. `account` and `model` are set or
 * cleared together. The default workspace cannot hold `write` access.
 */
export function applyReviewerPatch(
  current: ReviewerSettings | undefined,
  patch: Record<string, unknown>,
  isDefault: boolean,
): ReviewerSettings | undefined {
  const next = sanitizeReviewer(current);

  if ("account" in patch || "model" in patch) {
    const { account, model } = patch;
    if (account === null && model === null) {
      delete next.account;
      delete next.model;
      delete next.mode;
    } else {
      const a = cleanString(account);
      const m = cleanString(model);
      if (!a || !m) throw new Error("account and model must both be set (or both null)");
      next.account = a;
      next.model = m;
      next.mode ??= "ask";
    }
  }

  if ("mode" in patch && patch.mode !== undefined) {
    if (!MODES.includes(patch.mode as ReviewerMode)) throw new Error('mode must be "ask" or "plan"');
    if (!next.account) throw new Error("mode requires a reviewer account and model");
    next.mode = patch.mode as ReviewerMode;
  }

  if ("workspaceAccess" in patch) {
    const value = patch.workspaceAccess;
    if (value === null) {
      delete next.workspaceAccess;
    } else if (!ACCESS.includes(value as ReviewWorkspaceAccess)) {
      throw new Error('workspaceAccess must be "none", "read" or "write"');
    } else {
      if (isDefault && value === "write") {
        throw new Error("The default workspace cannot grant write access; set it on each workspace");
      }
      next.workspaceAccess = value as ReviewWorkspaceAccess;
    }
  }

  return Object.keys(next).length > 0 ? next : undefined;
}

/** Each of reviewer, workspace access and prompt resolves on its own: workspace, then Default, then fallback. */
export function resolveReviewSettings(input: {
  workspaceId: string;
  own: ReviewerSettings | undefined;
  inherited: ReviewerSettings | undefined;
  ownPrompt: string;
  inheritedPrompt: string;
  promptExists: boolean;
}): ResolvedReviewSettings {
  const isDefault = input.workspaceId === DEFAULT_WORKSPACE_ID;
  const ownSource: ReviewSource = isDefault ? "default" : "workspace";
  const own = sanitizeReviewer(input.own);
  const inherited = isDefault ? {} : sanitizeReviewer(input.inherited);

  let accessValue: ReviewWorkspaceAccess = "none";
  let accessSource: ReviewSource | "builtin" = "builtin";
  let downgraded: true | undefined;
  if (own.workspaceAccess && !(isDefault && own.workspaceAccess === "write")) {
    accessValue = own.workspaceAccess;
    accessSource = ownSource;
  } else if (own.workspaceAccess) {
    downgraded = true;
    accessSource = ownSource;
  } else if (inherited.workspaceAccess === "write") {
    downgraded = true;
    accessSource = "default";
  } else if (inherited.workspaceAccess) {
    accessValue = inherited.workspaceAccess;
    accessSource = "default";
  }

  const pick = own.account ? { s: own, source: ownSource } : inherited.account ? { s: inherited, source: "default" as const } : null;
  const reviewer: ResolvedReviewSettings["reviewer"] = pick
    ? {
        source: pick.source,
        account: pick.s.account!,
        model: pick.s.model!,
        mode: accessValue === "write" ? "agent" : (pick.s.mode ?? "ask"),
      }
    : { source: "none" };

  const prompt: ResolvedReviewSettings["prompt"] = input.ownPrompt.trim()
    ? { source: ownSource, content: input.ownPrompt }
    : !isDefault && input.inheritedPrompt.trim()
      ? { source: "default", content: input.inheritedPrompt }
      : { source: "builtin", content: "" };

  return {
    workspaceId: input.workspaceId,
    reviewer,
    workspaceAccess: { source: accessSource, value: accessValue, ...(downgraded ? { downgraded } : {}) },
    prompt,
    own: { reviewer: own, promptExists: input.promptExists },
  };
}

/** A user workspace's agents can create files, so a symlinked prompt file is refused there. */
async function reviewPromptPath(config: BridgeConfig, id: string): Promise<string> {
  const { dir, isDefault } = await workspaceAgentDir(config, id);
  const file = path.join(dir, REVIEW_PROMPT_NAME);
  if (!isDefault) {
    try {
      if (fs.lstatSync(file).isSymbolicLink()) throw new Error(`${REVIEW_PROMPT_NAME} must not be a symlink`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return file;
}

export async function readReviewPrompt(
  config: BridgeConfig,
  id: string,
): Promise<{ path: string; content: string; exists: boolean }> {
  const file = await reviewPromptPath(config, id);
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) throw new Error(`${REVIEW_PROMPT_NAME} is not a regular file`);
    if (stat.size > REVIEW_PROMPT_MAX_BYTES) throw new Error(`${REVIEW_PROMPT_NAME} is too large (limit 256 KB)`);
    return { path: file, content: fs.readFileSync(file, "utf8"), exists: true };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { path: file, content: "", exists: false };
    throw error;
  }
}

/** Blank content deletes the file so the workspace goes back to inheriting. */
export async function writeReviewPrompt(
  config: BridgeConfig,
  id: string,
  content: unknown,
): Promise<{ path: string; bytes: number; exists: boolean }> {
  if (typeof content !== "string") throw new Error("content must be a string");
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes > REVIEW_PROMPT_MAX_BYTES) throw new Error("Review prompt is too large (limit 256 KB)");
  const file = await reviewPromptPath(config, id);
  keepPromptBackup(file, content);
  if (!content.trim()) {
    fs.rmSync(file, { force: true });
    return { path: file, bytes: 0, exists: false };
  }
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.writeFileSync(tmp, content, "utf8");
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return { path: file, bytes, exists: true };
}

/** Keeps the previous prompt as `.review-prompt.md.bak` (latest only) so an overwrite can be undone. */
function keepPromptBackup(file: string, next: string): void {
  let previous: string;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > REVIEW_PROMPT_MAX_BYTES) return;
    previous = fs.readFileSync(file, "utf8");
  } catch {
    return;
  }
  if (!previous.trim() || previous === next) return;
  const backup = `${file}.bak`;
  fs.rmSync(backup, { force: true });
  fs.writeFileSync(backup, previous, "utf8");
}

function readPromptBackup(file: string): string | undefined {
  try {
    const backup = `${file}.bak`;
    const stat = fs.lstatSync(backup);
    if (!stat.isFile() || stat.size > REVIEW_PROMPT_MAX_BYTES) return undefined;
    return fs.readFileSync(backup, "utf8");
  } catch {
    return undefined;
  }
}

/** `stale` is true when the stored prompt was generated from an AGENTS.md that has since changed. */
export async function reviewPromptProvenance(
  config: BridgeConfig,
  id: string,
  content: string,
): Promise<{ generatedFrom?: string; stale?: boolean }> {
  const marker = parseGeneratedFrom(content);
  if (!marker) return {};
  try {
    const agents = await readWorkspaceAgentsMd(config, id);
    return { generatedFrom: `sha256:${marker}`, stale: !agents.exists || hashAgentsMd(agents.content) !== marker };
  } catch {
    return { generatedFrom: `sha256:${marker}` };
  }
}

export async function getReviewSettings(config: BridgeConfig, id: string): Promise<ResolvedReviewSettings> {
  const records = await listWorkspaces(config);
  const record = records.find((row) => row.id === id);
  if (!record) throw new Error("Workspace not found");
  const defaultRecord = records.find((row) => row.isDefault);
  const own = await readReviewPrompt(config, id);
  const inheritedPrompt =
    record.isDefault || !defaultRecord ? "" : (await readReviewPrompt(config, defaultRecord.id)).content;
  return resolveReviewSettings({
    workspaceId: id,
    own: record.reviewer,
    inherited: defaultRecord?.reviewer,
    ownPrompt: own.content,
    inheritedPrompt,
    promptExists: own.exists,
  });
}

export async function setReviewSettings(
  config: BridgeConfig,
  id: string,
  patch: Record<string, unknown>,
): Promise<ResolvedReviewSettings> {
  await updateWorkspaceReviewer(config, id, (current, record) =>
    applyReviewerPatch(current, patch, record.isDefault),
  );
  return getReviewSettings(config, id);
}

const REVIEW_ROUTE = /^\/api\/workspaces\/([^/]+)\/review-(settings|prompt)$/;

export function reviewApiMatches(req: http.IncomingMessage): boolean {
  const pathname = (req.url ?? "").split("?")[0] ?? "";
  return REVIEW_ROUTE.test(pathname) && (req.method === "GET" || req.method === "PUT");
}

export async function handleReviewApi(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  config: BridgeConfig,
): Promise<void> {
  const pathname = (req.url ?? "").split("?")[0] ?? "";
  const match = REVIEW_ROUTE.exec(pathname);
  const fail = (error: unknown) => {
    const message = error instanceof Error ? error.message : "Invalid request";
    const status = message === "Workspace not found" ? 404 : 400;
    json(res, status, { error: { message, code: status === 404 ? "not_found" : "invalid_request" } });
  };
  if (!match) return fail(new Error("Workspace not found"));
  let id: string;
  try {
    id = decodeURIComponent(match[1]!);
  } catch {
    return fail(new Error("Workspace not found"));
  }
  const kind = match[2];

  try {
    if (!(await getWorkspace(config, id))) throw new Error("Workspace not found");
    if (req.method === "GET") {
      if (kind === "settings") return json(res, 200, await getReviewSettings(config, id));
      const own = await readReviewPrompt(config, id);
      const backup = readPromptBackup(own.path);
      return json(res, 200, {
        ...own,
        ...(await reviewPromptProvenance(config, id, own.content)),
        ...(backup !== undefined ? { backup } : {}),
        resolved: (await getReviewSettings(config, id)).prompt,
      });
    }

    let body: Record<string, unknown>;
    try {
      const raw = kind === "prompt" ? await readBodyLimited(req, REVIEW_PROMPT_MAX_BYTES * 2) : await readBody(req);
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      body = parsed as Record<string, unknown>;
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        return json(res, 413, { error: { message: "Review prompt is too large (limit 256 KB)", code: "payload_too_large" } });
      }
      return json(res, 400, { error: { message: "Invalid JSON", code: "invalid_json" } });
    }
    if (kind === "settings") return json(res, 200, await setReviewSettings(config, id, body));
    json(res, 200, { ok: true, ...(await writeReviewPrompt(config, id, body.content)) });
  } catch (error) {
    fail(error);
  }
}
