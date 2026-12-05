import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

import type { BridgeConfig } from "./config.js";
import { OUTPUTS_DIR, UPLOADS_DIR } from "./chat-attachments.js";
import { json } from "./http.js";
import { userWorkspacesRoot } from "./workspaces.js";
import {
  WORKSPACE_FILE_B64_PREFIX,
  decodeWorkspaceFileToken,
} from "./workspace-path-rewrite.js";

const IMAGE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
]);

/** Served only as download / attachment — not with inline=1 in browser (XSS). */
const INLINE_BLOCKED_EXTENSIONS = new Set([
  ".html",
  ".htm",
  ".svg",
  ".xml",
]);

const DOWNLOAD_EXTENSIONS = new Set([
  ".pdf",
  ".zip",
  ".gz",
  ".tar",
  ".csv",
  ".json",
  ".md",
  ".txt",
  ".html",
  ".htm",
  ".xml",
  ".doc",
  ".docx",
  ".xls",
  ".xlsx",
  ".ppt",
  ".pptx",
  ".mp4",
  ".webm",
  ".mp3",
  ".wav",
  ".ogg",
  ".m4a",
  ".mov",
  ".ogv",
]);

/** Audio/video that `?inline=1` may play in the browser (not an XSS vector). */
const MEDIA_EXTENSIONS = new Set([
  ".mp4",
  ".webm",
  ".mov",
  ".ogv",
  ".mp3",
  ".wav",
  ".ogg",
  ".m4a",
]);

const MIME: Record<string, string> = {
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".ogv": "video/ogg",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".csv": "text/csv",
  ".json": "application/json",
  ".md": "text/markdown",
  ".txt": "text/plain",
  ".html": "text/html",
  ".htm": "text/html",
  ".xml": "application/xml",
};

export const MAX_WORKSPACE_FILE_SERVE_BYTES = 100 * 1024 * 1024;

const BLOCKED_BASENAMES = new Set([
  ".env",
  "auth.json",
  "id_rsa",
  "id_dsa",
  "id_ed25519",
]);

const BLOCKED_PATH_SEGMENTS = new Set([".git", "node_modules"]);

export type WorkspaceFileServeMode = "inline-image" | "download";

function realRoot(root: string): string {
  try {
    return fs.existsSync(root) ? fs.realpathSync(root) : path.resolve(root);
  } catch {
    return path.resolve(root);
  }
}

function isUnderRoot(resolvedFile: string, root: string): boolean {
  const rootReal = realRoot(root);
  const rel = path.relative(rootReal, resolvedFile);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function pathHasBlockedSegment(resolvedPath: string): boolean {
  const parts = resolvedPath.split(path.sep);
  return parts.some((p) => BLOCKED_PATH_SEGMENTS.has(p));
}

/** Secrets / VCS / dependency paths that are never served or auto-deleted. */
export function isSensitiveWorkspacePath(resolvedPath: string): boolean {
  return isBlockedBasename(resolvedPath) || pathHasBlockedSegment(resolvedPath);
}

function isBlockedBasename(resolvedPath: string): boolean {
  const base = path.basename(resolvedPath).toLowerCase();
  if (BLOCKED_BASENAMES.has(base)) return true;
  if (base.endsWith(".pem") || base.endsWith(".key")) return true;
  return false;
}

function managedDirRoot(workspaceDir: string, relDir: string): string {
  return path.join(realRoot(workspaceDir), relDir);
}

function isUnderUploadsDir(resolvedPath: string, workspaceDir: string): boolean {
  return isUnderRoot(resolvedPath, managedDirRoot(workspaceDir, UPLOADS_DIR));
}

function isUnderOutputsDir(resolvedPath: string, workspaceDir: string): boolean {
  return isUnderRoot(resolvedPath, managedDirRoot(workspaceDir, OUTPUTS_DIR));
}

function isUnderManagedDir(resolvedPath: string, workspaceDir: string): boolean {
  return (
    isUnderUploadsDir(resolvedPath, workspaceDir) ||
    isUnderOutputsDir(resolvedPath, workspaceDir)
  );
}

const UPLOAD_SEGMENTS = UPLOADS_DIR.split("/");
const OUTPUT_SEGMENTS = OUTPUTS_DIR.split("/");

/** `workspaces/ws_…/.cursor-api-proxy/{uploads,outputs}` beside the sessions log. */
function userWorkspaceManagedKind(
  resolvedPath: string,
  config: BridgeConfig,
): "uploads" | "outputs" | null {
  const rootReal = realRoot(userWorkspacesRoot(config));
  const rel = path.relative(rootReal, resolvedPath);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  const parts = rel.split(path.sep);
  if (parts.length < 4) return null;
  if (!/^ws_[0-9a-f]{16}$/.test(parts[0] ?? "")) return null;
  const kind = parts[2];
  const head = [parts[1], kind];
  if (head[0] === UPLOAD_SEGMENTS[0] && kind === UPLOAD_SEGMENTS[1]) return "uploads";
  if (head[0] === OUTPUT_SEGMENTS[0] && kind === OUTPUT_SEGMENTS[1]) return "outputs";
  return null;
}

/** Chat uploads are often stored without an extension (`…-upload`). */
function sniffImageMime(filePath: string): string | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(16);
    const n = fs.readSync(fd, buf, 0, 16, 0);
    const b = buf.subarray(0, n);
    if (
      b.length >= 8 &&
      b[0] === 0x89 &&
      b[1] === 0x50 &&
      b[2] === 0x4e &&
      b[3] === 0x47 &&
      b[4] === 0x0d &&
      b[5] === 0x0a &&
      b[6] === 0x1a &&
      b[7] === 0x0a
    ) {
      return "image/png";
    }
    if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
    if (b.length >= 6) {
      const sig = b.subarray(0, 6).toString("ascii");
      if (sig === "GIF87a" || sig === "GIF89a") return "image/gif";
    }
    if (
      b.length >= 12 &&
      b.subarray(0, 4).toString("ascii") === "RIFF" &&
      b.subarray(8, 12).toString("ascii") === "WEBP"
    ) {
      return "image/webp";
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function isCursorProjectAsset(resolvedPath: string): boolean {
  const home = os.homedir();
  if (!isUnderRoot(resolvedPath, home)) return false;
  const rel = path.relative(realRoot(home), resolvedPath);
  return /^\.cursor\/projects\/[^/]+\/assets\//.test(rel);
}

/** Resolve a client path (absolute, relative, or file://) against the bridge workspace. */
export function resolveWorkspaceFilePath(
  rawPath: string,
  config: BridgeConfig,
): string | null {
  let p = rawPath.trim();
  if (!p) return null;

  if (p.startsWith("file://")) {
    try {
      p = decodeURIComponent(p.slice("file://".length));
    } catch {
      return null;
    }
  }

  const candidate = path.isAbsolute(p)
    ? path.normalize(p)
    : path.resolve(config.workspace, p);

  try {
    return fs.realpathSync(candidate);
  } catch {
    return null;
  }
}

export function classifyWorkspaceFile(
  resolvedPath: string,
  config: BridgeConfig,
): WorkspaceFileServeMode | null {
  const ext = path.extname(resolvedPath).toLowerCase();
  if (isBlockedBasename(resolvedPath) || pathHasBlockedSegment(resolvedPath)) {
    return null;
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolvedPath);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size > MAX_WORKSPACE_FILE_SERVE_BYTES) return null;

  const userKind = userWorkspaceManagedKind(resolvedPath, config);
  const managed =
    isUnderManagedDir(resolvedPath, config.workspace) || userKind !== null;
  const inUserWorkspace = isUnderRoot(resolvedPath, userWorkspacesRoot(config));

  if (ext === ".svg") {
    if (isUnderUploadsDir(resolvedPath, config.workspace) || userKind === "uploads") {
      return "download";
    }
    if (isUnderRoot(resolvedPath, config.workspace)) return "inline-image";
    if (isUnderOutputsDir(resolvedPath, config.workspace) || userKind === "outputs") {
      return "inline-image";
    }
    if (isCursorProjectAsset(resolvedPath)) return "inline-image";
    if (inUserWorkspace) return "download";
    return null;
  }

  if (IMAGE_EXTENSIONS.has(ext)) {
    if (isUnderRoot(resolvedPath, config.workspace)) return "inline-image";
    if (managed || inUserWorkspace) return "inline-image";
    if (isCursorProjectAsset(resolvedPath)) return "inline-image";
    return null;
  }

  if (managed && !ext && sniffImageMime(resolvedPath)) return "inline-image";

  if (managed || inUserWorkspace) return "download";
  if (isCursorProjectAsset(resolvedPath)) return "download";
  if (isUnderRoot(resolvedPath, config.workspace) && DOWNLOAD_EXTENSIONS.has(ext)) {
    return "download";
  }

  return null;
}

/** @deprecated Use classifyWorkspaceFile */
export function isAllowedWorkspaceFile(
  resolvedPath: string,
  config: BridgeConfig,
): boolean {
  return classifyWorkspaceFile(resolvedPath, config) === "inline-image";
}

export function workspaceFileUrlForPath(filePath: string, download = false): string {
  const base = `/api/workspace-file?path=${encodeURIComponent(filePath)}`;
  return download ? `${base}&download=1` : base;
}

export function workspaceFileMatches(req: http.IncomingMessage): boolean {
  const pathname = (req.url ?? "").split("?")[0] ?? "";
  return (
    req.method === "GET" &&
    (pathname === "/api/workspace-file" || pathname.startsWith(WORKSPACE_FILE_B64_PREFIX))
  );
}

function mimeForPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (MIME[ext]) return MIME[ext];
  if (!ext) return sniffImageMime(filePath) ?? "application/octet-stream";
  return "application/octet-stream";
}

/** Parses a single-range `Range: bytes=a-b` header; null = serve whole file, "invalid" = 416. */
function parseByteRange(
  header: string | undefined,
  size: number,
): { start: number; end: number } | "invalid" | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec((header ?? "").trim());
  if (!m || (m[1] === "" && m[2] === "")) return null;
  let start: number;
  let end: number;
  if (m[1] === "") {
    const suffix = Number(m[2]);
    if (suffix <= 0) return "invalid";
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || start > end) return "invalid";
  return { start, end };
}

/** RFC 6266 attachment header: ASCII fallback plus UTF-8 `filename*` (Node rejects non-ASCII header values). */
export function contentDispositionAttachment(name: string): string {
  const fallback = name.replace(/[^\x20-\x7e]|["\\]/g, "_");
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

function serveFile(
  res: http.ServerResponse,
  filePath: string,
  mode: WorkspaceFileServeMode,
  forceDownload: boolean,
  forceInline = false,
  rangeHeader?: string,
): void {
  fs.stat(filePath, (err, stat) => {
    try {
      writeFileResponse(res, filePath, mode, forceDownload, forceInline, rangeHeader, err, stat);
    } catch (e) {
      console.error(`[workspace-file] failed to serve ${filePath}:`, e);
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end("internal error\n");
      } else {
        res.destroy();
      }
    }
  });
}

function writeFileResponse(
  res: http.ServerResponse,
  filePath: string,
  mode: WorkspaceFileServeMode,
  forceDownload: boolean,
  forceInline: boolean,
  rangeHeader: string | undefined,
  err: NodeJS.ErrnoException | null,
  stat: fs.Stats,
): void {
  const ext = path.extname(filePath).toLowerCase();
  const mime = mimeForPath(filePath);
  const inlineOk =
    forceInline && mode === "download" && (ext === ".pdf" || MEDIA_EXTENSIONS.has(ext));
  const asDownload = forceDownload || (mode === "download" && !inlineOk);
  if (err || !stat.isFile()) {
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found\n");
    return;
  }
  const headers: http.OutgoingHttpHeaders = {
    "content-type": mime,
    "content-length": stat.size,
    "cache-control": "public, max-age=3600",
    "x-content-type-options": "nosniff",
  };
  if (asDownload) {
    headers["content-disposition"] = contentDispositionAttachment(path.basename(filePath));
  } else if (inlineOk || (!IMAGE_EXTENSIONS.has(ext) && mode !== "inline-image")) {
    headers["content-disposition"] = "inline";
  }
  let range: { start: number; end: number } | null = null;
  if (!asDownload && MEDIA_EXTENSIONS.has(ext)) {
    headers["accept-ranges"] = "bytes";
    const parsed = parseByteRange(rangeHeader, stat.size);
    if (parsed === "invalid") {
      res.writeHead(416, { "content-range": `bytes */${stat.size}` });
      res.end();
      return;
    }
    range = parsed;
  }
  if (range) {
    headers["content-range"] = `bytes ${range.start}-${range.end}/${stat.size}`;
    headers["content-length"] = range.end - range.start + 1;
    res.writeHead(206, headers);
    fs.createReadStream(filePath, { start: range.start, end: range.end }).pipe(res);
    return;
  }
  res.writeHead(200, headers);
  fs.createReadStream(filePath).pipe(res);
}

export function handleWorkspaceFile(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  config: BridgeConfig,
): void {
  const url = req.url ?? "";
  const qIdx = url.indexOf("?");
  const query = qIdx >= 0 ? url.slice(qIdx + 1) : "";
  const pathname = qIdx >= 0 ? url.slice(0, qIdx) : url;
  const params = new URLSearchParams(query);
  let rawPath: string | null;
  if (pathname.startsWith(WORKSPACE_FILE_B64_PREFIX)) {
    rawPath = decodeWorkspaceFileToken(pathname.slice(WORKSPACE_FILE_B64_PREFIX.length));
    if (!rawPath) {
      json(res, 400, {
        error: { message: "invalid base64url path token", code: "invalid_request" },
      });
      return;
    }
  } else {
    rawPath = params.get("path");
  }
  if (!rawPath) {
    json(res, 400, {
      error: { message: "path query parameter required", code: "invalid_request" },
    });
    return;
  }

  const forceDownload = params.get("download") === "1";
  const wantInline = params.get("inline") === "1";
  const resolved = resolveWorkspaceFilePath(rawPath, config);
  if (!resolved) {
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found\n");
    return;
  }

  const mode = classifyWorkspaceFile(resolved, config);
  if (!mode) {
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found\n");
    return;
  }
  const ext = path.extname(resolved).toLowerCase();
  if (wantInline && INLINE_BLOCKED_EXTENSIONS.has(ext)) {
    const trustedSvgInline = ext === ".svg" && mode === "inline-image";
    if (!trustedSvgInline) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found\n");
      return;
    }
  }
  if (forceDownload && mode === "inline-image") {
    serveFile(res, resolved, "download", true);
    return;
  }
  const rangeHeader =
    typeof req.headers.range === "string" ? req.headers.range : undefined;
  serveFile(res, resolved, mode, forceDownload, wantInline, rangeHeader);
}
