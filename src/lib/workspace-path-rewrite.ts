import * as fs from "node:fs";
import * as path from "node:path";

export const WORKSPACE_FILE_B64_PREFIX = "/api/workspace-file/b64/";

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp)$/i;
/** Characters that end a path token in assistant markdown. */
const TOKEN_RE = /^[^\s"'`<>()[\]{}|*,;]+/;
const TOKEN_TO_END_RE = /^[^\s"'`<>()[\]{}|*,;]*$/;
const TRAILING_PUNCT_RE = /[.:!?]+$/;
const LOOKBEHIND_CHARS = 200;

/** `<bridge-file>/abs/path</bridge-file>`: the model's explicit "this is a local file" marker. */
export const BRIDGE_FILE_OPEN = "<bridge-file>";
export const BRIDGE_FILE_CLOSE = "</bridge-file>";
/** An unclosed tag is held back at most this long before it is emitted as plain text. */
const MAX_TAG_CHARS = 4096;

function escapeMarkdownLabel(s: string): string {
  return s.replace(/([\\`*_[\]<>])/g, "\\$1");
}

export function encodeWorkspaceFileToken(fullPath: string): string {
  return Buffer.from(fullPath, "utf8").toString("base64url");
}

export function decodeWorkspaceFileToken(token: string): string | null {
  if (!token || !/^[A-Za-z0-9_-]+$/.test(token)) return null;
  const decoded = Buffer.from(token, "base64url").toString("utf8");
  return decoded && !decoded.includes("\0") ? decoded : null;
}

const VIDEO_EXT_RE = /\.(mp4|webm|mov|ogv)$/i;
const AUDIO_EXT_RE = /\.(mp3|wav|ogg|m4a)$/i;

/** Non-download URLs of audio/video get `inline=1&kind=` so the Chat page embeds a player. */
export function workspaceFileB64Url(fullPath: string, download: boolean): string {
  const url = `${WORKSPACE_FILE_B64_PREFIX}${encodeWorkspaceFileToken(fullPath)}`;
  if (download) return `${url}?download=1`;
  if (VIDEO_EXT_RE.test(fullPath)) return `${url}?inline=1&kind=video`;
  if (AUDIO_EXT_RE.test(fullPath)) return `${url}?inline=1&kind=audio`;
  return url;
}

function normalizeRoot(dir: string): string {
  const r = path.resolve(dir);
  return r.length > 1 ? r.replace(/\/+$/, "") : r;
}

/** Longest-first, deduped roots whose absolute prefix is hidden from chat output. */
function collectRoots(dirs: string[]): string[] {
  const out = new Set<string>();
  for (const dir of dirs) {
    if (!dir) continue;
    const root = normalizeRoot(dir);
    if (root === "/" || root === ".") continue;
    out.add(root);
    try {
      out.add(normalizeRoot(fs.realpathSync(root)));
    } catch {
      /* directory may not exist yet */
    }
  }
  return [...out].sort((a, b) => b.length - a.length);
}

export type WorkspacePathRewriter = {
  /** Feed assistant text; returns the part that is safe to emit now. */
  push(chunk: string): string;
  /** Emit whatever is still held back (end of turn). */
  flush(): string;
};

/**
 * Streaming rewriter for web-chat answers: absolute paths under the session workspace
 * (or the bridge workspace) lose their server prefix, and become links to
 * `/api/workspace-file/b64/<base64url(full path)>` so the Chat page can download them.
 * Code spans and fences only get the shortened path (a link would not render there).
 * `<bridge-file>` tags are always removed; a tagged absolute path becomes a link even
 * outside those roots when `canServe` accepts it.
 */
export function createWorkspacePathRewriter(opts: {
  /** Session workspace dir (agent cwd), tried first. */
  workspaceDir: string;
  /** Bridge `workspace` config, tried after the session dir. */
  bridgeWorkspace?: string;
  /** Only paths this accepts become links; others just lose their prefix. Default: all. */
  canServe?: (fullPath: string) => boolean;
}): WorkspacePathRewriter {
  const canServe = (full: string): boolean => {
    if (!opts.canServe) return true;
    try {
      return opts.canServe(full);
    } catch {
      return false;
    }
  };
  const roots = collectRoots([opts.workspaceDir, opts.bridgeWorkspace ?? ""]);

  const starts: string[] = [BRIDGE_FILE_OPEN];
  for (const r of roots) starts.push(`file://${r}/`, `\`${r}/`, `${r}/`);

  let pending = "";
  let fence = false;
  let inline = false;
  let bracket = 0;
  let ctx = "";

  const holdFrom = (buf: string): number => {
    let hold = buf.length;
    let b = buf.length;
    while (b > 0 && buf[b - 1] === "`") b--;
    // A lone closing backtick of `/path` completes the span; do not hold it.
    const closesSpan = buf.length - b === 1 && starts.some((c) => {
      if (!c.startsWith("`")) return false;
      const k = buf.lastIndexOf(c);
      return k >= 0 && TOKEN_TO_END_RE.test(buf.slice(k + c.length, buf.length - 1));
    });
    if (!closesSpan) hold = Math.min(hold, b);
    for (const c of starts) {
      const eff = closesSpan ? buf.slice(0, -1) : buf;
      for (let len = Math.min(c.length - 1, eff.length); len >= 1; len--) {
        if (c.startsWith(eff.slice(eff.length - len))) {
          hold = Math.min(hold, eff.length - len);
          break;
        }
      }
      const k = buf.lastIndexOf(c);
      if (k >= 0 && TOKEN_TO_END_RE.test(buf.slice(k + c.length))) {
        hold = Math.min(hold, k);
      }
    }
    const tagAt = buf.lastIndexOf(BRIDGE_FILE_OPEN);
    if (tagAt >= 0 && !buf.includes(BRIDGE_FILE_CLOSE, tagAt) && buf.length - tagAt < MAX_TAG_CHARS) {
      hold = Math.min(hold, tagAt);
    }
    return hold;
  };

  const boundaryOk = (seg: string, i: number): boolean => {
    const prev = i > 0 ? seg[i - 1] : ctx.slice(-1);
    return !prev || !/[A-Za-z0-9_.\-~/]/.test(prev);
  };

  const matchRoot = (seg: string, at: number): { root: string; end: number } | null => {
    for (const root of roots) {
      const head = `${root}/`;
      if (!seg.startsWith(head, at)) continue;
      const m = TOKEN_RE.exec(seg.slice(at + head.length));
      if (!m) continue;
      const token = m[0].replace(TRAILING_PUNCT_RE, "");
      if (!token) continue;
      return { root, end: at + head.length + token.length };
    }
    return null;
  };

  const taggedFile = (raw: string, before: string): string => {
    let p = raw;
    if (p.startsWith("file://")) {
      try {
        p = decodeURIComponent(p.slice("file://".length));
      } catch {
        return raw;
      }
    }
    if (!path.isAbsolute(p)) return raw;
    const full = path.normalize(p);
    const root = roots.find((r) => full.startsWith(`${r}/`));
    const label = root ? full.slice(root.length + 1) : full;
    if (fence || inline || bracket > 0 || !canServe(full)) return label;
    if (/\]\($/.test(before)) {
      const isImage = /!\[[^\]\n]*\]\($/.test(before) || IMAGE_EXT_RE.test(full);
      return workspaceFileB64Url(full, !isImage);
    }
    return `[${escapeMarkdownLabel(label)}](${workspaceFileB64Url(full, true)})`;
  };

  const transform = (seg: string): string => {
    let out = "";
    let i = 0;
    while (i < seg.length) {
      const ch = seg[i];

      if (ch === "<" && seg.startsWith(BRIDGE_FILE_OPEN, i)) {
        const from = i + BRIDGE_FILE_OPEN.length;
        const close = seg.indexOf(BRIDGE_FILE_CLOSE, from);
        const raw = close >= 0 ? seg.slice(from, close).trim() : "";
        if (raw && !raw.includes("\n")) {
          out += taggedFile(raw, (ctx + out).slice(-LOOKBEHIND_CHARS));
          i = close + BRIDGE_FILE_CLOSE.length;
          continue;
        }
      }

      if (ch === "\n") {
        inline = false;
        bracket = 0;
        out += ch;
        i++;
        continue;
      }

      if (ch === "`") {
        let j = i;
        while (j < seg.length && seg[j] === "`") j++;
        const run = j - i;
        if (run === 1 && !inline && !fence && bracket === 0) {
          const hit = boundaryOk(seg, i + 1) ? matchRoot(seg, j) : null;
          const rel = hit ? seg.slice(j + hit.root.length + 1, hit.end) : "";
          const full = hit ? `${hit.root}/${rel}` : "";
          if (hit && seg[hit.end] === "`" && canServe(full)) {
            out += `[\`${rel}\`](${workspaceFileB64Url(full, true)})`;
            i = hit.end + 1;
            continue;
          }
        }
        if (run >= 3 && !inline) fence = !fence;
        else if (!fence) inline = !inline;
        out += seg.slice(i, j);
        i = j;
        continue;
      }

      let at = i;
      let hit: { root: string; end: number } | null = null;
      if (boundaryOk(seg, i)) {
        if (seg.startsWith("file://", i)) at = i + "file://".length;
        hit = matchRoot(seg, at);
        if (!hit && at !== i) at = i;
      }
      if (hit) {
        const rel = seg.slice(at + hit.root.length + 1, hit.end);
        const full = `${hit.root}/${rel}`;
        const before = (ctx + out).slice(-LOOKBEHIND_CHARS);
        if (!canServe(full)) {
          out += rel;
        } else if (!fence && !inline && /\]\($/.test(before)) {
          const isImage = /!\[[^\]\n]*\]\($/.test(before) || IMAGE_EXT_RE.test(rel);
          out += workspaceFileB64Url(full, !isImage);
        } else if (!fence && !inline && bracket === 0) {
          out += `[${rel}](${workspaceFileB64Url(full, true)})`;
        } else {
          out += rel;
        }
        i = hit.end;
        continue;
      }

      if (!fence && !inline) {
        if (ch === "[") bracket++;
        else if (ch === "]" && bracket > 0) bracket--;
      }
      out += ch;
      i++;
    }
    ctx = (ctx + seg).slice(-LOOKBEHIND_CHARS);
    return out;
  };

  return {
    push(chunk: string): string {
      pending += chunk;
      const cut = holdFrom(pending);
      if (cut <= 0) return "";
      const seg = pending.slice(0, cut);
      pending = pending.slice(cut);
      return transform(seg);
    },
    flush(): string {
      if (!pending) return "";
      const seg = pending;
      pending = "";
      return transform(seg);
    },
  };
}
