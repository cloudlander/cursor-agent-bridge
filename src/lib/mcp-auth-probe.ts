import { spawn } from "node:child_process";

/**
 * Convention for stdio MCP servers that track their own login: expose a tool named
 * `auth_status`, `<prefix>_auth_status` or `<prefix>_session_status` that takes no
 * required arguments and returns JSON text with a boolean `authRequired`
 * (optional string `authMessage` explains why).
 */
const AUTH_TOOL_RE = /(^|_)(auth|session)_status$/;

export type McpAuthResult = { required: boolean; detail?: string };

export type McpAuthProbe = {
  /** Auth-status tool found on the server; null when it has none. */
  tool: string | null;
  auth?: McpAuthResult;
};

type StdioDef = Record<string, unknown>;

type ToolInfo = { name: string; inputSchema?: { required?: unknown } };

export function pickAuthTool(tools: ToolInfo[]): string | null {
  const found = tools.find((t) => {
    if (!AUTH_TOOL_RE.test(t.name)) return false;
    const required = t.inputSchema?.required;
    return !Array.isArray(required) || required.length === 0;
  });
  return found?.name ?? null;
}

export function parseAuthResult(result: unknown): McpAuthResult | undefined {
  const content = (result as { content?: unknown } | null)?.content;
  if (!Array.isArray(content)) return undefined;
  for (const part of content) {
    const text = (part as { type?: string; text?: unknown })?.text;
    if (typeof text !== "string") continue;
    try {
      const data = JSON.parse(text) as { authRequired?: unknown; authMessage?: unknown };
      if (typeof data.authRequired === "boolean") {
        return {
          required: data.authRequired,
          detail: typeof data.authMessage === "string" ? data.authMessage : undefined,
        };
      }
    } catch {
      /* not JSON */
    }
  }
  return undefined;
}

/**
 * Start the stdio server, find its auth-status tool (or use `knownTool`) and call it.
 * Never rejects: a server that cannot be probed is reported as having no auth info.
 */
export function probeMcpAuth(
  def: StdioDef,
  opts: { timeoutMs: number; knownTool?: string },
): Promise<McpAuthProbe | null> {
  const command = typeof def.command === "string" ? def.command : "";
  if (!command) return Promise.resolve(null);
  const args = Array.isArray(def.args) ? def.args.filter((a): a is string => typeof a === "string") : [];
  const defEnv =
    def.env && typeof def.env === "object"
      ? Object.fromEntries(
          Object.entries(def.env as Record<string, unknown>)
            .filter((e): e is [string, string] => typeof e[1] === "string")
            // The CLI expands ${env:NAME} in mcp.json; do the same so the probe sees real values.
            .map(([k, v]) => [k, v.replace(/\$\{env:([^}]+)\}/g, (_, n: string) => process.env[n] ?? "")]),
        )
      : {};

  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, {
        cwd: typeof def.cwd === "string" ? def.cwd : undefined,
        env: { ...process.env, ...defEnv },
        stdio: ["pipe", "pipe", "ignore"],
      });
    } catch {
      resolve(null);
      return;
    }

    let done = false;
    let buf = "";
    let nextId = 1;
    const pending = new Map<number, (msg: { result?: unknown; error?: unknown }) => void>();

    const finish = (value: McpAuthProbe | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.kill("SIGKILL");
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), opts.timeoutMs);

    const send = (msg: Record<string, unknown>) => {
      child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
    };
    const request = (method: string, params: unknown) =>
      new Promise<{ result?: unknown; error?: unknown }>((res) => {
        const id = nextId++;
        pending.set(id, res);
        send({ id, method, params });
      });

    child.on("error", () => finish(null));
    child.on("exit", () => finish(null));
    child.stdin?.on("error", () => finish(null));
    child.stdout?.on("data", (c: Buffer) => {
      buf += c.toString();
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line) as { id?: unknown; result?: unknown; error?: unknown };
          if (typeof msg.id === "number") pending.get(msg.id)?.(msg);
        } catch {
          /* log noise on stdout */
        }
      }
    });

    void (async () => {
      const init = await request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "cursor-api-proxy-tools", version: "1" },
      });
      if (init.error) return finish(null);
      send({ method: "notifications/initialized" });

      let tool = opts.knownTool ?? null;
      if (!tool) {
        const listed = await request("tools/list", {});
        const tools = (listed.result as { tools?: ToolInfo[] } | undefined)?.tools;
        tool = Array.isArray(tools) ? pickAuthTool(tools) : null;
        if (!tool) return finish({ tool: null });
      }
      const called = await request("tools/call", { name: tool, arguments: {} });
      finish({ tool, auth: called.error ? undefined : parseAuthResult(called.result) });
    })();
  });
}
