import * as path from "node:path";

import { spawnClaudeMcpLogin, stripTerminalEscapes } from "../claude-mcp.js";
import type { BridgeConfig } from "../config.js";
import { toAcpMcpServer } from "../mcp-acp-bridge.js";
import { configuredServers, refreshMcpStatus } from "../tools-manager.js";
import { runMcpLogin, type McpLoginOptions, type McpLoginResult } from "./mcp-login.js";
import { ApiError } from "./store.js";

/**
 * OAuth login of one MCP server for a Claude Code account: the same dialog
 * and callback relay as the Cursor login, with `claude mcp login` behind it.
 */
export function startClaudeMcpLogin(
  config: BridgeConfig,
  accountDir: string,
  mcpKey: string,
  options?: McpLoginOptions,
): Promise<McpLoginResult> {
  const def = configuredServers(config)[mcpKey];
  if (!def) {
    throw new ApiError(404, `MCP server "${mcpKey}" is not configured; enable the plugin first`);
  }
  const server = toAcpMcpServer(mcpKey, def, config.workspace);
  if (!server || (server.type !== "http" && server.type !== "sse")) {
    throw new ApiError(400, `MCP server "${mcpKey}" is not a remote (HTTP/SSE) server and has no OAuth login`);
  }
  return runMcpLogin(
    {
      mcpKey: `claude:${path.basename(accountDir)}:${mcpKey}`,
      manualCommand: "",
      spawn: () => spawnClaudeMcpLogin(accountDir, server, config.workspace),
      cleanOutput: stripTerminalEscapes,
      onExit: (code) => {
        if (code === 0) void refreshMcpStatus(config, accountDir);
      },
    },
    options,
  );
}
