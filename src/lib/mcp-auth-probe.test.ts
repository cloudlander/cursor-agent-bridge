import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { describe, expect, it } from "vitest";

import { parseAuthResult, pickAuthTool, probeMcpAuth } from "./mcp-auth-probe.js";

describe("pickAuthTool", () => {
  it("finds auth/session status tools without required args", () => {
    expect(pickAuthTool([{ name: "get_case" }, { name: "ccv_session_status" }])).toBe("ccv_session_status");
    expect(pickAuthTool([{ name: "auth_status" }])).toBe("auth_status");
    expect(pickAuthTool([{ name: "x_auth_status", inputSchema: { required: ["id"] } }])).toBeNull();
    expect(pickAuthTool([{ name: "list_issues" }])).toBeNull();
  });
});

describe("parseAuthResult", () => {
  it("reads authRequired from JSON text content", () => {
    const wrap = (o: unknown) => ({ content: [{ type: "text", text: JSON.stringify(o) }] });
    expect(parseAuthResult(wrap({ authRequired: true, authMessage: "expired" }))).toEqual({
      required: true,
      detail: "expired",
    });
    expect(parseAuthResult(wrap({ authRequired: false }))?.required).toBe(false);
    expect(parseAuthResult(wrap({ loggedIn: true }))).toBeUndefined();
    expect(parseAuthResult({ content: [{ type: "text", text: "nope" }] })).toBeUndefined();
  });
});

describe("probeMcpAuth", () => {
  const serverScript = (authRequired: boolean | null) => `
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (l) => {
  const m = JSON.parse(l);
  if (m.id === undefined) return;
  const reply = (result) => console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
  if (m.method === "initialize") reply({ protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "t", version: "1" } });
  else if (m.method === "tools/list") reply({ tools: ${authRequired === null ? "[]" : '[{ name: "t_session_status", inputSchema: { type: "object" } }]'} });
  else if (m.method === "tools/call") reply({ content: [{ type: "text", text: JSON.stringify({ authRequired: ${authRequired}, authMessage: "log in" }) }] });
});`;

  function run(authRequired: boolean | null, knownTool?: string) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-probe-"));
    const file = path.join(dir, "server.cjs");
    fs.writeFileSync(file, serverScript(authRequired));
    return probeMcpAuth({ command: process.execPath, args: [file] }, { timeoutMs: 10_000, knownTool });
  }

  it("reports authentication required", async () => {
    expect(await run(true)).toEqual({
      tool: "t_session_status",
      auth: { required: true, detail: "log in" },
    });
  });

  it("reports a healthy login and reuses a known tool", async () => {
    expect((await run(false, "t_session_status"))?.auth?.required).toBe(false);
  });

  it("reports servers without an auth tool", async () => {
    expect(await run(null)).toEqual({ tool: null });
  });

  it("expands ${env:NAME} in the server env like the CLI does", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-probe-"));
    const file = path.join(dir, "server.cjs");
    fs.writeFileSync(file, serverScript(false).replace("authRequired: false", "authRequired: process.env.PROBE_KEY !== 'real'"));
    process.env.PROBE_SRC = "real";
    try {
      const probe = await probeMcpAuth(
        { command: process.execPath, args: [file], env: { PROBE_KEY: "${env:PROBE_SRC}" } },
        { timeoutMs: 10_000 },
      );
      expect(probe?.auth?.required).toBe(false);
    } finally {
      delete process.env.PROBE_SRC;
    }
  });

  it("returns null for an unstartable command", async () => {
    expect(await probeMcpAuth({ command: "/nonexistent/bin" }, { timeoutMs: 2000 })).toBeNull();
  });
});
