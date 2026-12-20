import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";

import type { AcpMcpServer } from "./acp-connection.js";
import type { BridgeConfig } from "./config.js";
import { toAcpMcpServer } from "./mcp-acp-bridge.js";
import { getToolsSnapshot, readEnabledMcpServers, type McpHealth } from "./tools-manager.js";

/**
 * Direct MCP tool calls for apps: connect to an enabled MCP server and call its
 * tools without a model. Only servers the bridge can authenticate on its own
 * are offered (stdio, or http/sse with static headers); OAuth servers keep
 * their token in the CLI's store, so they never show up here.
 */

const IDLE_MS = 5 * 60_000;
const TOOL_LIST_TTL_MS = 60_000;
const CONNECT_TIMEOUT_MS = 30_000;
export const MIN_CALL_TIMEOUT_MS = 1_000;
export const DEFAULT_CALL_TIMEOUT_MS = 60_000;
export const MAX_CALL_TIMEOUT_MS = 10 * 60_000;

export type DirectServer = {
  name: string;
  transport: "stdio" | "http" | "sse";
  status: McpHealth;
  spec: AcpMcpServer;
};

export type DirectTool = {
  name: string;
  description?: string;
  inputSchema: unknown;
};

export type DirectCallResult = {
  content: unknown[];
  structuredContent?: unknown;
  isError: boolean;
};

export class McpDirectError extends Error {
  constructor(
    readonly status: number,
    readonly code: "server_not_found" | "tool_not_found" | "mcp_unavailable" | "timeout",
    message: string,
  ) {
    super(message);
  }
}

const UNSUPPORTED_STATUS: readonly McpHealth[] = ["auth_required", "unavailable", "disabled"];

/**
 * The one place that decides which servers an app may reach: enabled in the
 * Tools view, a transport the bridge can authenticate itself, and a CLI status
 * that is not a login or connection failure.
 */
export function listDirectCallableServers(config: BridgeConfig): DirectServer[] {
  const status = new Map(getToolsSnapshot(config).mcp.map((m) => [m.name, m.status]));
  const out: DirectServer[] = [];
  for (const [name, def] of Object.entries(readEnabledMcpServers(config))) {
    const spec = toAcpMcpServer(name, def, config.workspace);
    if (!spec) continue;
    const remote = spec.type === "http" || spec.type === "sse";
    if (remote && !(spec.headers && spec.headers.length > 0)) continue;
    const health = status.get(name) ?? "unknown";
    if (UNSUPPORTED_STATUS.includes(health)) continue;
    out.push({ name, transport: spec.type ?? "stdio", status: health, spec });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

type Connection = {
  sig: string;
  client: Client;
  tools?: { at: number; list: DirectTool[] };
  idle?: NodeJS.Timeout;
};

const connections = new Map<string, Connection>();
const connecting = new Map<string, { sig: string; promise: Promise<Connection> }>();

function stringEnv(extra: Array<{ name: string; value: string }>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (typeof v === "string") env[k] = v;
  for (const { name, value } of extra) env[name] = value;
  return env;
}

function makeTransport(spec: AcpMcpServer): Transport {
  if (spec.type === "http" || spec.type === "sse") {
    const headers = Object.fromEntries((spec.headers ?? []).map((h) => [h.name, h.value]));
    const url = new URL(spec.url);
    const requestInit = { headers };
    return spec.type === "sse"
      ? new SSEClientTransport(url, { requestInit })
      : new StreamableHTTPClientTransport(url, { requestInit });
  }
  return new StdioClientTransport({
    command: spec.command,
    args: spec.args ? [...spec.args] : [],
    env: stringEnv(spec.env ?? []),
    stderr: "ignore",
  });
}

async function dropConnection(name: string): Promise<void> {
  const conn = connections.get(name);
  connections.delete(name);
  if (!conn) return;
  if (conn.idle) clearTimeout(conn.idle);
  await conn.client.close().catch(() => undefined);
}

function touch(name: string, conn: Connection): void {
  if (conn.idle) clearTimeout(conn.idle);
  conn.idle = setTimeout(() => void dropConnection(name), IDLE_MS);
  conn.idle.unref?.();
}

async function connect(server: DirectServer): Promise<Connection> {
  const sig = JSON.stringify(server.spec);
  const existing = connections.get(server.name);
  if (existing) {
    if (existing.sig === sig) return existing;
    await dropConnection(server.name);
  }
  const pending = connecting.get(server.name);
  if (pending && pending.sig === sig) return pending.promise;

  const promise = (async () => {
    const client = new Client({ name: "cursor-agent-bridge", version: "1.0.0" });
    client.onclose = () => {
      const current = connections.get(server.name);
      if (current?.client === client) void dropConnection(server.name);
    };
    try {
      await client.connect(makeTransport(server.spec), { timeout: CONNECT_TIMEOUT_MS });
    } catch (error) {
      await client.close().catch(() => undefined);
      throw error;
    }
    const conn: Connection = { sig, client };
    connections.set(server.name, conn);
    touch(server.name, conn);
    return conn;
  })();
  connecting.set(server.name, { sig, promise });
  try {
    return await promise;
  } finally {
    if (connecting.get(server.name)?.promise === promise) connecting.delete(server.name);
  }
}

function unavailable(server: string, error: unknown): McpDirectError {
  const detail = error instanceof Error ? error.message : String(error);
  return new McpDirectError(502, "mcp_unavailable", `MCP server "${server}" is unavailable: ${detail}`.slice(0, 500));
}

async function connectOrFail(server: DirectServer): Promise<Connection> {
  try {
    return await connect(server);
  } catch (error) {
    throw unavailable(server.name, error);
  }
}

async function fetchTools(conn: Connection): Promise<DirectTool[]> {
  const list: DirectTool[] = [];
  let cursor: string | undefined;
  do {
    const page = await conn.client.listTools(cursor ? { cursor } : undefined);
    for (const tool of page.tools) {
      list.push({
        name: tool.name,
        ...(tool.description ? { description: tool.description } : {}),
        inputSchema: tool.inputSchema,
      });
    }
    cursor = page.nextCursor;
  } while (cursor);
  conn.tools = { at: Date.now(), list };
  return list;
}

function pickServer(config: BridgeConfig, name: string): DirectServer {
  const server = listDirectCallableServers(config).find((s) => s.name === name);
  if (!server) {
    // Unsupported, disabled and unknown look alike, so a caller learns no server names.
    void dropConnection(name);
    throw new McpDirectError(404, "server_not_found", "MCP server not found");
  }
  return server;
}

export async function listServerTools(config: BridgeConfig, name: string): Promise<DirectTool[]> {
  const server = pickServer(config, name);
  const conn = await connectOrFail(server);
  try {
    const list = await fetchTools(conn);
    touch(name, conn);
    return list;
  } catch (error) {
    await dropConnection(name);
    throw unavailable(name, error);
  }
}

export async function callServerTool(
  config: BridgeConfig,
  name: string,
  tool: string,
  args: Record<string, unknown>,
  opts: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<DirectCallResult> {
  const server = pickServer(config, name);
  const conn = await connectOrFail(server);
  const timeout = Math.min(
    MAX_CALL_TIMEOUT_MS,
    Math.max(MIN_CALL_TIMEOUT_MS, Math.round(opts.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS)),
  );
  try {
    let known = conn.tools && Date.now() - conn.tools.at < TOOL_LIST_TTL_MS ? conn.tools.list : undefined;
    if (!known?.some((t) => t.name === tool)) known = await fetchTools(conn);
    if (!known.some((t) => t.name === tool)) {
      touch(name, conn);
      throw new McpDirectError(404, "tool_not_found", "Tool not found on this MCP server");
    }
    const result = await conn.client.callTool({ name: tool, arguments: args }, undefined, {
      timeout: timeout,
      signal: opts.signal,
    });
    touch(name, conn);
    return {
      content: Array.isArray(result.content) ? result.content : [],
      ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
      isError: result.isError === true,
    };
  } catch (error) {
    if (error instanceof McpDirectError) throw error;
    if (error instanceof McpError && error.code === ErrorCode.RequestTimeout) {
      throw new McpDirectError(504, "timeout", `Tool call timed out after ${timeout} ms`);
    }
    if (error instanceof McpError && error.code === ErrorCode.InvalidParams) {
      // The server rejected the call itself (bad arguments, tool removed); the connection is fine.
      touch(name, conn);
      return {
        content: [{ type: "text", text: error.message }],
        isError: true,
      };
    }
    if (opts.signal?.aborted) {
      touch(name, conn);
      throw new McpDirectError(502, "mcp_unavailable", "Request cancelled");
    }
    await dropConnection(name);
    throw unavailable(name, error);
  }
}

/** Close every cached connection (stdio servers are child processes). */
export async function closeAllMcpConnections(): Promise<void> {
  connecting.clear();
  await Promise.all([...connections.keys()].map((name) => dropConnection(name)));
}
