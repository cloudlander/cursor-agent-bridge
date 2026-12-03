import type { AcpMcpServer } from "./acp-connection.js";
import type { BridgeConfig } from "./config.js";
import { readEnabledMcpServers } from "./tools-manager.js";

type RawDef = Record<string, unknown>;

/** Cursor's `mcp.json` interpolation: `${env:NAME}` and `${workspaceFolder}`. */
function interpolate(value: string, workspaceDir: string): string {
  return value
    .replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => process.env[name] ?? "")
    .replace(/\$\{workspaceFolder\}/g, workspaceDir);
}

function pairs(
  raw: unknown,
  workspaceDir: string,
): Array<{ name: string; value: string }> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  return Object.entries(raw as Record<string, unknown>)
    .filter(([, v]) => typeof v === "string" || typeof v === "number")
    .map(([name, v]) => ({ name, value: interpolate(String(v), workspaceDir) }));
}

/** One Cursor `mcp.json` entry as an ACP `mcpServers` item; undefined when it names no command or url. */
export function toAcpMcpServer(
  name: string,
  def: RawDef,
  workspaceDir: string,
): AcpMcpServer | undefined {
  if (typeof def.url === "string" && def.url) {
    const kind = String(def.type ?? def.transport ?? "").toLowerCase();
    return {
      type: kind === "sse" ? "sse" : "http",
      name,
      url: interpolate(def.url, workspaceDir),
      headers: pairs(def.headers, workspaceDir),
    };
  }
  if (typeof def.command === "string" && def.command) {
    return {
      type: "stdio",
      name,
      command: interpolate(def.command, workspaceDir),
      args: Array.isArray(def.args)
        ? def.args
            .filter((a): a is string => typeof a === "string")
            .map((a) => interpolate(a, workspaceDir))
        : [],
      env: pairs(def.env, workspaceDir),
    };
  }
  return undefined;
}

/**
 * The MCP servers the Tools view has enabled, in ACP shape, so an agent
 * without its own Cursor config (Claude Code) gets the same tools.
 */
export function mcpServersForAcp(
  config: BridgeConfig,
  workspaceDir: string,
): AcpMcpServer[] {
  const out: AcpMcpServer[] = [];
  for (const [name, def] of Object.entries(readEnabledMcpServers(config))) {
    const server = toAcpMcpServer(name, def, workspaceDir);
    if (server) out.push(server);
  }
  return out;
}
