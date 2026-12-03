import type * as http from "node:http";

import { resolveAllowedAccountConfigDir } from "./account-config-dir.js";
import type { BridgeConfig } from "./config.js";
import { json, readBodyLimited } from "./http.js";
import { checkMutationOrigin } from "./plugins/plugin-api.js";
import { ApiError } from "./plugins/store.js";
import {
  deleteSkill,
  getToolsSnapshot,
  readSkill,
  refreshMcpStatus,
  saveSkill,
  setMcpEnabled,
} from "./tools-manager.js";

const MAX_BODY = 512 * 1024;
const SKILL_PREFIX = "/api/tools/skills/";

export function toolsApiMatches(req: http.IncomingMessage): boolean {
  const pathname = (req.url ?? "").split("?")[0] ?? "";
  return pathname === "/api/tools" || pathname.startsWith("/api/tools/");
}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const ct = String(req.headers["content-type"] ?? "");
  if (!ct.includes("application/json")) {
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

/** The account whose agent the MCP statuses describe; unset means the Cursor CLI. */
function accountDirOf(config: BridgeConfig, raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const dir = resolveAllowedAccountConfigDir(config, raw);
  if (!dir) throw new ApiError(400, "unknown configDir");
  return dir;
}

function skillName(pathname: string): string {
  try {
    return decodeURIComponent(pathname.slice(SKILL_PREFIX.length));
  } catch {
    throw new ApiError(400, "invalid skill name");
  }
}

export async function handleToolsApi(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  config: BridgeConfig,
): Promise<void> {
  const [pathname = "", query = ""] = (req.url ?? "").split("?");
  try {
    if (req.method !== "GET") checkMutationOrigin(req);

    if (req.method === "GET" && pathname === "/api/tools") {
      const dir = accountDirOf(config, new URLSearchParams(query).get("configDir"));
      return json(res, 200, getToolsSnapshot(config, dir));
    }

    if (req.method === "POST" && pathname === "/api/tools/check") {
      // Older callers post no body: they mean the Cursor CLI.
      const hasBody = String(req.headers["content-type"] ?? "").includes("application/json");
      const body = hasBody ? await readJson(req) : {};
      const dir = accountDirOf(config, body.configDir);
      void refreshMcpStatus(config, dir);
      return json(res, 202, getToolsSnapshot(config, dir));
    }

    if (req.method === "POST" && pathname === "/api/tools/mcp/enabled") {
      const body = await readJson(req);
      if (typeof body.name !== "string" || typeof body.enabled !== "boolean") {
        throw new ApiError(400, "name (string) and enabled (boolean) required");
      }
      const dir = accountDirOf(config, body.configDir);
      await setMcpEnabled(config, body.name, body.enabled);
      return json(res, 200, getToolsSnapshot(config, dir));
    }

    if (pathname.startsWith(SKILL_PREFIX)) {
      const name = skillName(pathname);
      if (req.method === "GET") return json(res, 200, readSkill(name));
      if (req.method === "PUT") {
        const body = await readJson(req);
        if (typeof body.content !== "string") throw new ApiError(400, "content (string) required");
        saveSkill(
          config,
          name,
          body.content,
          typeof body.description === "string" ? body.description : undefined,
        );
        return json(res, 200, { ok: true, skills: getToolsSnapshot(config).skills });
      }
      if (req.method === "DELETE") {
        deleteSkill(config, name);
        return json(res, 200, { ok: true, skills: getToolsSnapshot(config).skills });
      }
    }

    json(res, 404, { error: "not found" });
  } catch (err) {
    if (err instanceof ApiError) return json(res, err.status, { error: err.message });
    json(res, 500, { error: err instanceof Error ? err.message : String(err) });
  }
}
