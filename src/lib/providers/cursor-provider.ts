import { applyAccountCliAuthEnv } from "../account-cli-auth.js";
import { readCursorCliAuth } from "../cursor-account-snapshot.js";
import type { CursorExecutionMode } from "../execution-mode.js";
import { createRunConfigDir } from "../run-config-dir.js";
import { syncAccessTokenCacheForAuth } from "../token-cache.js";
import { getChatOnlyEnvOverrides } from "../workspace.js";
import type { AcpLaunch, AcpLaunchRequest, AgentProvider } from "./types.js";

function acpArgsWithModel(acpArgs: string[], model: string): string[] {
  const i = acpArgs.indexOf("acp");
  if (i === -1) return acpArgs;
  return [...acpArgs.slice(0, i + 1), "--model", model, ...acpArgs.slice(i + 1)];
}

function acpArgsWithMode(acpArgs: string[], mode: CursorExecutionMode): string[] {
  const i = acpArgs.indexOf("acp");
  if (i === -1) return acpArgs;
  // cursor-agent only accepts --mode plan|ask; agent mode is the default.
  if (mode === "agent") return acpArgs;
  return [...acpArgs.slice(0, i + 1), "--mode", mode, ...acpArgs.slice(i + 1)];
}

function acpArgsWithWorkspace(acpArgs: string[], workspaceDir: string): string[] {
  const i = acpArgs.indexOf("acp");
  if (i === -1) return acpArgs;
  return [...acpArgs.slice(0, i), "--workspace", workspaceDir, ...acpArgs.slice(i)];
}

function applyRunConfigEnv(
  env: Record<string, string | undefined>,
  workspaceDir: string,
  effectiveChatOnly: boolean,
  accountDir?: string,
  runConfigDir?: string,
): void {
  const cursorConfig = runConfigDir ?? accountDir;
  if (effectiveChatOnly) {
    Object.assign(env, getChatOnlyEnvOverrides(workspaceDir, cursorConfig));
  } else if (cursorConfig) {
    env.CURSOR_CONFIG_DIR = cursorConfig;
  }
  if (accountDir) applyAccountCliAuthEnv(env, accountDir);
  if (runConfigDir) env.CURSOR_CONFIG_DIR = runConfigDir;
}

export const cursorProvider: AgentProvider = {
  id: "cursor",
  label: "Cursor CLI",
  modes: ["agent", "ask", "plan"],
  supportsCliPath: true,

  openRunConfig: createRunConfigDir,

  acpLaunch(req: AcpLaunchRequest): AcpLaunch {
    const { config } = req;
    let args = acpArgsWithWorkspace(config.acpArgs, req.workspaceDir);
    args = req.model ? acpArgsWithModel(args, req.model) : args;
    args = acpArgsWithMode(args, req.mode);
    const env = { ...config.acpEnv };
    applyRunConfigEnv(
      env,
      req.workspaceDir,
      req.effectiveChatOnly,
      req.accountDir,
      req.runConfigDir,
    );
    return {
      command: config.acpCommand,
      args,
      env,
      skipAuthenticate: config.acpSkipAuthenticate,
      authMethodId: "cursor_login",
    };
  },

  afterRun(accountDir: string): void {
    const auth = readCursorCliAuth(accountDir);
    syncAccessTokenCacheForAuth(accountDir, auth.authId);
  },
};
