import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import type { BridgeConfig } from "./config.js";

const execFileAsync = promisify(execFile);

export const DEFAULT_UPSTREAM_REPO =
  "https://github.com/anyrobert/cursor-api-proxy.git";
export const DEFAULT_SYNC_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_FIRST_RUN_DELAY_MS = 120_000;

export type UpstreamSyncBannerKind = "success" | "error" | "info";

export type UpstreamSyncBanner = {
  id: string;
  kind: UpstreamSyncBannerKind;
  title: string;
  detail?: string;
  /** Link shown as the primary action (e.g. the Chat page, where the skill is invoked). */
  href?: string;
  actionLabel?: string;
  upstreamTag?: string;
  dismissed?: boolean;
  createdAt: string;
};

export type UpstreamSyncState = {
  enabled: boolean;
  lastCheckAt?: string;
  lastOutcome?: "up-to-date" | "update-available" | "failure" | "disabled";
  upstreamTag?: string;
  localVersion?: string;
  needsSync?: boolean;
  message?: string;
  error?: string;
  banner?: UpstreamSyncBanner;
  running?: boolean;
};

export type UpstreamSyncOptions = {
  enabled: boolean;
  intervalMs: number;
  firstRunDelayMs: number;
  upstreamRepo: string;
};

export type UpstreamSyncCheckResult = {
  outcome: "up-to-date" | "update-available" | "disabled" | "failure";
  message: string;
  upstreamTag?: string;
  localVersion?: string;
};

let schedulerTimer: ReturnType<typeof setTimeout> | undefined;
let intervalTimer: ReturnType<typeof setInterval> | undefined;
let checkRunning = false;

function bridgePackageRoot(): string {
  const fromEnv = process.env.CURSOR_API_PROXY_ROOT?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  return path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    "..",
  );
}

export function stateFilePath(config: BridgeConfig): string {
  const dir = path.dirname(config.sessionsLogPath);
  return path.join(dir, "upstream-sync.json");
}

export function loadUpstreamSyncOptions(
  env: NodeJS.ProcessEnv = process.env,
): UpstreamSyncOptions {
  const enabled = /^(1|true|yes|on)$/i.test(
    String(env.CURSOR_BRIDGE_UPSTREAM_SYNC ?? "").trim(),
  );
  const intervalMs = parsePositiveInt(
    env.CURSOR_BRIDGE_UPSTREAM_SYNC_INTERVAL_MS,
    DEFAULT_SYNC_INTERVAL_MS,
  );
  const firstRunDelayMs = parsePositiveInt(
    env.CURSOR_BRIDGE_UPSTREAM_SYNC_FIRST_DELAY_MS,
    DEFAULT_FIRST_RUN_DELAY_MS,
  );
  const upstreamRepo =
    env.CURSOR_BRIDGE_UPSTREAM_SYNC_REPO?.trim() || DEFAULT_UPSTREAM_REPO;
  return {
    enabled,
    intervalMs,
    firstRunDelayMs,
    upstreamRepo,
  };
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw?.trim()) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.round(n);
}

export function parseSemver(version: string): [number, number, number] | null {
  const m = version.trim().replace(/^v/i, "").match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;
  for (let i = 0; i < 3; i++) {
    if (pa[i]! < pb[i]!) return -1;
    if (pa[i]! > pb[i]!) return 1;
  }
  return 0;
}

export function pickLatestSemverTag(tags: string[]): string | undefined {
  let best: string | undefined;
  for (const tag of tags) {
    if (!parseSemver(tag)) continue;
    if (!best || compareSemver(tag, best) > 0) best = tag;
  }
  return best;
}

export function readLocalPackageVersion(repoRoot: string): string {
  try {
    const raw = fs.readFileSync(
      path.join(repoRoot, "package.json"),
      "utf8",
    );
    const pkg = JSON.parse(raw) as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : "unknown";
  } catch {
    return "unknown";
  }
}

export function readUpstreamSyncState(config: BridgeConfig): UpstreamSyncState {
  const file = stateFilePath(config);
  const opts = loadUpstreamSyncOptions();
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as UpstreamSyncState;
    return { ...raw, enabled: opts.enabled };
  } catch {
    return { enabled: opts.enabled };
  }
}

export function writeUpstreamSyncState(
  config: BridgeConfig,
  state: UpstreamSyncState,
): void {
  const file = stateFilePath(config);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const opts = loadUpstreamSyncOptions();
  fs.writeFileSync(
    file,
    JSON.stringify({ ...state, enabled: opts.enabled }, null, 2),
    "utf8",
  );
}

function newBanner(
  kind: UpstreamSyncBannerKind,
  title: string,
  detail?: string,
  href?: string,
  actionLabel?: string,
  upstreamTag?: string,
): UpstreamSyncBanner {
  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    kind,
    title,
    detail,
    href,
    actionLabel,
    upstreamTag,
    dismissed: false,
    createdAt: new Date().toISOString(),
  };
}

export async function fetchLatestUpstreamTag(
  repoUrl: string,
): Promise<string | undefined> {
  const { stdout } = await execFileAsync("git", [
    "ls-remote",
    "--tags",
    "--refs",
    repoUrl,
    "v*",
  ], { maxBuffer: 16 * 1024 * 1024 });
  const tags: string[] = [];
  for (const line of stdout.split("\n")) {
    const parts = line.trim().split(/\s+/);
    const ref = parts[1];
    if (!ref?.startsWith("refs/tags/")) continue;
    const tag = ref.slice("refs/tags/".length);
    if (tag.endsWith("^{}")) continue;
    tags.push(tag);
  }
  return pickLatestSemverTag(tags);
}

/**
 * The bridge only ever checks whether upstream is newer. The sync itself is
 * done by the human / the built-in upstream-sync skill — never here.
 */
export async function checkUpstreamVersion(
  config: BridgeConfig,
  opts: UpstreamSyncOptions = loadUpstreamSyncOptions(),
  fetchTag: (repoUrl: string) => Promise<string | undefined> = fetchLatestUpstreamTag,
): Promise<UpstreamSyncCheckResult> {
  if (checkRunning) {
    return { outcome: "failure", message: "Upstream check already running" };
  }
  checkRunning = true;
  const repoRoot = bridgePackageRoot();
  let state = readUpstreamSyncState(config);
  state = {
    ...state,
    running: true,
    lastCheckAt: new Date().toISOString(),
    error: undefined,
  };
  writeUpstreamSyncState(config, state);

  try {
    if (!opts.enabled) {
      return { outcome: "disabled", message: "Upstream sync is disabled" };
    }

    const localVersion = readLocalPackageVersion(repoRoot);
    let upstreamTag: string | undefined;
    try {
      upstreamTag = await fetchTag(opts.upstreamRepo);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { outcome: "failure", message: msg };
    }
    if (!upstreamTag) {
      return { outcome: "failure", message: "Could not resolve upstream semver tag" };
    }

    const needsSync = compareSemver(upstreamTag, localVersion) > 0;
    const prev = state.banner;
    const banner = needsSync
      ? prev && prev.upstreamTag === upstreamTag
        ? prev // keep the existing (possibly dismissed) banner
        : newBanner(
            "info",
            `Upstream cursor-api-proxy ${upstreamTag} is available`,
            "Use the built-in upstream-sync skill to sync and merge this repo.",
            "/chat",
            "Open Chat",
            upstreamTag,
          )
      : undefined;

    state = {
      ...state,
      running: false,
      lastCheckAt: new Date().toISOString(),
      lastOutcome: needsSync ? "update-available" : "up-to-date",
      upstreamTag,
      localVersion,
      needsSync,
      message: needsSync
        ? `Upstream ${upstreamTag} is newer than local ${localVersion}`
        : `Already at upstream ${upstreamTag} (local ${localVersion})`,
      banner,
    };
    writeUpstreamSyncState(config, state);
    return {
      outcome: needsSync ? "update-available" : "up-to-date",
      message: state.message!,
      upstreamTag,
      localVersion,
    };
  } finally {
    checkRunning = false;
    const final = readUpstreamSyncState(config);
    if (final.running) {
      writeUpstreamSyncState(config, { ...final, running: false });
    }
  }
}

export async function checkUpstreamVersionWithState(
  config: BridgeConfig,
): Promise<UpstreamSyncCheckResult> {
  const opts = loadUpstreamSyncOptions();
  const result = await checkUpstreamVersion(config, opts);
  if (result.outcome === "failure") {
    const state = readUpstreamSyncState(config);
    writeUpstreamSyncState(config, {
      ...state,
      running: false,
      lastOutcome: "failure",
      error: result.message,
      message: result.message,
      banner: undefined,
    });
    console.error(`[upstream-sync] check failed: ${result.message}`);
  }
  return result;
}

export function startUpstreamSyncScheduler(config: BridgeConfig): void {
  stopUpstreamSyncScheduler();
  const opts = loadUpstreamSyncOptions();
  if (!opts.enabled || process.env.VITEST === "true") return;

  const tick = () => {
    void checkUpstreamVersionWithState(config);
  };

  schedulerTimer = setTimeout(() => {
    tick();
    intervalTimer = setInterval(tick, opts.intervalMs);
  }, opts.firstRunDelayMs);

  console.log(
    `[upstream-sync] scheduled (first in ${Math.round(opts.firstRunDelayMs / 1000)}s, every ${Math.round(opts.intervalMs / 86400000)}d)`,
  );
}

export function stopUpstreamSyncScheduler(): void {
  if (schedulerTimer) {
    clearTimeout(schedulerTimer);
    schedulerTimer = undefined;
  }
  if (intervalTimer) {
    clearInterval(intervalTimer);
    intervalTimer = undefined;
  }
}

export function upstreamSyncApiMatches(req: http.IncomingMessage): boolean {
  const pathname = (req.url ?? "/").split("?")[0] ?? "/";
  if (pathname === "/api/upstream-sync" && req.method === "GET") return true;
  if (pathname === "/api/upstream-sync/dismiss" && req.method === "POST") {
    return true;
  }
  if (pathname === "/api/upstream-sync/run" && req.method === "POST") return true;
  return false;
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": buf.length,
    "cache-control": "no-store",
  });
  res.end(buf);
}

export function handleUpstreamSyncApi(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  config: BridgeConfig,
): void {
  const pathname = (req.url ?? "/").split("?")[0] ?? "/";
  const opts = loadUpstreamSyncOptions();

  if (req.method === "GET" && pathname === "/api/upstream-sync") {
    const state = readUpstreamSyncState(config);
    const banner =
      state.banner && !state.banner.dismissed ? state.banner : undefined;
    return json(res, 200, {
      options: {
        enabled: opts.enabled,
        intervalMs: opts.intervalMs,
      },
      state: { ...state, banner: undefined },
      banner,
    });
  }

  if (req.method === "POST" && pathname === "/api/upstream-sync/dismiss") {
    const state = readUpstreamSyncState(config);
    if (state.banner) {
      state.banner = { ...state.banner, dismissed: true };
      writeUpstreamSyncState(config, state);
    }
    return json(res, 200, { ok: true });
  }

  if (req.method === "POST" && pathname === "/api/upstream-sync/run") {
    if (!opts.enabled) {
      return json(res, 400, { error: "upstream sync is disabled" });
    }
    if (checkRunning) {
      return json(res, 409, { error: "check already running" });
    }
    void checkUpstreamVersionWithState(config).then((result) => {
      json(res, 200, { result });
    });
    return;
  }

  json(res, 404, { error: "not found" });
}
