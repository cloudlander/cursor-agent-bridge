import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import type { BridgeConfig } from "./config.js";
import { seedChatOnlyCursorDir } from "./plugins/deploy.js";

/**
 * A workspace the client asked for that the proxy will not use, such as an
 * X-Cursor-Workspace outside the configured base. Its message names no path
 * on the proxy host, so a handler can answer it as the client's mistake.
 * Any other error from resolveWorkspace, such as a chat-only workspace that
 * could not be created, is the proxy's own fault.
 */
export class WorkspaceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkspaceError";
  }
}

const NOT_A_DIRECTORY =
  "X-Cursor-Workspace must be an existing directory on the proxy host";

/**
 * Errors that mean the requested path itself cannot be used: it does not
 * exist, crosses a file, loops or is not readable by the proxy. Anything
 * else (out of file descriptors, I/O errors) is a fault of the host.
 */
const UNUSABLE_PATH_CODES = new Set([
  "EACCES",
  "ELOOP",
  "ENAMETOOLONG",
  "ENOENT",
  "ENOTDIR",
  "EPERM",
]);

/** The real path of the directory a client named in X-Cursor-Workspace. */
function requestedDirectory(candidate: string): string {
  try {
    if (!fs.statSync(candidate).isDirectory()) {
      throw new WorkspaceError(NOT_A_DIRECTORY);
    }
    return fs.realpathSync(candidate);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== undefined && UNUSABLE_PATH_CODES.has(code)) {
      throw new WorkspaceError(NOT_A_DIRECTORY);
    }
    throw error;
  }
}

const CHAT_ONLY_WORKSPACE = "workspace";
const CHAT_ONLY_HOME = "home";

export type WorkspaceResult = {
  workspaceDir: string;
  tempDir?: string;
};

/** The private `home` of a chat-only request's isolation root. */
export function chatOnlyHomeDir(workspaceDir: string, tempDir?: string): string {
  return tempDir ? path.join(tempDir, CHAT_ONLY_HOME) : workspaceDir;
}

/** Remove a chat-only request's isolation root. Whoever holds `tempDir` owns it. */
export function removeChatOnlyTempDir(tempDir: string | undefined): void {
  if (!tempDir) return;
  try {
    fs.rmSync(tempDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
}

/**
 * Env overrides for chat-only (isolated) workspace so the agent cannot load
 * rules from ~/.cursor or other user config paths.
 *
 * When `authConfigDir` is set (account pool), use it for `CURSOR_CONFIG_DIR`
 * (cli-config, model). That directory does not hold the CLI login. Spawn paths
 * call `applyAccountCliAuthEnv` so the child reads this account's `auth.json`
 * instead of the shared `~/.config/cursor/auth.json`.
 *
 * We do **not** override `HOME` here: a fake `HOME` makes login fail. Without a
 * pool, the temp `HOME` keeps rules from the real `~/.cursor` from loading.
 */
export function getChatOnlyEnvOverrides(
  homeDir: string,
  authConfigDir?: string,
): Record<string, string> {
  const cursorDir = authConfigDir ?? path.join(homeDir, ".cursor");
  const overrides: Record<string, string> = {
    CURSOR_CONFIG_DIR: cursorDir,
  };

  if (authConfigDir) {
    return overrides;
  }

  overrides.HOME = homeDir;
  overrides.USERPROFILE = homeDir;
  if (process.platform === "win32") {
    const appDataRoaming = path.join(homeDir, "AppData", "Roaming");
    const appDataLocal = path.join(homeDir, "AppData", "Local");
    overrides.APPDATA = appDataRoaming;
    overrides.LOCALAPPDATA = appDataLocal;
  } else {
    overrides.XDG_CONFIG_HOME = path.join(homeDir, ".config");
  }
  return overrides;
}

function createChatOnlyWorkspace(config: BridgeConfig): Required<WorkspaceResult> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-proxy-"));
  try {
    const workspaceDir = path.join(tempDir, CHAT_ONLY_WORKSPACE);
    const homeDir = chatOnlyHomeDir(workspaceDir, tempDir);
    fs.mkdirSync(workspaceDir);
    const cursorDir = path.join(homeDir, ".cursor");
    fs.mkdirSync(cursorDir, { recursive: true });
    fs.mkdirSync(path.join(cursorDir, "rules"), { recursive: true });
    const minimalConfig = {
      version: 1,
      editor: { vimMode: false },
      permissions: { allow: ["Shell(**)"], deny: [] },
      approvalMode: "unrestricted",
    };
    fs.writeFileSync(
      path.join(cursorDir, "cli-config.json"),
      JSON.stringify(minimalConfig, null, 0),
      "utf8",
    );
    try {
      seedChatOnlyCursorDir(cursorDir, config);
    } catch {
      /* plugin seed is best-effort */
    }
    if (process.platform === "win32") {
      fs.mkdirSync(path.join(homeDir, "AppData", "Roaming"), { recursive: true });
      fs.mkdirSync(path.join(homeDir, "AppData", "Local"), { recursive: true });
    } else {
      fs.mkdirSync(path.join(homeDir, ".config"), { recursive: true });
    }
    return { workspaceDir, tempDir };
  } catch (error) {
    removeChatOnlyTempDir(tempDir);
    throw error;
  }
}

export function resolveWorkspace(
  config: BridgeConfig,
  workspaceHeader?: string | string[] | null,
  effectiveChatOnly?: boolean,
): WorkspaceResult {
  const useChatOnly =
    effectiveChatOnly !== undefined
      ? effectiveChatOnly
      : config.chatOnlyWorkspace;
  if (useChatOnly) {
    return createChatOnlyWorkspace(config);
  }
  const headerWs =
    typeof workspaceHeader === "string" && workspaceHeader.trim()
      ? workspaceHeader.trim()
      : null;
  const base = path.resolve(config.workspace);
  if (!headerWs) {
    return { workspaceDir: base };
  }

  const realRequested = requestedDirectory(path.resolve(headerWs));
  const realBase = fs.existsSync(base) ? fs.realpathSync(base) : base;
  const rel = path.relative(realBase, realRequested);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new WorkspaceError(
      "X-Cursor-Workspace must resolve to a directory under the configured workspace base",
    );
  }
  return { workspaceDir: realRequested };
}
