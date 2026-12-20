/**
 * Minimal stdio MCP server for direct-call tests. Tools:
 * - echo: returns its `text` argument (and `pid` as structured content)
 * - boom: returns an isError result
 * - slow: sleeps `ms` milliseconds, then answers "late"
 * - secret: returns the FAKE_MCP_SECRET env value, to prove env passthrough
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const server = new Server({ name: "fake-mcp", version: "1.0.0" }, { capabilities: { tools: {} } });

const object = (properties = {}) => ({ type: "object", properties });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    { name: "echo", description: "Echo text", inputSchema: object({ text: { type: "string" } }) },
    { name: "boom", description: "Always fails", inputSchema: object() },
    { name: "slow", description: "Sleeps", inputSchema: object({ ms: { type: "number" } }) },
    { name: "secret", description: "Reads env", inputSchema: object() },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params;
  if (name === "echo") {
    return { content: [{ type: "text", text: String(args.text ?? "") }], structuredContent: { pid: process.pid } };
  }
  if (name === "boom") return { content: [{ type: "text", text: "boom" }], isError: true };
  if (name === "slow") {
    await new Promise((resolve) => setTimeout(resolve, Number(args.ms ?? 0)));
    return { content: [{ type: "text", text: "late" }] };
  }
  if (name === "secret") return { content: [{ type: "text", text: process.env.FAKE_MCP_SECRET ?? "" }] };
  return { content: [{ type: "text", text: "unknown" }], isError: true };
});

await server.connect(new StdioServerTransport());
