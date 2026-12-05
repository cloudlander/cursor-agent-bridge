import type * as http from "node:http";

import {
  claudeOnboardingOptions,
  getClaudeOnboardSession,
  startClaudeOnboarding,
} from "./claude-account-onboarding.js";
import {
  getClaudeAccountSettings,
  updateClaudeAccountSettings,
} from "./claude-account-settings.js";
import type { BridgeConfig } from "./config.js";
import { json, readBodyLimited } from "./http.js";
import { checkMutationOrigin } from "./plugins/plugin-api.js";
import { ApiError } from "./plugins/store.js";

/** Credentials travel in this body: never log it. */
const MAX_BODY = 128 * 1024;

export function claudeAccountApiMatches(req: http.IncomingMessage): boolean {
  const pathname = (req.url ?? "").split("?")[0] ?? "";
  return pathname === "/api/claude-account" || pathname.startsWith("/api/claude-account/");
}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  if (!String(req.headers["content-type"] ?? "").includes("application/json")) {
    throw new ApiError(415, "content-type must be application/json");
  }
  let raw: string;
  try {
    raw = await readBodyLimited(req, MAX_BODY);
  } catch {
    throw new ApiError(413, "body too large");
  }
  try {
    const parsed = JSON.parse(raw || "{}") as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    /* fall through */
  }
  throw new ApiError(400, "invalid json");
}

export async function handleClaudeAccountApi(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  config: BridgeConfig,
): Promise<void> {
  const url = req.url ?? "";
  const pathname = url.split("?")[0] ?? "";
  try {
    if (req.method !== "GET") checkMutationOrigin(req);

    if (req.method === "GET" && pathname === "/api/claude-account/options") {
      return json(res, 200, claudeOnboardingOptions());
    }

    if (req.method === "GET" && pathname === "/api/claude-account/status") {
      const id = new URL(url, "http://localhost").searchParams.get("session") ?? undefined;
      const session = getClaudeOnboardSession(id);
      if (!session) throw new ApiError(404, "no such session");
      return json(res, 200, session);
    }

    if (req.method === "GET" && pathname === "/api/claude-account/settings") {
      const configDir = new URL(url, "http://localhost").searchParams.get("configDir");
      return json(res, 200, getClaudeAccountSettings(config, configDir));
    }

    if (req.method === "PUT" && pathname === "/api/claude-account/settings") {
      const body = await readJson(req);
      return json(res, 200, await updateClaudeAccountSettings(config, body));
    }

    if (req.method === "POST" && pathname === "/api/claude-account") {
      const body = await readJson(req);
      const { session } = startClaudeOnboarding(config, body);
      return json(res, 202, session);
    }

    json(res, 404, { error: "not found" });
  } catch (err) {
    if (err instanceof ApiError) return json(res, err.status, { error: err.message });
    json(res, 500, { error: err instanceof Error ? err.message : String(err) });
  }
}
