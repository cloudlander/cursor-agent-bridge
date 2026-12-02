import * as fs from "node:fs";

import { runAcpStream, runAcpSync, type AcpPromptInput } from "./acp-client.js";
import type { ContextWindowUsage } from "./acp-context-usage.js";
import { AcpToolSession } from "./acp-tool-session.js";
import type { BridgeConfig } from "./config.js";
import type { CursorExecutionMode } from "./execution-mode.js";
import { run, runStreaming } from "./process.js";
import type { ClientToolDefinition } from "./tool-types.js";
import { getChatOnlyEnvOverrides } from "./workspace.js";
import { providerForConfigDir } from "./providers/registry.js";
import type { AcpLaunch, AgentProvider } from "./providers/types.js";
import type { RunConfigDir } from "./run-config-dir.js";
import { syncDisabledMcpForWorkspace } from "./tools-manager.js";

export type AgentRunResult = {
  code: number;
  stdout: string;
  stderr: string;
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

/** Private CLI config for one run. Session files stay out of the account folder. */
function openRunConfig(
  provider: AgentProvider,
  accountDir?: string,
): RunConfigDir | undefined {
  if (!accountDir) return undefined;
  return provider.openRunConfig(accountDir);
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
  tempDir: string | undefined,
  runConfig?: RunConfigDir,
): void {
  if (configDir) provider.afterRun?.(configDir);
  runConfig?.dispose();
  if (!tempDir) return;
  try {
    fs.rmSync(tempDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

function cliEnvOverrides(
  workspaceDir: string,
  effectiveChatOnly: boolean,
  configDir: string | undefined,
  runConfig: RunConfigDir | undefined,
): Record<string, string> | undefined {
  const chat = effectiveChatOnly
    ? getChatOnlyEnvOverrides(workspaceDir, runConfig?.dir ?? configDir)
    : undefined;
  if (!runConfig) return chat;
  return { ...chat, CURSOR_CONFIG_DIR: runConfig.dir };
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
): Promise<AgentRunResult> {
  syncDisabledMcpForWorkspace(config, workspaceDir);
  const provider = providerForConfigDir(configDir);
  const runConfig = openRunConfig(provider, configDir);
  const settle = (out: AgentRunResult) => {
    releaseAgentRun(provider, configDir, tempDir, runConfig);
    return out;
  };
  const fail = (err: unknown) => {
    releaseAgentRun(provider, configDir, tempDir, runConfig);
    throw err;
  };
  try {
    if (shouldUseAcp(config, provider, stdinPrompt)) {
      const invocation = acpInvocation(
        provider,
        config,
        workspaceDir,
        effectiveChatOnly,
        cmdArgs,
        configDir,
        runConfig?.dir,
      );
      return runAcpSync(invocation.command, invocation.args, stdinPrompt, {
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
      }).then(settle, fail);
    }
    assertCliPath(provider);
    return run(config.agentBin, cmdArgs, {
      cwd: workspaceDir,
      timeoutMs: config.timeoutMs,
      maxMode: config.maxMode,
      stdinContent: stdinPrompt,
      envOverrides: cliEnvOverrides(
        workspaceDir,
        effectiveChatOnly,
        configDir,
        runConfig,
      ),
      configDir,
      signal,
    }).then(settle, fail);
  } catch (err) {
    releaseAgentRun(provider, configDir, tempDir, runConfig);
    throw err;
  }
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
  onThoughtChunk?: StreamLineHandler,
  onContextWindowUsage?: (usage: ContextWindowUsage) => void,
): Promise<{ code: number; stderr: string }> {
  syncDisabledMcpForWorkspace(config, workspaceDir);
  const provider = providerForConfigDir(configDir);
  const runConfig = openRunConfig(provider, configDir);
  const settle = (result: { code: number; stderr: string }) => {
    releaseAgentRun(provider, configDir, tempDir, runConfig);
    return result;
  };
  const fail = (err: unknown) => {
    releaseAgentRun(provider, configDir, tempDir, runConfig);
    throw err;
  };
  try {
    if (shouldUseAcp(config, provider, stdinPrompt)) {
      const invocation = acpInvocation(
        provider,
        config,
        workspaceDir,
        effectiveChatOnly,
        cmdArgs,
        configDir,
        runConfig?.dir,
      );
      return runAcpStream(
        invocation.command,
        invocation.args,
        stdinPrompt,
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
      ).then(settle, fail);
    }
    assertCliPath(provider);
    return runStreaming(config.agentBin, cmdArgs, {
      cwd: workspaceDir,
      timeoutMs: config.timeoutMs,
      maxMode: config.maxMode,
      onLine,
      stdinContent: stdinPrompt,
      envOverrides: cliEnvOverrides(
        workspaceDir,
        effectiveChatOnly,
        configDir,
        runConfig,
      ),
      configDir,
      signal,
    }).then(settle, fail);
  } catch (err) {
    releaseAgentRun(provider, configDir, tempDir, runConfig);
    throw err;
  }
}

export async function startAgentToolSession(opts: {
  config: BridgeConfig;
  workspaceDir: string;
  effectiveChatOnly: boolean;
  cmdArgs: string[];
  prompt: string;
  tools: readonly ClientToolDefinition[];
  tempDir?: string;
  configDir?: string;
  signal?: AbortSignal;
  modelDisplayName?: string;
  requireToolCall?: boolean;
  maxParallelToolCalls?: number;
}): Promise<AcpToolSession> {
  if (!opts.config.useAcp) {
    throw new Error("Structured tool passthrough requires ACP mode");
  }
  syncDisabledMcpForWorkspace(opts.config, opts.workspaceDir);
  const provider = providerForConfigDir(opts.configDir);
  const runConfig = openRunConfig(provider, opts.configDir);
  let invocation;
  try {
    invocation = acpInvocation(
      provider,
      opts.config,
      opts.workspaceDir,
      opts.effectiveChatOnly,
      opts.cmdArgs,
      opts.configDir,
      runConfig?.dir,
    );
  } catch (err) {
    runConfig?.dispose();
    throw err;
  }
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    releaseAgentRun(provider, opts.configDir, opts.tempDir, runConfig);
  };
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
    await session.start(opts.prompt);
    return session;
  } catch (error) {
    cleanup();
    throw error;
  }
}
