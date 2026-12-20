import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { BridgeConfig } from "./config.js";
import {
  callServerTool,
  closeAllMcpConnections,
  listDirectCallableServers,
  listServerTools,
  McpDirectError,
} from "./mcp-direct.js";
import { testBridgeConfig } from "./test-bridge-config.js";
import * as toolsManager from "./tools-manager.js";

const FAKE = fileURLToPath(new URL("./__tests__/fake-mcp-stdio-server.mjs", import.meta.url));

let dir: string;
let config: BridgeConfig;
let savedHome: string | undefined;

function writeMcp(servers: Record<string, unknown>): void {
  fs.writeFileSync(path.join(dir, "cfg", "mcp.json"), JSON.stringify({ mcpServers: servers }));
}

const stdio = (extra: Record<string, unknown> = {}) => ({ command: process.execPath, args: [FAKE], ...extra });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-direct-"));
  fs.mkdirSync(path.join(dir, "cfg"));
  savedHome = process.env.HOME;
  process.env.HOME = dir;
  config = testBridgeConfig({
    workspace: dir,
    sessionsLogPath: path.join(dir, "state", "sessions.log"),
    configDirs: [path.join(dir, "cfg")],
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await closeAllMcpConnections();
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("listDirectCallableServers", () => {
  it("offers stdio and header-authenticated remote servers only", () => {
    writeMcp({
      local: stdio(),
      authed: { url: "https://mcp.example/api", headers: { Authorization: "Bearer x" } },
      oauth: { url: "https://mcp.example/oauth" },
      broken: {},
    });
    expect(listDirectCallableServers(config).map((s) => [s.name, s.transport])).toEqual([
      ["authed", "http"],
      ["local", "stdio"],
    ]);
  });

  it("hides servers disabled in the Tools view", () => {
    writeMcp({ local: stdio(), off: stdio() });
    fs.mkdirSync(path.join(dir, "state"), { recursive: true });
    fs.writeFileSync(path.join(dir, "state", "tools-state.json"), JSON.stringify({ version: 1, disabledMcps: ["off"] }));
    expect(listDirectCallableServers(config).map((s) => s.name)).toEqual(["local"]);
  });

  it("hides servers the CLI reports as needing login, failing or disabled", () => {
    writeMcp({ ok: stdio(), login: stdio(), down: stdio(), off: stdio(), fresh: stdio() });
    const info = (name: string, status: toolsManager.McpHealth) => ({
      name,
      source: "user" as const,
      transport: "stdio" as const,
      detail: "",
      enabled: true,
      status,
    });
    const real = toolsManager.getToolsSnapshot(config);
    vi.spyOn(toolsManager, "getToolsSnapshot").mockReturnValue({
      ...real,
      mcp: [info("ok", "ok"), info("login", "auth_required"), info("down", "unavailable"), info("off", "disabled")],
    });
    expect(listDirectCallableServers(config).map((s) => [s.name, s.status])).toEqual([
      ["fresh", "unknown"],
      ["ok", "ok"],
    ]);
  });
});

describe("direct calls", () => {
  it("lists tools and calls one with its arguments", async () => {
    writeMcp({ local: stdio() });
    const tools = await listServerTools(config, "local");
    expect(tools.map((t) => t.name)).toEqual(["echo", "boom", "slow", "secret"]);
    expect(tools[0]).toMatchObject({ description: "Echo text", inputSchema: { type: "object" } });

    const result = await callServerTool(config, "local", "echo", { text: "hi" });
    expect(result).toMatchObject({ content: [{ type: "text", text: "hi" }], isError: false });
  });

  it("reuses one connection across calls and reconnects when the definition changes", async () => {
    writeMcp({ local: stdio() });
    const pid = async () =>
      ((await callServerTool(config, "local", "echo", {})).structuredContent as { pid: number }).pid;
    const first = await pid();
    expect(await pid()).toBe(first);
    writeMcp({ local: stdio({ env: { CHANGED: "1" } }) });
    expect(await pid()).not.toBe(first);
  });

  it("passes the server env through and interpolates ${env:NAME}", async () => {
    process.env.MCP_DIRECT_TEST_VALUE = "from-bridge";
    try {
      writeMcp({ local: stdio({ env: { FAKE_MCP_SECRET: "${env:MCP_DIRECT_TEST_VALUE}" } }) });
      const result = await callServerTool(config, "local", "secret", {});
      expect(result.content).toEqual([{ type: "text", text: "from-bridge" }]);
    } finally {
      delete process.env.MCP_DIRECT_TEST_VALUE;
    }
  });

  it("returns a tool's own error as isError", async () => {
    writeMcp({ local: stdio() });
    expect(await callServerTool(config, "local", "boom", {})).toMatchObject({ isError: true });
  });

  it("answers 404 for an unknown, unsupported or disabled server and an unknown tool", async () => {
    writeMcp({ local: stdio(), oauth: { url: "https://mcp.example/oauth" } });
    await expect(listServerTools(config, "oauth")).rejects.toMatchObject({ status: 404, code: "server_not_found" });
    await expect(callServerTool(config, "ghost", "echo", {})).rejects.toMatchObject({ status: 404, code: "server_not_found" });
    await expect(callServerTool(config, "local", "nope", {})).rejects.toMatchObject({ status: 404, code: "tool_not_found" });
  });

  it("times out a slow call with 504 and keeps the server usable", async () => {
    writeMcp({ local: stdio() });
    const err = await callServerTool(config, "local", "slow", { ms: 5_000 }, { timeoutMs: 1_000 }).catch((e) => e);
    expect(err).toBeInstanceOf(McpDirectError);
    expect(err).toMatchObject({ status: 504, code: "timeout" });
    expect(await callServerTool(config, "local", "echo", { text: "ok" })).toMatchObject({ isError: false });
  });

  it("answers 502 when the server cannot start", async () => {
    writeMcp({ dead: { command: path.join(dir, "no-such-binary") } });
    await expect(listServerTools(config, "dead")).rejects.toMatchObject({ status: 502, code: "mcp_unavailable" });
  });

  it("stops using a cached connection once the server is disabled", async () => {
    writeMcp({ local: stdio() });
    await callServerTool(config, "local", "echo", {});
    fs.mkdirSync(path.join(dir, "state"), { recursive: true });
    fs.writeFileSync(path.join(dir, "state", "tools-state.json"), JSON.stringify({ version: 1, disabledMcps: ["local"] }));
    await expect(callServerTool(config, "local", "echo", {})).rejects.toMatchObject({ status: 404 });
  });
});
