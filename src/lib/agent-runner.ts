import { runAcpStream, runAcpSync, type AcpPromptBlock, type AcpPromptInput } from "./acp-client.js";
import type { ContextWindowUsage } from "./acp-context-usage.js";
import { AcpToolSession } from "./acp-tool-session.js";
import type { BridgeConfig } from "./config.js";
import type { CursorExecutionMode } from "./execution-mode.js";
import { run, runStreaming } from "./process.js";
import type { ClientToolDefinition } from "./tool-types.js";
import {
  chatOnlyHomeDir,
  getChatOnlyEnvOverrides,
  removeChatOnlyTempDir,
} from "./workspace.js";
import { providerForConfigDir } from "./providers/registry.js";
import type { AcpLaunch, AgentProvider } from "./providers/types.js";
import {
  createRunConfigDir,
  cursorConfigDir,
  type RunConfigDir,
} from "./run-config-dir.js";
import { enableMaxMode } from "./max-mode-preflight.js";
import { buildAcpSpawnEnv } from "./acp-spawn.js";
import { agentChildEnv, resolveAgentCommand } from "./env.js";
import { syncDisabledMcpForWorkspace } from "./tools-manager.js";

export type AgentRunResult = {
  code: number;
  stdout: string;
  stderr: string;
  /** Client-safe failure reason; set by the ACP path (see AcpStreamResult). */
  error?: string;
};

function extractModelFromCmdArgs(cmdArgs: string[]): string | undefined {
  const i = cmdArgs.indexOf("--model");
  return i >= 0 && i + 1 < cmdArgs.length ? cmdArgs[i + 1] : undefined;
}

function extractModeFromCmdArgs(cmdArgs: string[]): CursorExecutionMode | undefined {
  const i = cmdArgs.indexOf("--mode");
  const m =
    i >= 0 && i + 1 < cmdArgs.length ? cmdArgs[i + 1] : undefined;
  if (m === "agent" || m === "ask" || m === "plan") return m;
  return undefined;
}

/**
 * The private dirs one agent run owns until `release`: the chat-only temp
 * home when there is no account pool, else a private copy of the dir the
 * child would have used (the account's, or the user's).
 */
type RunDirs = {
  /** Variables the run sets on its agent child. */
  env: Record<string, string> & { CURSOR_CONFIG_DIR: string };
  /** Remove the run's private dirs; call once its agent is gone. */
  release: () => void;
};

function runDirs(
  provider: AgentProvider,
  configDir: string | undefined,
  effectiveChatOnly: boolean,
  workspaceDir: string,
  tempDir: string | undefined,
  childEnv: (env: Record<string, string>) => NodeJS.ProcessEnv,
): RunDirs {
  const env: Record<string, string> = effectiveChatOnly
    ? getChatOnlyEnvOverrides(
        chatOnlyHomeDir(workspaceDir, tempDir),
        configDir,
      )
    : configDir
      ? { CURSOR_CONFIG_DIR: configDir }
      : {};
  let runConfig: RunConfigDir;
  try {
    if (configDir) {
      runConfig = provider.openRunConfig(configDir);
    } else {
      const source = cursorConfigDir(childEnv(env));
      runConfig = effectiveChatOnly
        ? { dir: source, dispose: () => {} }
        : createRunConfigDir(source);
    }
  } catch (error) {
    removeChatOnlyTempDir(tempDir);
    throw error;
  }
  return {
    env: { ...env, CURSOR_CONFIG_DIR: runConfig.dir },
    release: () => {
      runConfig.dispose();
      removeChatOnlyTempDir(tempDir);
    },
  };
}

function acpInvocation(
  provider: AgentProvider,
  config: BridgeConfig,
  workspaceDir: string,
  effectiveChatOnly: boolean,
  cmdArgs: string[],
  configDir?: string,
  runConfigDir?: string,
): AcpLaunch & { model?: string } {
  const model = extractModelFromCmdArgs(cmdArgs);
  // buildAgentFixedArgs omits --mode for agent mode. The Cursor path has
  // always read a missing flag as ask; Claude reads it as agent.
  const mode =
    extractModeFromCmdArgs(cmdArgs) ??
    (provider.id === "cursor" ? "ask" : "agent");
  const launch = provider.acpLaunch({
    config,
    workspaceDir,
    effectiveChatOnly,
    mode,
    model,
    accountDir: configDir,
    runConfigDir,
    loadContext: true,
  });
  return { ...launch, model };
}

function releaseAgentRun(
  provider: AgentProvider,
  configDir: string | undefined,
  dirs: RunDirs,
): void {
  if (configDir) provider.afterRun?.(configDir);
  dirs.release();
}

export type AgentPromptInput = string | AcpPromptInput;

function shouldUseAcp(
  config: BridgeConfig,
  provider: AgentProvider,
  prompt: AgentPromptInput | undefined,
): prompt is AgentPromptInput {
  if (prompt === undefined) return false;
  return config.useAcp || Array.isArray(prompt) || !provider.supportsCliPath;
}

function assertCliPath(provider: AgentProvider): void {
  if (!provider.supportsCliPath) {
    throw new Error(`${provider.label} runs need an ACP prompt`);
  }
}

/** The dirs one run owns; released however the run ends. */
function withRun<T>(
  provider: AgentProvider,
  configDir: string | undefined,
  effectiveChatOnly: boolean,
  workspaceDir: string,
  tempDir: string | undefined,
  childEnv: (env: Record<string, string>) => NodeJS.ProcessEnv,
  start: (dirs: RunDirs) => Promise<T>,
): Promise<T> {
  const dirs = runDirs(provider, configDir, effectiveChatOnly, workspaceDir, tempDir, childEnv);
  let running: Promise<T>;
  try {
    running = start(dirs);
  } catch (error) {
    releaseAgentRun(provider, configDir, dirs);
    throw error;
  }
  return running.then(
    (out) => {
      releaseAgentRun(provider, configDir, dirs);
      return out;
    },
    (error) => {
      releaseAgentRun(provider, configDir, dirs);
      throw error;
    },
  );
}

export function runAgentSync(
  config: BridgeConfig,
  workspaceDir: string,
  effectiveChatOnly: boolean,
  cmdArgs: string[],
  tempDir?: string,
  stdinPrompt?: AgentPromptInput,
  configDir?: string,
  signal?: AbortSignal,
  modelDisplayName?: string,
  mediaBlocks?: AcpPromptBlock[],
): Promise<AgentRunResult> {
  syncDisabledMcpForWorkspace(config, workspaceDir);
  const provider = providerForConfigDir(configDir);
  const prompt =
    mediaBlocks?.length && stdinPrompt
      ? typeof stdinPrompt === "string"
        ? [{ type: "text" as const, text: stdinPrompt }, ...mediaBlocks]
        : [...stdinPrompt, ...mediaBlocks]
      : stdinPrompt;
  return withRun(provider, configDir, effectiveChatOnly, workspaceDir, tempDir, (env) => buildAcpSpawnEnv({ ...config.acpEnv, ...env }), (dirs) => {
    if (shouldUseAcp(config, provider, prompt)) {
      const invocation = acpInvocation(
        provider,
        config,
        workspaceDir,
        effectiveChatOnly,
        cmdArgs,
        configDir,
        dirs.env.CURSOR_CONFIG_DIR,
      );
      return runAcpSync(invocation.command, invocation.args, prompt, {
        cwd: workspaceDir,
        timeoutMs: config.timeoutMs,
        env: invocation.env,
        model: invocation.model,
        modelAliases: modelDisplayName ? [modelDisplayName] : undefined,
        strictModel: config.strictModel,
        requestTimeoutMs: config.timeoutMs,
        spawnOptions: config.acpSpawnOptions,
        skipAuthenticate: invocation.skipAuthenticate,
        authMethodId: invocation.authMethodId,
        sessionModeId: invocation.sessionModeId,
        mcpServers: invocation.mcpServers,
        rawDebug: config.acpRawDebug,
        autoApprovePermissions: config.force,
        signal,
      });
    }
    assertCliPath(provider);
    if (config.maxMode && provider.id === "cursor") enableMaxMode(dirs.env.CURSOR_CONFIG_DIR);
    return run(config.agentBin, cmdArgs, {
      cwd: workspaceDir,
      timeoutMs: config.timeoutMs,
      stdinContent: typeof prompt === "string" ? prompt : undefined,
      envOverrides: dirs.env,
      configDir,
      signal,
    });
  });
}

export type StreamLineHandler = (line: string) => void;

export function runAgentStream(
  config: BridgeConfig,
  workspaceDir: string,
  effectiveChatOnly: boolean,
  cmdArgs: string[],
  onLine: StreamLineHandler,
  tempDir?: string,
  stdinPrompt?: AgentPromptInput,
  configDir?: string,
  signal?: AbortSignal,
  modelDisplayName?: string,
  mediaBlocks?: AcpPromptBlock[],
  onThoughtChunk?: StreamLineHandler,
  onContextWindowUsage?: (usage: ContextWindowUsage) => void,
): Promise<{ code: number; stderr: string }> {
  syncDisabledMcpForWorkspace(config, workspaceDir);
  const provider = providerForConfigDir(configDir);
  const prompt =
    mediaBlocks?.length && stdinPrompt
      ? typeof stdinPrompt === "string"
        ? [{ type: "text" as const, text: stdinPrompt }, ...mediaBlocks]
        : [...stdinPrompt, ...mediaBlocks]
      : stdinPrompt;
  return withRun(provider, configDir, effectiveChatOnly, workspaceDir, tempDir, (env) => buildAcpSpawnEnv({ ...config.acpEnv, ...env }), (dirs) => {
    if (shouldUseAcp(config, provider, prompt)) {
      const invocation = acpInvocation(
        provider,
        config,
        workspaceDir,
        effectiveChatOnly,
        cmdArgs,
        configDir,
        dirs.env.CURSOR_CONFIG_DIR,
      );
      return runAcpStream(
        invocation.command,
        invocation.args,
        prompt,
        {
          cwd: workspaceDir,
          timeoutMs: config.timeoutMs,
          env: invocation.env,
          model: invocation.model,
          modelAliases: modelDisplayName ? [modelDisplayName] : undefined,
          strictModel: config.strictModel,
          requestTimeoutMs: config.timeoutMs,
          spawnOptions: config.acpSpawnOptions,
          skipAuthenticate: invocation.skipAuthenticate,
          authMethodId: invocation.authMethodId,
          sessionModeId: invocation.sessionModeId,
          mcpServers: invocation.mcpServers,
          rawDebug: config.acpRawDebug,
          autoApprovePermissions: config.force,
          signal,
        },
        onLine,
        onThoughtChunk,
        onContextWindowUsage,
      );
    }
    assertCliPath(provider);
    if (config.maxMode && provider.id === "cursor") enableMaxMode(dirs.env.CURSOR_CONFIG_DIR);
    return runStreaming(config.agentBin, cmdArgs, {
      cwd: workspaceDir,
      timeoutMs: config.timeoutMs,
      onLine,
      stdinContent: typeof prompt === "string" ? prompt : undefined,
      envOverrides: dirs.env,
      configDir,
      signal,
    });
  });
}

export async function startAgentToolSession(opts: {
  config: BridgeConfig;
  workspaceDir: string;
  effectiveChatOnly: boolean;
  cmdArgs: string[];
  prompt: string;
  mediaBlocks?: import("./media-input.js").AcpPromptBlock[];
  tools: readonly ClientToolDefinition[];
  tempDir?: string;
  configDir?: string;
  signal?: AbortSignal;
  modelDisplayName?: string;
  requireToolCall?: boolean;
  maxParallelToolCalls?: number;
}): Promise<AcpToolSession> {
  if (!opts.config.useAcp) {
    removeChatOnlyTempDir(opts.tempDir);
    throw new Error("Structured tool passthrough requires ACP mode");
  }
  syncDisabledMcpForWorkspace(opts.config, opts.workspaceDir);
  const provider = providerForConfigDir(opts.configDir);
  const dirs = runDirs(
    provider,
    opts.configDir,
    opts.effectiveChatOnly,
    opts.workspaceDir,
    opts.tempDir,
    (env) => buildAcpSpawnEnv({ ...opts.config.acpEnv, ...env }),
  );
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (opts.configDir) provider.afterRun?.(opts.configDir);
    dirs.release();
  };
  let invocation;
  try {
    invocation = acpInvocation(
      provider,
      opts.config,
      opts.workspaceDir,
      opts.effectiveChatOnly,
      opts.cmdArgs,
      opts.configDir,
      dirs.env.CURSOR_CONFIG_DIR,
    );
  } catch (err) {
    cleanup();
    throw err;
  }
  const session = new AcpToolSession({
    command: invocation.command,
    args: invocation.args,
    cwd: opts.workspaceDir,
    env: invocation.env,
    timeoutMs: opts.config.timeoutMs,
    spawnOptions: opts.config.acpSpawnOptions,
    skipAuthenticate: invocation.skipAuthenticate,
    authMethodId: invocation.authMethodId,
    sessionModeId: invocation.sessionModeId,
    mcpServers: invocation.mcpServers,
    rawDebug: opts.config.acpRawDebug,
    signal: opts.signal,
    modelCandidates: [
      invocation.model,
      opts.modelDisplayName,
    ].filter((value): value is string => Boolean(value)),
    strictModel: opts.config.strictModel,
    tools: opts.tools,
    requireToolCall: opts.requireToolCall,
    maxParallelToolCalls: opts.maxParallelToolCalls,
    autoApprovePermissions: opts.config.force,
    onClose: cleanup,
  });
  try {
    await session.start(opts.prompt, opts.mediaBlocks);
    return session;
  } catch (error) {
    cleanup();
    throw error;
  }
}
