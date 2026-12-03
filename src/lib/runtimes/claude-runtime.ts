/**
 * The Claude Code runtime: the ACP adapter `@agentclientprotocol/claude-agent-acp`
 * installed with npm under `~/.cursor-api-proxy/runtimes/claude/<version>/`
 * (no `-g`, no sudo). The adapter's `@anthropic-ai/claude-agent-sdk` ships the
 * native `claude` binary as a platform package, so pinning the adapter pins
 * the CLI too. A runtime survives a failed account verification.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const CLAUDE_ACP_PACKAGE = "@agentclientprotocol/claude-agent-acp";
export const CLAUDE_ACP_VERSION = "0.114.0";

const ADAPTER_ENTRY = path.join("dist", "index.js");

export type ClaudeRuntimeStatus = {
  installed: boolean;
  version: string;
  dir: string;
  adapterEntry?: string;
  /** Native `claude` binary bundled with the adapter's SDK. */
  cliPath?: string;
};

export function claudeRuntimeRoot(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.CURSOR_BRIDGE_CLAUDE_RUNTIME_DIR?.trim();
  if (explicit) return path.resolve(explicit);
  const home = env.HOME ?? env.USERPROFILE ?? os.homedir();
  return path.join(home, ".cursor-api-proxy", "runtimes", "claude");
}

export function claudeRuntimeDir(
  version: string = CLAUDE_ACP_VERSION,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return path.join(claudeRuntimeRoot(env), version);
}

function isMuslLibc(): boolean {
  const report = process.report?.getReport() as
    | { header?: { glibcVersionRuntime?: string } }
    | undefined;
  return !report?.header?.glibcVersionRuntime;
}

function platformPackages(): string[] {
  const base = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`;
  if (process.platform !== "linux") return [base];
  return isMuslLibc() ? [`${base}-musl`, base] : [base, `${base}-musl`];
}

function findBundledCli(runtimeDir: string, adapterDir: string): string | undefined {
  const exe = process.platform === "win32" ? "claude.exe" : "claude";
  for (const pkg of platformPackages()) {
    for (const root of [
      path.join(runtimeDir, "node_modules"),
      path.join(adapterDir, "node_modules"),
    ]) {
      const candidate = path.join(root, pkg, exe);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

export function resolveClaudeRuntime(
  version: string = CLAUDE_ACP_VERSION,
  env: NodeJS.ProcessEnv = process.env,
): ClaudeRuntimeStatus {
  const dir = claudeRuntimeDir(version, env);
  const adapterDir = path.join(dir, "node_modules", ...CLAUDE_ACP_PACKAGE.split("/"));
  const adapterEntry = path.join(adapterDir, ADAPTER_ENTRY);
  if (!fs.existsSync(adapterEntry)) {
    return { installed: false, version, dir };
  }
  return {
    installed: true,
    version,
    dir,
    adapterEntry,
    cliPath: findBundledCli(dir, adapterDir),
  };
}

/** `node <adapter>`: the adapter needs Node 22+, the same floor as the bridge. */
export function claudeAcpCommand(
  status: ClaudeRuntimeStatus = resolveClaudeRuntime(),
): { command: string; args: string[] } {
  if (!status.installed || !status.adapterEntry) {
    throw new Error(
      `Claude Code runtime ${status.version} is not installed (expected ${status.dir}); add a Claude Code account from the dashboard to install it`,
    );
  }
  return { command: process.execPath, args: [status.adapterEntry] };
}

let installing: Promise<ClaudeRuntimeStatus> | undefined;

/**
 * Install the pinned runtime. Concurrent calls share one install; an
 * installed runtime returns at once. npm writes to a sibling temp dir that is
 * renamed into place, so a crash never leaves a half-installed version.
 */
export function installClaudeRuntime(opts: {
  onProgress?: (line: string) => void;
  npmBin?: string;
  version?: string;
  timeoutMs?: number;
} = {}): Promise<ClaudeRuntimeStatus> {
  const version = opts.version ?? CLAUDE_ACP_VERSION;
  const current = resolveClaudeRuntime(version);
  if (current.installed) return Promise.resolve(current);
  installing ??= runNpmInstall(version, opts).finally(() => {
    installing = undefined;
  });
  return installing;
}

async function runNpmInstall(
  version: string,
  opts: { onProgress?: (line: string) => void; npmBin?: string; timeoutMs?: number },
): Promise<ClaudeRuntimeStatus> {
  const dir = claudeRuntimeDir(version);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const staging = fs.mkdtempSync(`${dir}.installing-`);
  try {
    fs.writeFileSync(
      path.join(staging, "package.json"),
      `${JSON.stringify({ private: true, name: "cursor-bridge-claude-runtime" }, null, 2)}\n`,
    );
    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        opts.npmBin ?? (process.platform === "win32" ? "npm.cmd" : "npm"),
        [
          "install",
          "--no-audit",
          "--no-fund",
          "--loglevel=http",
          `${CLAUDE_ACP_PACKAGE}@${version}`,
        ],
        { cwd: staging, env: process.env, stdio: ["ignore", "pipe", "pipe"] },
      );
      let tail = "";
      const onData = (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        tail = (tail + text).slice(-4000);
        for (const line of text.split(/\r?\n/)) {
          if (line.trim()) opts.onProgress?.(line.trim());
        }
      };
      child.stdout.on("data", onData);
      child.stderr.on("data", onData);
      const timer = setTimeout(
        () => child.kill("SIGKILL"),
        opts.timeoutMs ?? 15 * 60_000,
      );
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error(`npm install exited with code ${code}: ${tail.trim().slice(-1500)}`));
      });
    });
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(staging, dir);
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw error;
  }
  const status = resolveClaudeRuntime(version);
  if (!status.installed) {
    throw new Error(`npm finished but ${CLAUDE_ACP_PACKAGE} is missing from ${dir}`);
  }
  return status;
}
