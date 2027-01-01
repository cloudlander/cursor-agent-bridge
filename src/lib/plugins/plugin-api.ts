import * as http from "node:http";

import { resolveAllowedAccountConfigDir } from "../account-config-dir.js";
import { providerIdForConfigDir } from "../providers/registry.js";
import type { BridgeConfig } from "../config.js";
import { json, readBodyLimited } from "../http.js";
import { ApiError, parseInstalledPluginId } from "./store.js";
import { resolvePublicAppBase } from "./public-origin.js";
import {
  addMarketplace,
  getInstalledPlugins,
  getPluginDetail,
  installPlugin,
  listMarketplaces,
  patchPluginConfig,
  getPluginsUiInitStatus,
  startPluginsUiBackgroundInit,
  waitForPluginsUiInitialized,
  redeployAll,
  refreshMarketplace,
  removeMarketplace,
  searchCatalog,
  setPluginEnabled,
  startCatalogMcpLogin,
  startMcpLogin,
  syncCliCachePlugins,
  uninstallPlugin,
  updatePlugin,
} from "./manager.js";
import { getMcpLoginSession } from "./mcp-login-session.js";
import {
  getPluginDeployStatus,
  listPluginDeployStatuses,
  type PluginDeployStatus,
} from "./deploy-status.js";
const MAX_BODY = 1024 * 1024;
const INSTALLED_PREFIX = "/api/plugins/installed/";

type InstalledRoute = { id: string; sub: "detail" } | { id: string; sub: "mcp-login" };

function matchInstalledPluginRoute(pathname: string): InstalledRoute | null {
  if (!pathname.startsWith(INSTALLED_PREFIX)) return null;
  const rest = pathname.slice(INSTALLED_PREFIX.length);
  if (!rest || rest.includes("?")) return null;
  const mcpSuffix = "/mcp-login";
  if (rest.endsWith(mcpSuffix)) {
    const rawId = rest.slice(0, -mcpSuffix.length);
    if (!rawId) return null;
    try {
      return { id: parseInstalledPluginId(rawId), sub: "mcp-login" };
    } catch {
      return null;
    }
  }
  try {
    return { id: parseInstalledPluginId(rest), sub: "detail" };
  } catch {
    return null;
  }
}

export function checkMutationOrigin(req: http.IncomingMessage): void {
  const origin = req.headers.origin;
  if (!origin) return;
  const host = req.headers.host;
  if (!host) return;
  try {
    const o = new URL(origin);
    if (o.host !== host) {
      throw new ApiError(403, "origin mismatch");
    }
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(403, "invalid origin");
  }
}

/**
 * The Claude Code account an OAuth login is for, from the body's `account`
 * (an account config dir). Unset or a Cursor account means the Cursor CLI.
 */
function claudeAccountOf(config: BridgeConfig, raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const dir = resolveAllowedAccountConfigDir(config, raw);
  if (!dir) throw new ApiError(400, "unknown account");
  return providerIdForConfigDir(dir) === "claude" ? dir : undefined;
}

function parseQuery(url: string): Record<string, string> {
  const i = url.indexOf("?");
  const out: Record<string, string> = {};
  if (i < 0) return out;
  for (const kv of url.slice(i + 1).split("&")) {
    const [k, v = ""] = kv.split("=");
    if (k) out[decodeURIComponent(k)] = decodeURIComponent(v);
  }
  return out;
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  let raw: string;
  try {
    raw = await readBodyLimited(req, MAX_BODY);
  } catch {
    throw new ApiError(413, "body too large");
  }
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new ApiError(400, "invalid json");
  }
}

function sendError(res: http.ServerResponse, err: unknown): void {
  if (err instanceof ApiError) {
    json(res, err.status, { ...err.extra, error: err.message });
    return;
  }
  const msg = err instanceof Error ? err.message : String(err);
  json(res, 500, { error: msg });
}

export function pluginApiMatches(req: http.IncomingMessage): boolean {
  const pathname = (req.url ?? "").split("?")[0] ?? "";
  if (pathname === "/plugins") return req.method === "GET";
  return pathname.startsWith("/api/plugins");
}

export async function handlePluginApi(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  config: BridgeConfig,
): Promise<void> {
  const url = req.url ?? "/";
  const pathname = url.split("?")[0] ?? "/";
  const q = parseQuery(url);

  try {
    startPluginsUiBackgroundInit(config);

    if (req.method === "GET" && pathname === "/plugins") {
      return;
    }

    if (req.method === "GET" && pathname === "/api/plugins/init-status") {
      return json(res, 200, getPluginsUiInitStatus());
    }

    const needsWrite =
      req.method === "POST" ||
      req.method === "PUT" ||
      req.method === "PATCH" ||
      req.method === "DELETE";
    if (needsWrite) {
      checkMutationOrigin(req);
      const ct = req.headers["content-type"] ?? "";
      if (req.method !== "DELETE" && !String(ct).includes("application/json")) {
        throw new ApiError(415, "content-type must be application/json");
      }
    }

    // Background install/update use the registry lock and must not block on the full
    // CLI import + redeploy pass (GET init-status can show ready while writes still waited here).
    const mustAwaitInit =
      req.method === "POST" &&
      (pathname === "/api/plugins/redeploy" ||
        pathname === "/api/plugins/sync-cli-cache");
    if (mustAwaitInit) {
      await waitForPluginsUiInitialized(config);
    }

    if (req.method === "GET" && pathname === "/api/plugins/marketplaces") {
      return json(res, 200, { marketplaces: listMarketplaces(config) });
    }
    if (req.method === "POST" && pathname === "/api/plugins/marketplaces") {
      const body = (await readJsonBody(req)) as { url?: string; name?: string };
      const m = await addMarketplace(config, String(body.url ?? ""), body.name);
      return json(res, 201, { marketplace: m });
    }
    if (req.method === "POST" && pathname === "/api/plugins/marketplaces/refresh") {
      const body = (await readJsonBody(req)) as { id?: string };
      const r = await refreshMarketplace(config, String(body.id ?? ""));
      return json(res, 200, r);
    }
    const mRemove = pathname.match(/^\/api\/plugins\/marketplaces\/([^/]+)$/);
    if (req.method === "DELETE" && mRemove) {
      await removeMarketplace(config, decodeURIComponent(mRemove[1]));
      return json(res, 200, { ok: true });
    }

    if (req.method === "GET" && pathname === "/api/plugins/catalog") {
      const page = q.page ? Number(q.page) : undefined;
      const pageSize = q.pageSize ? Number(q.pageSize) : undefined;
      const catalog = await searchCatalog(config, {
        q: q.q,
        marketplaceId: q.marketplace,
        installed: q.installed === "true" ? true : q.installed === "false" ? false : undefined,
        page: Number.isFinite(page) ? page : undefined,
        pageSize: Number.isFinite(pageSize) ? pageSize : undefined,
        category: q.category,
      });
      return json(res, 200, catalog);
    }

    if (req.method === "GET" && pathname === "/api/plugins/lifecycle-status") {
      const statuses: Record<string, PluginDeployStatus> = {};
      let anyBusy = false;
      for (const [id, st] of listPluginDeployStatuses()) {
        statuses[id] = st;
        if (st.state === "installing" || st.state === "deploying") anyBusy = true;
      }
      return json(res, 200, { statuses, anyBusy });
    }

    if (req.method === "GET" && pathname === "/api/plugins/installed") {
      const plugins = getInstalledPlugins(config).map((p) => ({
        ...p,
        config: undefined,
        deployStatus: getPluginDeployStatus(p.id),
      }));
      return json(res, 200, { plugins });
    }

    if (req.method === "POST" && pathname === "/api/plugins/redeploy") {
      const r = await redeployAll(config);
      return json(res, 200, r);
    }

    if (req.method === "POST" && pathname === "/api/plugins/sync-cli-cache") {
      const r = await syncCliCachePlugins(config);
      return json(res, 200, r);
    }

    if (req.method === "POST" && pathname === "/api/plugins/install") {
      const body = (await readJsonBody(req)) as {
        marketplaceId?: string;
        name?: string;
        instanceName?: string;
      };
      const plugin = await installPlugin(
        config,
        String(body.marketplaceId ?? ""),
        String(body.name ?? ""),
        typeof body.instanceName === "string" && body.instanceName.trim()
          ? { instanceName: body.instanceName.trim(), background: true }
          : { background: true },
      );
      return json(res, 201, {
        plugin: { ...plugin, config: undefined, deployStatus: getPluginDeployStatus(plugin.id) },
      });
    }

    const installedRoute = matchInstalledPluginRoute(pathname);
    if (installedRoute?.sub === "mcp-login" && req.method === "POST") {
      const body = (await readJsonBody(req)) as {
        server?: string;
        configDir?: string;
        account?: string;
      };
      const result = await startMcpLogin(
        config,
        installedRoute.id,
        String(body.server ?? ""),
        body.configDir,
        resolvePublicAppBase(req, config),
        claudeAccountOf(config, body.account),
      );
      return json(res, 200, result);
    }

    if (installedRoute?.sub === "detail") {
      const id = installedRoute.id;
      if (req.method === "GET") {
        return json(res, 200, getPluginDetail(config, id));
      }
      if (req.method === "DELETE") {
        await uninstallPlugin(config, id);
        return json(res, 200, { ok: true });
      }
      if (req.method === "POST") {
        const body = (await readJsonBody(req)) as { action?: string; enabled?: boolean };
        if (body.action === "update") {
          const plugin = await updatePlugin(config, id, { background: true });
          return json(res, 200, {
            plugin: { ...plugin, config: undefined, deployStatus: getPluginDeployStatus(id) },
          });
        }
        if (body.action === "enable" || body.action === "disable") {
          const plugin = await setPluginEnabled(config, id, body.action === "enable");
          return json(res, 200, { plugin: { ...plugin, config: undefined } });
        }
        throw new ApiError(400, "unknown action");
      }
      if (req.method === "PUT" || req.method === "PATCH") {
        const body = await readJsonBody(req);
        const cfgBody =
          body && typeof body === "object" && "config" in (body as object)
            ? (body as { config: unknown }).config
            : body;
        const plugin = await patchPluginConfig(config, id, cfgBody);
        return json(res, 200, getPluginDetail(config, id));
      }
    }

    if (req.method === "GET" && pathname === "/api/plugins/mcp-login-status") {
      const id = (q.id ?? "").trim();
      if (!id) throw new ApiError(400, "id required");
      const session = getMcpLoginSession(id);
      if (!session) throw new ApiError(404, "login session not found");
      return json(res, 200, session);
    }

    if (req.method === "POST" && pathname === "/api/plugins/mcp-login") {
      const body = (await readJsonBody(req)) as {
        marketplaceId?: string;
        name?: string;
        server?: string;
        configDir?: string;
        account?: string;
      };
      const result = await startCatalogMcpLogin(
        config,
        String(body.marketplaceId ?? ""),
        String(body.name ?? ""),
        body.server,
        body.configDir,
        resolvePublicAppBase(req, config),
        claudeAccountOf(config, body.account),
      );
      return json(res, 200, result);
    }

    json(res, 404, { error: "not found" });
  } catch (err) {
    sendError(res, err);
  }
}
