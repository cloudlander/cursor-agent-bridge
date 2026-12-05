import type * as http from "node:http";
import {
  getNextAccountConfigDir,
  isProviderBusy,
  listAccountConfigDirs,
} from "./account-pool.js";
import { json } from "./http.js";
import type { ModelResolutionDecision } from "./model-map.js";
import type { AgentProviderId } from "./providers/types.js";

/**
 * `/v1` model ids starting with this prefix run on a Claude Code account
 * (`claude/sonnet`). Anthropic-style names such as `claude-opus-4-6` keep
 * meaning the Cursor model of that name.
 */
export const CLAUDE_MODEL_PREFIX = "claude/";

export type V1ModelRoute =
  | { ok: true; provider: "cursor"; model: string | undefined }
  | {
      ok: true;
      provider: "claude";
      /** Model id without the prefix; `default` when none was given. */
      model: string;
      /** A Claude account whose ACP catalog validates the model. */
      catalogConfigDir: string;
    }
  | { ok: false; status: number; code: string; message: string };

/** Pick the provider for a `/v1` request from its model id. */
export function routeV1Model(requested: string | undefined): V1ModelRoute {
  const id = requested?.trim();
  if (!id || !id.toLowerCase().startsWith(CLAUDE_MODEL_PREFIX)) {
    return { ok: true, provider: "cursor", model: requested };
  }
  const catalogConfigDir = listAccountConfigDirs("claude")[0];
  if (!catalogConfigDir) {
    return {
      ok: false,
      status: 400,
      code: "no_claude_account",
      message:
        "No Claude Code account is configured; add one in the dashboard to use claude/ models",
    };
  }
  return {
    ok: true,
    provider: "claude",
    model: id.slice(CLAUDE_MODEL_PREFIX.length).trim() || "default",
    catalogConfigDir,
  };
}

/**
 * A Claude request never falls back to another model: an id missing from the
 * account's catalog is the caller's mistake, not a reason to run a different
 * model than the one billed to that account.
 */
export function claudeModelRejection(
  route: V1ModelRoute,
  decision: ModelResolutionDecision,
): { status: number; code: string; message: string } | undefined {
  if (!route.ok || route.provider !== "claude") return undefined;
  if (!decision.fallbackUsed) return undefined;
  return {
    status: 400,
    code: "model_not_found",
    message: `Claude Code has no model "${route.model}"; list ids with GET /v1/models (claude/<id>)`,
  };
}

const ACCOUNT_BUSY_RETRY_AFTER_SEC = 5;

/**
 * Rotate to an account of `provider`. `undefined` means every enabled account
 * is at its concurrency limit; `{ configDir: undefined }` means no pool (the
 * CLI default login is used).
 */
export function pickV1Account(
  provider: AgentProviderId,
): { configDir: string | undefined } | undefined {
  const configDir = getNextAccountConfigDir(provider);
  if (!configDir && isProviderBusy(provider)) return undefined;
  return { configDir };
}

export function writeAccountBusy(res: http.ServerResponse): void {
  json(
    res,
    429,
    {
      error: {
        message:
          "All accounts are at their concurrency limit; retry after a running request finishes",
        code: "account_busy",
        type: "rate_limit_error",
      },
    },
    { "Retry-After": String(ACCOUNT_BUSY_RETRY_AFTER_SEC) },
  );
}
