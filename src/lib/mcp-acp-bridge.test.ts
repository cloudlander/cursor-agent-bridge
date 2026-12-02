import { afterEach, describe, expect, it } from "vitest";

import { toAcpMcpServer } from "./mcp-acp-bridge.js";

const saved = process.env.MCP_TEST_TOKEN;
afterEach(() => {
  if (saved === undefined) delete process.env.MCP_TEST_TOKEN;
  else process.env.MCP_TEST_TOKEN = saved;
});

describe("toAcpMcpServer", () => {
  it("converts a stdio server with env and interpolation", () => {
    process.env.MCP_TEST_TOKEN = "t0k";
    expect(
      toAcpMcpServer(
        "files",
        {
          command: "npx",
          args: ["-y", "srv", "${workspaceFolder}"],
          env: { TOKEN: "${env:MCP_TEST_TOKEN}", N: 3 },
        },
        "/ws",
      ),
    ).toEqual({
      type: "stdio",
      name: "files",
      command: "npx",
      args: ["-y", "srv", "/ws"],
      env: [
        { name: "TOKEN", value: "t0k" },
        { name: "N", value: "3" },
      ],
    });
  });

  it("converts remote servers to http, or sse when declared", () => {
    expect(
      toAcpMcpServer("web", { url: "https://x/mcp", headers: { Authorization: "Bearer a" } }, "/ws"),
    ).toEqual({
      type: "http",
      name: "web",
      url: "https://x/mcp",
      headers: [{ name: "Authorization", value: "Bearer a" }],
    });
    expect(toAcpMcpServer("old", { url: "https://x/sse", type: "sse" }, "/ws")).toMatchObject({
      type: "sse",
    });
  });

  it("skips entries with neither command nor url", () => {
    expect(toAcpMcpServer("empty", { env: {} }, "/ws")).toBeUndefined();
  });
});
