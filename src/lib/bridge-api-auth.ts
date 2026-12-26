import * as crypto from "node:crypto";
import type * as http from "node:http";

import type { BridgeConfig } from "./config.js";
import type { AgentFailure } from "./handlers/agent-failure.js";
import { extractBridgeApiKey, json } from "./http.js";

/** Paths that require `CURSOR_BRIDGE_API_KEY` when configured. Dashboard, chat, and plugins are excluded. */
export function pathRequiresBridgeApiKey(pathname: string): boolean {
  if (pathname === "/health") return true;
  return pathname.startsWith("/v1/");
}

function trimmedHeader(
  req: http.IncomingMessage,
  name: string,
): string | undefined {
  const h = req.headers[name];
  if (!h) return undefined;
  const val = Array.isArray(h) ? h[0] : h;
  const trimmed = val.trim();
  return trimmed || undefined;
}

/**
 * CDSW / edge proxy may attach `Remote-user` and `Remote-user-perm` (Node lowercases to
 * `remote-user`, `remote-user-perm`). When both are present and perm is `Unauthorized`,
 * inbound `/v1` and `/health` are rejected (even when CAI bypass auth is enabled).
 */
export function remoteUserPermIsUnauthorized(
  req: http.IncomingMessage,
): boolean {
  const user = trimmedHeader(req, "remote-user");
  const perm = trimmedHeader(req, "remote-user-perm");
  if (!user || !perm) return false;
  return perm.toLowerCase() === "unauthorized";
}

/**
 * When `cdswBypassAuthentication` is false the CAI application requires interactive
 * auth; requests that reach the bridge are treated as already authorized (no API key).
 */
export function passesCaiApplicationInboundAuth(
  cdswBypassAuthentication: boolean,
): boolean {
  return !cdswBypassAuthentication;
}

/**
 * Compares two keys in constant time. Both are hashed first, so
 * timingSafeEqual gets inputs of one length and the time taken does not
 * reveal the required key's length either.
 */
function keysEqual(presented: string, required: string): boolean {
  const digest = (key: string) =>
    crypto.createHash("sha256").update(key, "utf8").digest();
  return crypto.timingSafeEqual(digest(presented), digest(required));
}

/**
 * A request without the key CURSOR_BRIDGE_API_KEY requires. The code is the
 * one OpenAI sends for a bad key, and Anthropic's error type for a 401 is
 * authentication_error.
 */
const MISSING_API_KEY: AgentFailure = {
  status: 401,
  code: "invalid_api_key",
  message:
    "Missing API key. Send it in an 'Authorization: Bearer <key>' or an 'x-api-key: <key>' header.",
};

const INVALID_API_KEY: AgentFailure = {
  status: 401,
  code: "invalid_api_key",
  message: "Invalid API key",
};

export function bridgeApiKeyMatches(
  req: http.IncomingMessage,
  expected: string,
): boolean {
  const token = extractBridgeApiKey(req);
  if (!token) return false;
  return keysEqual(token, expected);
}

/**
 * Why a request's API key is refused, or undefined when it is accepted.
 * Every route takes the key in either header: the key is the secret, not
 * the header that carries it, and Anthropic SDKs send `x-api-key` to
 * GET /v1/models as well as to /v1/messages.
 */
export function bridgeApiKeyFailure(
  req: http.IncomingMessage,
  config: BridgeConfig,
  pathname: string,
): AgentFailure | undefined {
  const key = config.requiredKey;
  if (!key || !pathRequiresBridgeApiKey(pathname)) return undefined;
  if (remoteUserPermIsUnauthorized(req)) return INVALID_API_KEY;
  if (passesCaiApplicationInboundAuth(config.cdswBypassAuthentication)) {
    return undefined;
  }
  const presented = extractBridgeApiKey(req);
  if (presented === undefined) return MISSING_API_KEY;
  return keysEqual(presented, key) ? undefined : INVALID_API_KEY;
}

/**
 * Compatibility wrapper used by the dashboard and auth tests: answers the
 * refusal in the proxy's own error shape and reports whether the request may
 * proceed.
 */
export function enforceBridgeApiKeyIfRequired(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  config: BridgeConfig,
  pathname: string,
): boolean {
  const failure = bridgeApiKeyFailure(req, config, pathname);
  if (!failure) return true;
  json(res, failure.status, {
    error: { message: failure.message, code: failure.code },
  });
  return false;
}
