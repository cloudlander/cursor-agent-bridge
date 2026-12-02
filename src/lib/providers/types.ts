import type { AcpMcpServer } from "../acp-connection.js";
import type { BridgeConfig } from "../config.js";
import type { CursorExecutionMode } from "../execution-mode.js";
import type { RunConfigDir } from "../run-config-dir.js";

export type AgentProviderId = "cursor" | "claude";

/** How to start and drive one ACP child for a run. */
export type AcpLaunch = {
  command: string;
  args: string[];
  env: Record<string, string | undefined>;
  /** Skip ACP `authenticate` (credentials already in the env or CLI login). */
  skipAuthenticate: boolean;
  authMethodId: string;
  /** Mode to select with `session/set_mode` after `session/new`; unset keeps the agent's. */
  sessionModeId?: string;
  /** MCP servers to hand `session/new`; unset when the agent loads its own config. */
  mcpServers?: AcpMcpServer[];
};

export type AcpLaunchRequest = {
  config: BridgeConfig;
  workspaceDir: string;
  effectiveChatOnly: boolean;
  mode: CursorExecutionMode;
  /** Public model id; Cursor also passes it as `--model`. */
  model?: string;
  accountDir?: string;
  runConfigDir?: string;
  /** A real run (not a model-catalog probe): also load workspace instructions, Skills and MCP. */
  loadContext?: boolean;
};

export interface AgentProvider {
  readonly id: AgentProviderId;
  readonly label: string;
  /** Bridge modes this provider can run, in display order. */
  readonly modes: readonly CursorExecutionMode[];
  /** Whether the non-ACP CLI path (`agent --print`) exists for this provider. */
  readonly supportsCliPath: boolean;
  openRunConfig(accountDir: string): RunConfigDir;
  acpLaunch(req: AcpLaunchRequest): AcpLaunch;
  afterRun?(accountDir: string): void;
}

export class UnsupportedModeError extends Error {
  readonly code = "unsupported_mode";

  constructor(
    readonly provider: string,
    readonly mode: CursorExecutionMode,
  ) {
    super(`${provider} does not support ${mode} mode`);
    this.name = "UnsupportedModeError";
  }
}
