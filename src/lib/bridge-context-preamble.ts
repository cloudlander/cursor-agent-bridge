import type { IncomingHttpHeaders } from "node:http";

import type { CursorExecutionMode } from "./execution-mode.js";

/** Joins bridge preamble and user/tool prompt in chat + Anthropic handlers. */
export const BRIDGE_AGENT_PROMPT_SEPARATOR = "\n\n---\n\n";

/** Tells the model to tag local file paths; the Chat page turns tagged paths into download links. */
export const BRIDGE_FILE_TAG_INSTRUCTION =
  "When your answer names a file on this machine that you created, changed or want the user to open, write its absolute path as <bridge-file>/absolute/path</bridge-file> (one path per tag, nothing else inside, not in backticks or a markdown link) so the chat can offer it as a download.";

export type BridgeContextPreambleInput = {
  headers: IncomingHttpHeaders;
  /** Resolved `CURSOR_BRIDGE_WORKSPACE` (absolute). */
  bridgeWorkspaceBase: string;
  /** Directory the Cursor agent process uses as workspace cwd. */
  agentWorkspaceDir: string;
  /** True when the agent runs in an isolated temp dir (chat-only sandbox). */
  isolatedChatOnly: boolean;
  cursorMode: CursorExecutionMode;
  /** Optional extra from `CURSOR_BRIDGE_CONTEXT_EXTRA` (already length-capped in config). */
  contextExtra?: string;
  /**
   * Working directory of the HTTP client that opened the connection (e.g. the
   * directory the user launched `claude` from). Forwarded so the agent gains
   * awareness of "where the caller is sitting" even when its own cwd is a
   * sandbox temp dir. Either resolved by `detectClientCwd` from the socket, or
   * passed explicitly via `X-Cursor-Invoke-Cwd`.
   */
  clientLaunchDir?: string;
  /** Optional process name/command of the client (lsof COMMAND column). */
  clientProcessName?: string;
  /** Display name of the web-chat workspace whose directory is the agent cwd. */
  workspaceName?: string;
};

export function readHttpHeader(
  headers: IncomingHttpHeaders,
  name: string,
): string | undefined {
  const raw = headers[name.toLowerCase()];
  if (raw == null) return undefined;
  const s = Array.isArray(raw) ? raw[0] : raw;
  const t = typeof s === "string" ? s.trim() : "";
  return t || undefined;
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return `${s.slice(0, max - 1)}…`;
}

/**
 * The first preamble line's directories. In chat-only mode it names only the
 * sandbox: the agent's tools can read absolute paths, so naming the host
 * workspace would point it at the real project the sandbox keeps it out of.
 */
function describeDirectories(input: BridgeContextPreambleInput): string {
  const mode = `mode=${input.cursorMode}`;
  if (input.isolatedChatOnly) {
    return `cwd=${input.agentWorkspaceDir}; ${mode}. Chat-only: the cwd is a temp sandbox and nothing outside it is in scope.`;
  }
  const samePath = input.bridgeWorkspaceBase === input.agentWorkspaceDir;
  const loc = samePath
    ? `cwd=${input.agentWorkspaceDir}`
    : `workspace=${input.bridgeWorkspaceBase}; agent cwd=${input.agentWorkspaceDir}`;
  return `${loc}; ${mode}.`;
}

/**
 * Short factual prefix: request went through this HTTP bridge, CLI mode, and
 * which directories apply. Optional lines only when headers / env add signal.
 */
export function buildBridgeContextPreamble(
  input: BridgeContextPreambleInput,
): string {
  const lines: string[] = [
    `Via cursor-api-proxy → Cursor CLI. ${describeDirectories(input)}`,
  ];

  const workspaceName = input.workspaceName?.trim();
  if (workspaceName) {
    lines.push(
      `chat workspace "${truncate(workspaceName, 64)}" (${truncate(input.agentWorkspaceDir, 200)})`,
    );
  }

  // In chat-only mode the header does not pick the workspace, and its path
  // is a host path like the workspace base.
  const pathHint = input.isolatedChatOnly
    ? undefined
    : readHttpHeader(input.headers, "x-cursor-workspace");
  if (pathHint) {
    lines.push(`X-Cursor-Workspace=${truncate(pathHint, 120)}`);
  }

  const invokeFrom = readHttpHeader(input.headers, "x-cursor-invoke-from");
  const clientLabel = readHttpHeader(input.headers, "x-cursor-proxy-client");
  const client = invokeFrom ?? clientLabel;
  if (client) {
    lines.push(`client=${truncate(client, 64)}`);
  }

  const launchDir = input.clientLaunchDir?.trim();
  if (launchDir && launchDir !== input.agentWorkspaceDir) {
    const proc = input.clientProcessName?.trim();
    const tail = proc ? ` (${truncate(proc, 32)})` : "";
    lines.push(
      `client launched from ${truncate(launchDir, 200)}${tail} — treat this as the user's active working directory; resolve relative paths against it unless told otherwise.`,
    );
  }

  if (input.contextExtra?.trim()) {
    lines.push(truncate(input.contextExtra.trim(), 400));
  }

  lines.push(BRIDGE_FILE_TAG_INSTRUCTION);

  return lines.join("\n");
}
