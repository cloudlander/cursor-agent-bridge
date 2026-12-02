import * as path from "node:path";

import {
  CLAUDE_HOME_DIR,
  readClaudeSecrets,
} from "../claude-account-store.js";
import type { CursorExecutionMode } from "../execution-mode.js";
import { materializeClaudeContext } from "../claude-run-context.js";
import { createClaudeRunConfigDir } from "../run-config-dir.js";
import { claudeAcpCommand } from "../runtimes/claude-runtime.js";
import {
  UnsupportedModeError,
  type AcpLaunch,
  type AcpLaunchRequest,
  type AgentProvider,
} from "./types.js";

/**
 * Bridge mode -> Claude Code permission mode. `default` asks for every
 * change; `config.force` (CURSOR_BRIDGE_FORCE) then approves the request, the
 * same contract as Cursor's agent mode. Claude has no read-only `ask`.
 */
const CLAUDE_SESSION_MODES: Partial<Record<CursorExecutionMode, string>> = {
  agent: "default",
  plan: "plan",
};

export function claudeSessionModeId(mode: CursorExecutionMode): string {
  const id = CLAUDE_SESSION_MODES[mode];
  if (!id) throw new UnsupportedModeError(claudeProvider.label, mode);
  return id;
}

export const claudeProvider: AgentProvider = {
  id: "claude",
  label: "Claude Code",
  modes: ["agent", "plan"],
  supportsCliPath: false,

  openRunConfig(accountDir: string) {
    return createClaudeRunConfigDir(path.join(accountDir, CLAUDE_HOME_DIR));
  },

  acpLaunch(req: AcpLaunchRequest): AcpLaunch {
    if (!req.accountDir) {
      throw new Error("Claude Code runs need a Claude Code account");
    }
    const sessionModeId = claudeSessionModeId(req.mode);
    const { command, args } = claudeAcpCommand();
    // Parent env is not inherited beyond acp-spawn's allowlist, so proxies
    // and credentials come only from the account's secrets.env.
    const env: Record<string, string | undefined> = {
      DISABLE_AUTOUPDATER: "1",
      ...readClaudeSecrets(req.accountDir),
      CLAUDE_CONFIG_DIR:
        req.runConfigDir ?? path.join(req.accountDir, CLAUDE_HOME_DIR),
    };
    const context =
      req.loadContext && req.runConfigDir
        ? materializeClaudeContext({
            config: req.config,
            workspaceDir: req.workspaceDir,
            runConfigDir: req.runConfigDir,
            effectiveChatOnly: req.effectiveChatOnly,
          })
        : undefined;
    return {
      command,
      args,
      env,
      skipAuthenticate: true,
      authMethodId: "",
      sessionModeId,
      ...(context ? { mcpServers: context.mcpServers } : {}),
    };
  },
};
