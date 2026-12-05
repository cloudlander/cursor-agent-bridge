import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import {
  collectReferencedManagedPaths,
  managedStorageRoots,
} from "./chat-attachments.js";
import type { BridgeConfig } from "./config.js";
import {
  addWebThread,
  deleteWebThread,
  displayWebThreadTitle,
  PLACEHOLDER_CHAT_TITLE,
  readWorkspaceChatStore,
  relocateWebThread,
  type WebChatThread,
} from "./chat-store.js";
import { getGeneration } from "./web-chat-generation.js";
import { isSensitiveWorkspacePath } from "./workspace-file.js";
import { decodeWorkspaceFileToken } from "./workspace-path-rewrite.js";
import {
  AGENTS_MD_NAME,
  getWorkspace,
  listWorkspaces,
  resolveAgentWorkspace,
} from "./workspaces.js";

export class ChatMoveError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly code: string,
  ) {
    super(message);
  }
}

function realOrResolved(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function isInside(root: string, file: string): boolean {
  const rel = path.relative(root, file);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function uniqueDestPath(dest: string): string {
  if (!fs.existsSync(dest)) return dest;
  const { dir, name, ext } = path.parse(dest);
  for (let i = 1; ; i++) {
    const candidate = path.join(dir, `${name}-${i}${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
}

function jsonEscaped(s: string): string {
  return JSON.stringify(s).slice(1, -1);
}

/** Replace old file locations (absolute, URL-encoded and workspace-relative) inside a thread. */
function rewriteThreadPaths(
  thread: WebChatThread,
  moved: CopiedFile[],
  srcDir: string,
): WebChatThread {
  let json = JSON.stringify(thread);
  // Two passes through placeholders so a new name that equals another file's old name
  // (same-workspace copies: `a.png` -> `a-1.png`) is not rewritten twice.
  const pending: Array<{ marker: string; to: string }> = [];
  const swap = (old: string, to: string) => {
    const marker = `@@chat-move-${pending.length}@@`;
    pending.push({ marker, to });
    json = json.split(old).join(marker);
  };
  moved.forEach((m) => {
    const oldForms = new Set([m.from, path.join(srcDir, m.fromRel)]);
    for (const old of oldForms) {
      swap(jsonEscaped(old), jsonEscaped(m.to));
      swap(encodeURIComponent(old), encodeURIComponent(m.to));
    }
    if (m.fromRel !== m.toRel) {
      swap(
        jsonEscaped(m.fromRel.split(path.sep).join("/")),
        jsonEscaped(m.toRel.split(path.sep).join("/")),
      );
    }
  });
  for (const { marker, to } of pending) json = json.split(marker).join(to);
  return JSON.parse(json) as WebChatThread;
}

const MIN_LEADING_WORD_LENGTH = 3;

/** Title without the "…" a truncated auto-title ends with; "" when it cannot name a file. */
function matchableTitle(thread: WebChatThread): string {
  const title = displayWebThreadTitle(thread);
  if (title === PLACEHOLDER_CHAT_TITLE) return "";
  const prefix = title.endsWith("…") ? title.slice(0, -1) : title;
  return prefix.includes("/") || prefix.includes("\0") ? "" : prefix;
}

/**
 * An entry belongs to a chat when its name starts with the whole title, or starts
 * with the title's first word followed by a separator (or nothing): "Report a b c"
 * matches `Report.md` and `Report-data/`, but not `Reports`. Case-sensitive.
 */
function entryMatchesTitle(name: string, title: string): boolean {
  if (!title) return false;
  if (name.startsWith(title)) return true;
  const word = title.split(/\s+/)[0] ?? "";
  if (word.length < MIN_LEADING_WORD_LENGTH || !name.startsWith(word)) return false;
  const next = name.charAt(word.length);
  return next === "" || /[^\p{L}\p{N}]/u.test(next);
}

/**
 * Top-level entries of a workspace directory named like the chat (see
 * `entryMatchesTitle`). Dot entries and AGENTS.md are never touched, and an entry
 * that also matches another chat in the workspace is left alone.
 */
export function sessionNamedEntries(
  workspaceDir: string,
  thread: WebChatThread,
  otherThreads: WebChatThread[],
): string[] {
  const title = matchableTitle(thread);
  if (!title) return [];
  const otherTitles = otherThreads.map(matchableTitle);
  let names: string[];
  try {
    names = fs.readdirSync(workspaceDir);
  } catch {
    return [];
  }
  return names
    .filter(
      (n) =>
        !n.startsWith(".") &&
        n !== AGENTS_MD_NAME &&
        entryMatchesTitle(n, title) &&
        !otherTitles.some((t) => entryMatchesTitle(n, t)),
    )
    .map((n) => path.join(workspaceDir, n));
}

function moveEntry(from: string, to: string): void {
  try {
    fs.renameSync(from, to);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e;
    fs.cpSync(from, to, { recursive: true, errorOnExist: true });
    fs.rmSync(from, { recursive: true, force: true });
  }
}

type CopiedFile = { from: string; to: string; fromRel: string; toRel: string };

/** Copy the uploads/outputs a thread links into `dstDir`; each copy is pushed to `copied` as it lands so the caller can roll back. */
function copyManagedFiles(
  thread: WebChatThread,
  srcDir: string,
  dstDir: string,
  copied: CopiedFile[],
): void {
  const managedRoots = managedStorageRoots(srcDir).map(realOrResolved);
  const files = [...collectReferencedManagedPaths([thread], srcDir)].filter((f) =>
    managedRoots.some((root) => isInside(root, f)),
  );
  for (const file of files) {
    const fromRel = path.relative(srcDir, file);
    const dest = uniqueDestPath(path.join(dstDir, fromRel));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(file, dest, fs.constants.COPYFILE_FICLONE);
    copied.push({ from: file, to: dest, fromRel, toRel: path.relative(dstDir, dest) });
  }
}

export type MoveChatResult = {
  workspaceId: string;
  threadId: string;
  movedFiles: number;
  /** Workspace entries named after the chat that moved with it. */
  movedNamedEntries: number;
};

/**
 * Existing files under the chat's own workspace that its messages link via
 * `/api/workspace-file/b64/<token>`, minus files other chats still reference.
 */
function b64DownloadFiles(
  thread: WebChatThread,
  otherThreads: WebChatThread[],
  workspaceDir: string,
): string[] {
  const tokens = new Set<string>();
  for (const m of JSON.stringify(thread).matchAll(/\/api\/workspace-file\/b64\/([A-Za-z0-9_-]+)/g)) {
    tokens.add(m[1]);
  }
  if (tokens.size === 0) return [];
  const shared = collectReferencedManagedPaths(otherThreads, workspaceDir);
  const files = new Set<string>();
  for (const token of tokens) {
    const decoded = decodeWorkspaceFileToken(token);
    if (!decoded || !path.isAbsolute(decoded)) continue;
    let real: string;
    try {
      real = fs.realpathSync(decoded);
      if (!fs.statSync(real).isFile()) continue;
    } catch {
      continue;
    }
    if (
      !isInside(workspaceDir, real) ||
      real === path.join(workspaceDir, AGENTS_MD_NAME) ||
      isSensitiveWorkspacePath(real) ||
      shared.has(real)
    ) {
      continue;
    }
    files.add(real);
  }
  return [...files];
}

/** Delete a web chat plus workspace files/directories named after it. */
export async function deleteChatWithFiles(
  config: BridgeConfig,
  id: string,
  workspaceId?: string,
): Promise<boolean> {
  const records = workspaceId
    ? [await getWorkspace(config, workspaceId)]
    : await listWorkspaces(config);
  for (const record of records) {
    if (!record) continue;
    const store = await readWorkspaceChatStore(config, record.id);
    const thread = store.threads.find((t) => t.id === id);
    if (!thread) continue;
    const { workspaceDir } = await resolveAgentWorkspace(config, {
      workspaceId: record.id,
      chatOnly: false,
      fromWebChat: true,
    });
    const entries = sessionNamedEntries(
      realOrResolved(workspaceDir),
      thread,
      store.threads.filter((t) => t.id !== id),
    );
    const downloadFiles = b64DownloadFiles(
      thread,
      store.threads.filter((t) => t.id !== id),
      realOrResolved(workspaceDir),
    );
    if (!(await deleteWebThread(config, id, record.id))) return false;
    for (const file of downloadFiles) fs.rmSync(file, { force: true });
    for (const entry of entries) fs.rmSync(entry, { recursive: true, force: true });
    return true;
  }
  return deleteWebThread(config, id, workspaceId);
}

/**
 * Move a web chat and the uploads/outputs it references into another workspace.
 * Files still referenced by other chats in the source workspace are copied, not removed.
 */
export async function moveChatToWorkspace(
  config: BridgeConfig,
  opts: { threadId: string; fromWorkspaceId: string; toWorkspaceId: string },
): Promise<MoveChatResult> {
  const { threadId, fromWorkspaceId, toWorkspaceId } = opts;
  if (fromWorkspaceId === toWorkspaceId) {
    throw new ChatMoveError("Chat is already in this workspace", 400, "invalid_request");
  }
  const [from, to] = await Promise.all([
    getWorkspace(config, fromWorkspaceId),
    getWorkspace(config, toWorkspaceId),
  ]);
  if (!from || !to) {
    throw new ChatMoveError("Workspace not found", 404, "not_found");
  }
  if (getGeneration(threadId)?.status === "running") {
    throw new ChatMoveError("Stop the running reply before moving this chat", 409, "chat_busy");
  }

  const srcStore = await readWorkspaceChatStore(config, from.id);
  const thread = srcStore.threads.find((t) => t.id === threadId);
  if (!thread) {
    throw new ChatMoveError("Chat not found in the source workspace", 404, "not_found");
  }

  const [src, dst] = await Promise.all(
    [from, to].map((w) =>
      resolveAgentWorkspace(config, { workspaceId: w.id, chatOnly: false, fromWebChat: true }),
    ),
  );
  const srcDir = realOrResolved(src.workspaceDir);
  const dstDir = realOrResolved(dst.workspaceDir);

  const stillShared = collectReferencedManagedPaths(
    srcStore.threads.filter((t) => t.id !== threadId),
    srcDir,
  );

  const copied: CopiedFile[] = [];
  let named: string[] = [];
  try {
    copyManagedFiles(thread, srcDir, dstDir, copied);
    named = sessionNamedEntries(
      srcDir,
      thread,
      srcStore.threads.filter((t) => t.id !== threadId),
    ).filter((e) => e !== dstDir && !isInside(e, dstDir));
    const moved = rewriteThreadPaths(thread, copied, srcDir);
    await relocateWebThread(config, {
      fromWorkspaceId: from.id,
      toWorkspaceId: to.id,
      thread: moved,
    });
  } catch (e) {
    for (const c of copied) fs.rmSync(c.to, { force: true });
    throw e;
  }

  for (const c of copied) {
    if (!stillShared.has(c.from)) fs.rmSync(c.from, { force: true });
  }
  for (const entry of named) {
    fs.mkdirSync(dstDir, { recursive: true });
    moveEntry(entry, uniqueDestPath(path.join(dstDir, path.basename(entry))));
  }
  return { workspaceId: to.id, threadId, movedFiles: copied.length, movedNamedEntries: named.length };
}

export type CopyChatResult = {
  workspaceId: string;
  /** Id of the new chat. */
  threadId: string;
  copiedFiles: number;
};

/**
 * Copy a web chat and the uploads/outputs it references into a workspace, which may be
 * the chat's own. The source chat and its files stay; the copy gets a new id, and a
 * copy within the same workspace is titled "<title> (copy)".
 */
export async function copyChatToWorkspace(
  config: BridgeConfig,
  opts: { threadId: string; fromWorkspaceId: string; toWorkspaceId: string },
): Promise<CopyChatResult> {
  const { threadId, fromWorkspaceId, toWorkspaceId } = opts;
  const [from, to] = await Promise.all([
    getWorkspace(config, fromWorkspaceId),
    getWorkspace(config, toWorkspaceId),
  ]);
  if (!from || !to) {
    throw new ChatMoveError("Workspace not found", 404, "not_found");
  }
  if (getGeneration(threadId)?.status === "running") {
    throw new ChatMoveError("Stop the running reply before copying this chat", 409, "chat_busy");
  }

  const srcStore = await readWorkspaceChatStore(config, from.id);
  const thread = srcStore.threads.find((t) => t.id === threadId);
  if (!thread) {
    throw new ChatMoveError("Chat not found in the source workspace", 404, "not_found");
  }

  const [src, dst] = await Promise.all(
    [from, to].map((w) =>
      resolveAgentWorkspace(config, { workspaceId: w.id, chatOnly: false, fromWebChat: true }),
    ),
  );
  const srcDir = realOrResolved(src.workspaceDir);
  const dstDir = realOrResolved(dst.workspaceDir);

  const copied: CopiedFile[] = [];
  const now = Date.now();
  const copy: WebChatThread = {
    ...thread,
    id: crypto.randomUUID(),
    title:
      from.id === to.id ? `${displayWebThreadTitle(thread)} (copy)` : thread.title,
    pinned: false,
    createdAt: now,
    updatedAt: now,
  };
  try {
    copyManagedFiles(thread, srcDir, dstDir, copied);
    await addWebThread(config, to.id, rewriteThreadPaths(copy, copied, srcDir));
  } catch (e) {
    for (const c of copied) fs.rmSync(c.to, { force: true });
    throw e;
  }
  return { workspaceId: to.id, threadId: copy.id, copiedFiles: copied.length };
}
