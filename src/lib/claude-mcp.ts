/**
 * Claude Code's own MCP client, driven through its CLI: `claude mcp list`
 * checks the servers, `claude mcp login` signs in to one. Both run in a
 * private `CLAUDE_CONFIG_DIR` seeded from the account's `claude-home/` and
 * holding the servers in `.claude.json`, the same definitions a run hands to
 * `session/new`, so OAuth tokens saved here match what a run looks up.
 */

import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import type { AcpMcpServer } from "./acp-connection.js";
import { buildAcpSpawnEnv } from "./acp-spawn.js";
import { CLAUDE_HOME_DIR, readClaudeSecrets } from "./claude-account-store.js";
import { writeFileAtomic } from "./plugins/store.js";
import { createClaudeRunConfigDir, type RunConfigDir } from "./run-config-dir.js";
import { resolveClaudeRuntime } from "./runtimes/claude-runtime.js";

const MCP_LIST_TIMEOUT_MS = 90_000;

/** OSC (hyperlinks, titles) and CSI (colors, cursor) sequences a pty adds. */
const OSC_RE = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
const CSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

export function stripTerminalEscapes(text: string): string {
  return text.replace(OSC_RE, "").replace(CSI_RE, "").replace(/\r/g, "");
}

/** The `claude` binary an account runs: its own override, else the runtime's bundled one. */
export function claudeCliPath(accountDir: string): string {
  const own = readClaudeSecrets(accountDir).CLAUDE_CODE_EXECUTABLE?.trim();
  const bin = own || resolveClaudeRuntime().cliPath;
  if (!bin) {
    throw new Error("Claude Code runtime is not installed; add a Claude Code account from the dashboard");
  }
  return bin;
}

/** ACP `mcpServers` as the `.claude.json` map; mirrors how the ACP adapter hands them to Claude. */
export function claudeMcpServersConfig(servers: readonly AcpMcpServer[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const server of servers) {
    if (server.type === "http" || server.type === "sse") {
      out[server.name] = {
        type: server.type,
        url: server.url,
        ...(server.headers?.length
          ? { headers: Object.fromEntries(server.headers.map((h) => [h.name, h.value])) }
          : {}),
      };
    } else {
      out[server.name] = {
        type: "stdio",
        command: server.command,
        args: server.args ?? [],
        ...(server.env?.length
          ? { env: Object.fromEntries(server.env.map((e) => [e.name, e.value])) }
          : {}),
      };
    }
  }
  return out;
}

/** A private config dir for `accountDir` whose `.claude.json` lists `servers`. */
export function prepareClaudeMcpDir(
  accountDir: string,
  servers: readonly AcpMcpServer[],
): RunConfigDir {
  const run = createClaudeRunConfigDir(path.join(accountDir, CLAUDE_HOME_DIR));
  try {
    const file = path.join(run.dir, ".claude.json");
    let existing: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) existing = parsed;
    } catch {
      /* no template state */
    }
    writeFileAtomic(
      file,
      JSON.stringify({ ...existing, mcpServers: claudeMcpServersConfig(servers) }),
      0o600,
    );
  } catch (error) {
    run.dispose();
    throw error;
  }
  return run;
}

function claudeEnv(accountDir: string, configDir: string): NodeJS.ProcessEnv {
  return buildAcpSpawnEnv({
    DISABLE_AUTOUPDATER: "1",
    ...readClaudeSecrets(accountDir),
    CLAUDE_CONFIG_DIR: configDir,
  });
}

/** `claude mcp list` for the account: health-checks every server in `servers`. */
export async function runClaudeMcpList(
  accountDir: string,
  servers: readonly AcpMcpServer[],
  cwd: string,
): Promise<string> {
  const bin = claudeCliPath(accountDir);
  const run = prepareClaudeMcpDir(accountDir, servers);
  try {
    return await new Promise<string>((resolve, reject) => {
      const child = spawn(bin, ["mcp", "list"], {
        cwd,
        env: claudeEnv(accountDir, run.dir),
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("claude mcp list timed out"));
      }, MCP_LIST_TIMEOUT_MS);
      child.stdout?.on("data", (c: Buffer) => (stdout += c.toString()));
      child.stderr?.on("data", (c: Buffer) => (stderr += c.toString()));
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        if (code === 0 || stdout.trim()) resolve(stdout);
        else reject(new Error(stderr.trim().slice(0, 300) || `claude mcp list exited with ${code}`));
      });
    });
  } finally {
    run.dispose();
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** The command that gives `argv` a pseudo-terminal: `claude mcp login` refuses to run without one. */
function ptyCommand(argv: string[]): { command: string; args: string[] } {
  if (process.platform === "linux") {
    return { command: "script", args: ["-qfec", argv.map(shellQuote).join(" "), "/dev/null"] };
  }
  if (process.platform === "darwin") {
    return { command: "script", args: ["-q", "/dev/null", ...argv] };
  }
  throw new Error("Claude MCP login needs a pseudo-terminal (Linux or macOS)");
}

/**
 * Start `claude mcp login <server.name>` for the account. Its OAuth tokens are
 * saved to the account's `claude-home/` once the process ends (see
 * `createClaudeRunConfigDir`). `stdin` is closed: Claude also accepts the
 * pasted redirect URL there, but the web flow forwards the OAuth callback to
 * the login process's loopback listener, so nothing writes here. It must not
 * be a pipe — Node hands the child a socket for stdio "pipe" on macOS, and
 * the `script` wrapper then fails `tcgetattr` with "Operation not supported on
 * socket", killing the login before it prints the auth URL.
 */
export function spawnClaudeMcpLogin(
  accountDir: string,
  server: AcpMcpServer,
  cwd: string,
): ChildProcess {
  const bin = claudeCliPath(accountDir);
  const run = prepareClaudeMcpDir(accountDir, [server]);
  let child: ChildProcess;
  try {
    const { command, args } = ptyCommand([bin, "mcp", "login", server.name, "--no-browser"]);
    child = spawn(command, args, {
      cwd,
      env: claudeEnv(accountDir, run.dir),
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    run.dispose();
    throw error;
  }
  child.on("exit", () => run.dispose());
  child.on("error", () => run.dispose());
  return child;
}
