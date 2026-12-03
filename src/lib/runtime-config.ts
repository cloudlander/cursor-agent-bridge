import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";

import type { BridgeConfig } from "./config.js";
import { normalizeContextExtra, normalizeModelId } from "./env.js";
import {
  parseExecutionModeFromRequest,
  type CursorExecutionMode,
} from "./execution-mode.js";

/**
 * Settings that agent runs read from `config` on every request (CLI args, ACP
 * launch, prompt preamble, workspace resolution), so changing them takes effect
 * on the next run without a restart. Anything else on the dashboard
 * (agentBin, useAcp, host, port, TLS, account pool) is bound at startup.
 */
type LiveSettings = {
  defaultModel: string;
  mode: CursorExecutionMode;
  force: boolean;
  approveMcps: boolean;
  strictModel: boolean;
  timeoutMs: number;
  chatOnlyWorkspace: boolean;
  maxMode: boolean;
  contextPreamble: boolean;
  contextExtra: string | undefined;
  verbose: boolean;
  workspace: string;
};

export type LiveSettingKey = keyof LiveSettings;

const MAX_TIMEOUT_MS = 24 * 60 * 60 * 1000;

function parseBool(key: string, v: unknown): boolean {
  if (typeof v !== "boolean") throw new Error(`${key} must be true or false`);
  return v;
}

const PARSERS: { [K in LiveSettingKey]: (v: unknown) => LiveSettings[K] } = {
  defaultModel(v) {
    if (typeof v !== "string" || !v.trim()) {
      throw new Error("defaultModel must be a non-empty string");
    }
    return normalizeModelId(v.trim());
  },
  mode(v) {
    if (typeof v !== "string") throw new Error("mode must be agent, ask, or plan");
    return parseExecutionModeFromRequest(v, "mode");
  },
  force: (v) => parseBool("force", v),
  approveMcps: (v) => parseBool("approveMcps", v),
  strictModel: (v) => parseBool("strictModel", v),
  chatOnlyWorkspace: (v) => parseBool("chatOnlyWorkspace", v),
  maxMode: (v) => parseBool("maxMode", v),
  contextPreamble: (v) => parseBool("contextPreamble", v),
  verbose: (v) => parseBool("verbose", v),
  timeoutMs(v) {
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > MAX_TIMEOUT_MS) {
      throw new Error(`timeoutMs must be a number from 0 to ${MAX_TIMEOUT_MS}`);
    }
    return Math.floor(v);
  },
  contextExtra(v) {
    if (typeof v !== "string") throw new Error("contextExtra must be a string");
    return normalizeContextExtra(v);
  },
  workspace(v) {
    if (typeof v !== "string" || !path.isAbsolute(v.trim())) {
      throw new Error("workspace must be an absolute directory path");
    }
    const dir = path.resolve(v.trim());
    let isDir = false;
    try {
      isDir = fs.statSync(dir).isDirectory();
    } catch {
      /* reported below */
    }
    if (!isDir) throw new Error(`workspace is not an existing directory: ${dir}`);
    return dir;
  },
};

export const LIVE_SETTING_KEYS = Object.keys(PARSERS) as LiveSettingKey[];

type Baseline = LiveSettings & { chatOnlyWorkspaceExplicit: boolean };

const baselines = new WeakMap<BridgeConfig, Baseline>();
const registered = new Set<BridgeConfig>();

function snapshot(config: BridgeConfig): Baseline {
  const out = { chatOnlyWorkspaceExplicit: config.chatOnlyWorkspaceExplicit } as Baseline;
  for (const k of LIVE_SETTING_KEYS) (out as Record<string, unknown>)[k] = config[k];
  return out;
}

function assign(config: BridgeConfig, key: LiveSettingKey, value: unknown): void {
  (config as Record<string, unknown>)[key] = value;
  // An operator's choice is always honored, even for non-ask modes (see README).
  if (key === "chatOnlyWorkspace") config.chatOnlyWorkspaceExplicit = true;
}

function runtimeConfigPath(config: BridgeConfig): string {
  return path.join(path.dirname(config.sessionsLogPath), "runtime-config.json");
}

function readOverrides(config: BridgeConfig): Record<string, unknown> {
  try {
    const raw = JSON.parse(fs.readFileSync(runtimeConfigPath(config), "utf8")) as {
      overrides?: unknown;
    };
    const o = raw.overrides;
    return o && typeof o === "object" && !Array.isArray(o)
      ? (o as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function writeOverrides(config: BridgeConfig, overrides: Record<string, unknown>): void {
  const file = runtimeConfigPath(config);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, overrides }, null, 2), "utf8");
  fs.renameSync(tmp, file);
}

/** Record the env-derived baseline, then apply overrides saved from the dashboard. */
export function registerLiveConfig(config: BridgeConfig): void {
  baselines.set(config, snapshot(config));
  registered.add(config);
  for (const [key, value] of Object.entries(readOverrides(config))) {
    if (!(key in PARSERS)) continue;
    try {
      assign(config, key as LiveSettingKey, PARSERS[key as LiveSettingKey](value));
    } catch (err) {
      console.warn(
        `runtime-config: ignoring saved ${key}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }
}

export function unregisterLiveConfig(config: BridgeConfig): void {
  registered.delete(config);
}

export type LivePatchResult =
  | { ok: true; changed: LiveSettingKey[] }
  | { ok: false; error: string };

/**
 * Validate `patch` as a whole, then apply it to every running server's config
 * and persist it. A `null` value drops the override and restores the startup
 * (env) value.
 */
export function patchLiveConfig(config: BridgeConfig, patch: unknown): LivePatchResult {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    return { ok: false, error: "body must be a JSON object" };
  }
  const entries = Object.entries(patch as Record<string, unknown>);
  if (entries.length === 0) return { ok: false, error: "no settings given" };

  const parsed: [LiveSettingKey, unknown][] = [];
  const reset: LiveSettingKey[] = [];
  try {
    for (const [key, raw] of entries) {
      if (!(key in PARSERS)) {
        throw new Error(
          `${key} cannot be changed at runtime (restart required or read-only); live settings: ${LIVE_SETTING_KEYS.join(", ")}`,
        );
      }
      const k = key as LiveSettingKey;
      if (raw === null) reset.push(k);
      else parsed.push([k, PARSERS[k](raw)]);
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

  const overrides = readOverrides(config);
  for (const [k, v] of parsed) overrides[k] = v;
  for (const k of reset) delete overrides[k];
  try {
    writeOverrides(config, overrides);
  } catch (err) {
    return { ok: false, error: `could not save runtime-config.json: ${err instanceof Error ? err.message : err}` };
  }

  for (const target of new Set([config, ...registered])) {
    const base = baselines.get(target) ?? snapshot(target);
    if (!baselines.has(target)) baselines.set(target, base);
    for (const [k, v] of parsed) assign(target, k, v);
    for (const k of reset) {
      (target as Record<string, unknown>)[k] = base[k];
      if (k === "chatOnlyWorkspace") {
        target.chatOnlyWorkspaceExplicit = base.chatOnlyWorkspaceExplicit;
      }
    }
  }
  return { ok: true, changed: [...parsed.map(([k]) => k), ...reset] };
}

export function liveConfigInfo(config: BridgeConfig): {
  liveEditable: LiveSettingKey[];
  overridden: LiveSettingKey[];
} {
  const saved = readOverrides(config);
  return {
    liveEditable: LIVE_SETTING_KEYS,
    overridden: LIVE_SETTING_KEYS.filter((k) => k in saved),
  };
}

const MAX_BODY_BYTES = 64 * 1024;

/** `PATCH /api/config` (unauthenticated, like the rest of the dashboard API). */
export function handleConfigPatch(
  req: http.IncomingMessage,
  config: BridgeConfig,
  respond: (status: number, body: unknown) => void,
  snapshotConfig: () => Record<string, unknown>,
): void {
  const chunks: Buffer[] = [];
  let size = 0;
  let aborted = false;
  req.on("data", (c: Buffer) => {
    if (aborted) return;
    size += c.length;
    if (size > MAX_BODY_BYTES) {
      aborted = true;
      respond(413, { error: "body too large" });
      return;
    }
    chunks.push(c);
  });
  req.on("end", () => {
    if (aborted) return;
    let body: unknown;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    } catch {
      return respond(400, { error: "invalid json" });
    }
    const result = patchLiveConfig(config, body);
    if (!result.ok) return respond(400, { error: result.error });
    respond(200, { ok: true, changed: result.changed, config: snapshotConfig() });
  });
}
