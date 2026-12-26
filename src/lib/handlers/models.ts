import * as http from "node:http";
import * as path from "node:path";

import {
  allowedAccountConfigDirs,
  resolveAllowedAccountConfigDir,
} from "../account-config-dir.js";
import {
  fetchAcpSessionCatalog,
  filterCliModelsForAcpCatalog,
  getCachedAcpAvailableModels,
  type AcpModelCacheRef,
} from "../acp-model-catalog.js";
import type { AcpSessionChoice } from "../acp-model.js";
import type { BridgeConfig } from "../config.js";
import type { CursorCliModel } from "../cursor-cli.js";
import { listCursorCliModels } from "../cursor-cli.js";
import { json } from "../http.js";
import { getAnthropicModelAliases } from "../model-map.js";
import { listAccountConfigDirs } from "../account-pool.js";
import { providerForConfigDir } from "../providers/registry.js";
import { CLAUDE_MODEL_PREFIX } from "../v1-model-route.js";

const MODEL_CACHE_TTL_MS = 5 * 60_000;

export type ModelCache = { at: number; models: CursorCliModel[] };

type ModelCacheBucket = {
  current?: ModelCache;
  inflight?: Promise<CursorCliModel[]>;
};

export type ModelCacheRef = {
  /** Keyed by resolved config dir path; `""` is the default CLI environment. */
  buckets: Map<string, ModelCacheBucket>;
};

export function createModelCacheRef(): ModelCacheRef {
  return { buckets: new Map() };
}

function modelCacheKey(configDir?: string): string {
  return configDir ? path.resolve(configDir) : "";
}

function bucketFor(
  modelCacheRef: ModelCacheRef,
  configDir?: string,
): ModelCacheBucket {
  const key = modelCacheKey(configDir);
  let bucket = modelCacheRef.buckets.get(key);
  if (!bucket) {
    bucket = {};
    modelCacheRef.buckets.set(key, bucket);
  }
  return bucket;
}

export type HandleModelsOpts = {
  config: BridgeConfig;
  modelCacheRef: ModelCacheRef;
  acpModelCacheRef?: AcpModelCacheRef;
  /** When true, drop CLI rows that cannot be mapped to the ACP session catalog. */
  filterForAcpCatalog?: boolean;
  /** List models for a specific account config directory (web chat). */
  configDir?: string;
  /** `GET /v1/models`: also list `claude/<id>` rows from a Claude Code account. */
  includeClaude?: boolean;
};

/**
 * First enabled Cursor account. The host CLI login is adopted into the pool as an
 * account, so catalogs never need the global CLI environment; `undefined` only when
 * the pool has no enabled Cursor account.
 */
function defaultCursorAccountDir(): string | undefined {
  return listAccountConfigDirs("cursor")[0];
}

export async function getCachedCursorModels(
  config: BridgeConfig,
  modelCacheRef: ModelCacheRef,
  requestedConfigDir?: string,
): Promise<CursorCliModel[]> {
  const configDir = requestedConfigDir ?? defaultCursorAccountDir();
  const bucket = bucketFor(modelCacheRef, configDir);
  const now = Date.now();
  if (!bucket.current || now - bucket.current.at > MODEL_CACHE_TTL_MS) {
    if (!bucket.inflight) {
      bucket.inflight = listAccountModels(config, configDir).then(
        (models) => {
          if (models.length > 0) {
            bucket.current = { at: Date.now(), models };
          }
          bucket.inflight = undefined;
          return models;
        },
        (err) => {
          bucket.inflight = undefined;
          throw err;
        },
      );
    }
    await bucket.inflight;
  }
  return bucket.current?.models ?? [];
}

/** Effort/fast selects last reported by each Claude account's session, by resolved dir. */
const claudeChoicesByDir = new Map<string, AcpSessionChoice[]>();

/** Cursor lists with `agent --list-models`; Claude Code from its ACP session catalog. */
function listAccountModels(
  config: BridgeConfig,
  configDir?: string,
): Promise<CursorCliModel[]> {
  if (providerForConfigDir(configDir).id === "claude") {
    return fetchAcpSessionCatalog(config, config.workspace, configDir).then(
      ({ models, choices }) => {
        if (configDir && models.length > 0) {
          claudeChoicesByDir.set(path.resolve(configDir), choices);
        }
        return models.map((row) => ({ id: row.modelId, name: row.name }));
      },
    );
  }
  return listCursorCliModels({
    agentBin: config.agentBin,
    timeoutMs: 60_000,
    configDir: configDir ? path.resolve(configDir) : undefined,
  });
}

/** Parse optional `configDir` query for GET /api/agent/models. */
export function parseModelsConfigDirQuery(
  config: BridgeConfig,
  raw: string | null,
): { configDir?: string; error?: string } {
  if (raw == null || raw === "") return {};
  const resolved = resolveAllowedAccountConfigDir(config, raw);
  if (!resolved) {
    const allowed = allowedAccountConfigDirs(config);
    if (allowed.length === 0) {
      return { error: "No account directories configured" };
    }
    return { error: "Unknown configDir" };
  }
  return { configDir: resolved };
}

export async function handleModels(
  res: http.ServerResponse,
  opts: HandleModelsOpts,
): Promise<void> {
  const {
    config,
    modelCacheRef,
    acpModelCacheRef,
    filterForAcpCatalog,
    configDir,
    includeClaude,
  } = opts;
  const provider = providerForConfigDir(configDir);
  const catalogDir = configDir ?? defaultCursorAccountDir();
  let models: CursorCliModel[];
  try {
    models = await getCachedCursorModels(config, modelCacheRef, catalogDir);
  } catch (err) {
    // A Claude-only deployment has no usable Cursor catalog; still list
    // `claude/<id>` — but only when there is something to degrade to.
    if (!includeClaude || listAccountConfigDirs("claude").length === 0) throw err;
    models = [];
  }
  if (provider.id === "claude") {
    json(res, 200, {
      object: "list",
      provider: provider.id,
      modes: provider.modes,
      capabilities: {
        modes: provider.modes,
        options: configDir
          ? (claudeChoicesByDir.get(path.resolve(configDir)) ?? [])
          : [],
      },
      data: models.map((m) => ({
        id: m.id,
        object: "model" as const,
        owned_by: "anthropic" as const,
        name: m.name,
      })),
    });
    return;
  }
  if (
    filterForAcpCatalog &&
    config.useAcp &&
    config.strictModel &&
    acpModelCacheRef
  ) {
    try {
      const acpModels = await getCachedAcpAvailableModels(
        config,
        config.workspace,
        acpModelCacheRef,
        catalogDir,
      );
      models = filterCliModelsForAcpCatalog(models, acpModels);
    } catch {
      /* keep full CLI catalog when ACP probe fails */
    }
  }
  const cursorModels = models.map((m) => ({
    id: m.id,
    object: "model" as const,
    owned_by: "cursor" as const,
    name: m.name,
  }));
  const anthropicAliases = getAnthropicModelAliases(
    models.map((m) => m.id),
  ).map((a) => ({
    id: a.id,
    object: "model" as const,
    owned_by: "cursor" as const,
    name: a.name,
  }));

  const claudeModels = includeClaude
    ? await listClaudeRoutedModels(config, modelCacheRef)
    : [];

  json(res, 200, {
    object: "list",
    ...(configDir
      ? {
          provider: provider.id,
          capabilities: { modes: provider.modes, options: [] },
        }
      : {}),
    data: [...cursorModels, ...anthropicAliases, ...claudeModels],
  });
}

/** Claude Code models as `claude/<id>`; empty when there is no account or its catalog fails. */
async function listClaudeRoutedModels(
  config: BridgeConfig,
  modelCacheRef: ModelCacheRef,
) {
  const dir = listAccountConfigDirs("claude")[0];
  if (!dir) return [];
  try {
    const models = await getCachedCursorModels(config, modelCacheRef, dir);
    return models.map((m) => ({
      id: `${CLAUDE_MODEL_PREFIX}${m.id}`,
      object: "model" as const,
      owned_by: "anthropic" as const,
      name: m.name,
    }));
  } catch {
    return [];
  }
}
