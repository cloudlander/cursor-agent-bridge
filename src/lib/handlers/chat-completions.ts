import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";

import type { BridgeConfig } from "../config.js";
import type { CursorExecutionMode } from "../execution-mode.js";
import type { ModelCacheRef } from "./models.js";
import { getCachedCursorModels } from "./models.js";
import { buildAgentFixedArgs } from "../agent-cmd-args.js";
import {
  runAgentStream,
  runAgentSync,
  startAgentToolSession,
} from "../agent-runner.js";
import type { ToolTurnEvent, ToolTurnResult } from "../acp-tool-session.js";
import { createStreamParser } from "../cli-stream-parser.js";
import { createGuardedAssistantTextEmitter } from "../assistant-stream-dedupe.js";
import { json, startSseKeepalive, writeSseHeaders } from "../http.js";
import {
  resolveModelForExecution,
  UnsupportedReasoningEffortError,
} from "../model-map.js";
import {
  buildPromptFromMessages,
  normalizeModelId,
  toolsToSystemText,
  type OpenAiChatCompletionRequest,
} from "../openai.js";
import {
  logAgentError,
  logAccountAssigned,
  logAccountStats,
  logModelResolution,
  logToolSession,
  logTrafficRequest,
  logTrafficResponse,
  type TrafficMessage,
} from "../request-log.js";
import { recordProxyUsage } from "../token-usage.js";
import { rememberResolvedModel, resolveModel } from "../resolve-model.js";
import { resolveRequestMode } from "../resolve-mode.js";
import { resolveClaudeModel } from "../claude-model.js";
import {
  getProvider,
  providerForConfigDir,
  providerIdForConfigDir,
} from "../providers/registry.js";
import {
  claudeModelRejection,
  pickV1Account,
  routeV1Model,
  writeAccountBusy,
} from "../v1-model-route.js";
import { UnsupportedModeError } from "../providers/types.js";
import { isWorkspaceWriteLocked } from "../review-workspace-lock.js";
import { resolveAgentWorkspace } from "../workspaces.js";
import { classifyWorkspaceFile, resolveWorkspaceFilePath } from "../workspace-file.js";
import { createWorkspacePathRewriter } from "../workspace-path-rewrite.js";
import { buildBridgeContextPreamble, BRIDGE_AGENT_PROMPT_SEPARATOR } from "../bridge-context-preamble.js";
import { sanitizeMessages } from "../sanitize.js";
import { normalizeAssistantReplyText } from "../assistant-text-dedupe.js";
import {
  allowedAccountConfigDirs,
  resolveAllowedAccountConfigDir,
} from "../account-config-dir.js";
import {
  acquireAccountSlot,
  reportRequestStart,
  reportRequestEnd,
  reportRateLimit,
  reportRequestSuccess,
  reportRequestError,
  getAccountStats,
} from "../account-pool.js";
import { abortOnClientDisconnect } from "../client-disconnect.js";
import {
  fitPromptToWinCmdline,
  warnPromptTruncated,
} from "../win-cmdline-limit.js";
import { sendsPromptOnStdin } from "../prompt-delivery.js";
import {
  chatToolOutputs,
  droppedToolsNote,
  parseOpenAiFunctionTools,
  resolveToolChoice,
  type PendingClientToolCall,
} from "../tool-types.js";
import {
  recordApiSession,
  syncWebThreadFromChatRequest,
  getWebThreadContextUsage,
  webThreadAccountWithHistory,
  type WebThreadSyncMessage,
} from "../chat-store.js";
import {
  ToolSessionError,
  toolSessionOwnerKey,
  type ToolSessionRecord,
  type ToolSessionRegistry,
} from "../tool-session-registry.js";
import {
  appendWebGenerationContextUsage,
  getWebGenerationContextUsage,
  appendWebGenerationDelta,
  setWebGenerationQueuePosition,
  detachWebChatClient,
  finishWebGeneration,
  getGeneration,
  startWebGeneration,
  writeGenerationSse,
  type GenerationTurnTiming,
} from "../web-chat-generation.js";
import {
  buildMultimodalAcpPrompt,
  messagesHaveMultimodalContent,
} from "../chat-attachments.js";
import type { AcpPromptBlock } from "../acp-client.js";
import { estimateContextWindowUsageFromMessages } from "../acp-context-usage.js";
import { prepareRequestMedia } from "../media-input.js";
import {
  hitPlanLimit,
  PLAN_LIMIT_CODE,
  PLAN_LIMIT_PENALTY_MS,
  PlanLimitError,
  PlanLimitHoldback,
} from "../plan-limit.js";
import {
  AGENT_START_FAILURE,
  agentExitFailure,
  PLAN_LIMIT_FAILURE,
  openAiErrorBody,
  toolTurnFailure,
  type AgentFailure,
} from "./agent-failure.js";
import { AcpChildExitError } from "../acp-connection.js";
import { ToolCallConstraintError } from "../acp-tool-session.js";
import { logTurnFailure } from "../request-log.js";
import { logTurnError } from "./agent-turn.js";
import { removeChatOnlyTempDir, WorkspaceError } from "../workspace.js";

/**
 * Stateless clients resend the full history each turn, so the same caller,
 * path, system prompt and opening user message identify one conversation.
 */
export function apiConversationSessionId(
  ownerKey: string,
  pathname: string,
  trafficMessages: TrafficMessage[],
): string {
  const firstOf = (role: string) =>
    trafficMessages.find((m) => m.role === role)?.content ?? "";
  const digest = createHash("sha256")
    .update(JSON.stringify([ownerKey, pathname, firstOf("system"), firstOf("user")]))
    .digest("hex")
    .slice(0, 24);
  return `api_${digest}`;
}

function maybeRecordProxyChatSession(
  config: BridgeConfig,
  pathname: string,
  ownerKey: string,
  trafficMessages: TrafficMessage[],
  assistantText: string,
  model?: string,
  mode?: CursorExecutionMode,
  cwd?: string,
  configDir?: string,
): void {
  if (pathname === "/api/agent/chat" || !assistantText.trim()) return;
  void recordApiSession(config, {
    api: "chat",
    apiPath: pathname,
    model,
    mode,
    messages: trafficMessages,
    assistantText,
    sessionId: apiConversationSessionId(ownerKey, pathname, trafficMessages),
    cwd,
    provider: providerIdForConfigDir(configDir),
  }).catch(() => undefined);
}

function isRateLimited(stderr: string): boolean {
  return /\b429\b|rate.?limit|too many requests/i.test(stderr);
}

/** Server-measured think time and turn time for the web chat client. */
function writeBridgeTurnTiming(
  res: http.ServerResponse,
  timing: GenerationTurnTiming | null,
): void {
  if (!timing || res.writableEnded || res.destroyed) return;
  res.write(
    `data: ${JSON.stringify({ object: "bridge.turn_timing", ...timing })}\n\n`,
  );
}

/** OpenAI streaming: first chunk should carry `delta.role` so clients init one assistant message. */
function createChatCompletionChunkWriter(
  res: http.ServerResponse,
  meta: { id: string; created: number; model: string | undefined },
) {
  let roleSent = false;
  let wireDeltaChars = 0;
  const ensureRole = () => {
    if (roleSent) return;
    roleSent = true;
    res.write(
      `data: ${JSON.stringify({
        id: meta.id,
        object: "chat.completion.chunk",
        created: meta.created,
        model: meta.model,
        choices: [
          { index: 0, delta: { role: "assistant" }, finish_reason: null },
        ],
      })}\n\n`,
    );
  };
  const write = (contentDelta: string) => {
    if (!contentDelta) return;
    wireDeltaChars += contentDelta.length;
    ensureRole();
    res.write(
      `data: ${JSON.stringify({
        id: meta.id,
        object: "chat.completion.chunk",
        created: meta.created,
        model: meta.model,
        choices: [
          { index: 0, delta: { content: contentDelta }, finish_reason: null },
        ],
      })}\n\n`,
    );
  };
  const writeReasoning = (reasoningDelta: string) => {
    if (!reasoningDelta) return;
    ensureRole();
    res.write(
      `data: ${JSON.stringify({
        id: meta.id,
        object: "chat.completion.chunk",
        created: meta.created,
        model: meta.model,
        choices: [
          {
            index: 0,
            delta: { reasoning_content: reasoningDelta },
            finish_reason: null,
          },
        ],
      })}\n\n`,
    );
  };
  return { write, writeReasoning, wireDeltaChars: () => wireDeltaChars };
}

export type ChatCompletionsCtx = {
  config: BridgeConfig;
  lastRequestedModelRef: { current?: string };
  modelCacheRef: ModelCacheRef;
  toolSessions: ToolSessionRegistry;
};

function chatToolCallWire(calls: readonly PendingClientToolCall[]) {
  return calls.map((call) => ({
    id: call.callId,
    type: "function" as const,
    function: { name: call.name, arguments: call.arguments },
  }));
}

function chatToolResponse(opts: {
  id: string;
  created: number;
  model: string | undefined;
  result: ToolTurnResult;
  promptLength: number;
}) {
  const completionText = normalizeAssistantReplyText(opts.result.text);
  const promptTokens = Math.max(1, Math.round(opts.promptLength / 4));
  const completionTokens = Math.max(
    1,
    Math.round(completionText.length / 4),
  );
  const calls =
    opts.result.status === "tool_calls"
      ? chatToolCallWire(opts.result.toolCalls)
      : undefined;
  return {
    id: opts.id,
    object: "chat.completion",
    created: opts.created,
    model: opts.model,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: completionText || (calls ? null : ""),
          ...(opts.result.reasoning
            ? { reasoning_content: opts.result.reasoning }
            : {}),
          ...(calls ? { tool_calls: calls } : {}),
        },
        finish_reason: calls ? "tool_calls" : "stop",
      },
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
  };
}

async function writeStructuredChatTurn(opts: {
  res: http.ServerResponse;
  stream: boolean;
  id: string;
  created: number;
  model: string | undefined;
  promptLength: number;
  usageLogPath?: string;
  usagePathname?: string;
  run: (
    listener?: (event: ToolTurnEvent) => void,
  ) => Promise<ToolTurnResult>;
}): Promise<ToolTurnResult> {
  if (!opts.stream) {
    const result = await opts.run();
    const body = chatToolResponse({
      id: opts.id,
      created: opts.created,
      model: opts.model,
      result,
      promptLength: opts.promptLength,
    });
    if (opts.usageLogPath && opts.usagePathname) {
      recordProxyUsage(
        opts.usageLogPath,
        opts.usagePathname,
        opts.model,
        body.usage.prompt_tokens,
        body.usage.completion_tokens,
      );
    }
    json(opts.res, 200, body);
    return result;
  }

  writeSseHeaders(opts.res);
  const stopKeepalive = startSseKeepalive(opts.res);
  try {
    const writeChunk = (
      delta: Record<string, unknown>,
      finishReason: string | null = null,
      usage?: Record<string, number>,
    ) => {
      opts.res.write(
        `data: ${JSON.stringify({
          id: opts.id,
          object: "chat.completion.chunk",
          created: opts.created,
          model: opts.model,
          choices: [{ index: 0, delta, finish_reason: finishReason }],
          ...(usage ? { usage } : {}),
        })}\n\n`,
      );
    };
    writeChunk({ role: "assistant" });
    let emittedText = "";
    let emittedReasoning = "";
    const result = await opts.run((event) => {
      if (event.type === "text") {
        emittedText += event.text;
        writeChunk({ content: event.text });
      } else {
        emittedReasoning += event.text;
        writeChunk({ reasoning_content: event.text });
      }
    });
    if (result.reasoning.length > emittedReasoning.length) {
      writeChunk({
        reasoning_content: result.reasoning.slice(emittedReasoning.length),
      });
    }
    const normalizedText = normalizeAssistantReplyText(result.text);
    if (normalizedText.length > emittedText.length) {
      writeChunk({ content: normalizedText.slice(emittedText.length) });
    }
    if (result.status === "tool_calls") {
      result.toolCalls.forEach((call, index) => {
        writeChunk({
          tool_calls: [
            {
              index,
              id: call.callId,
              type: "function",
              function: { name: call.name, arguments: call.arguments },
            },
          ],
        });
      });
    }
    const promptTokens = Math.max(1, Math.round(opts.promptLength / 4));
    const completionTokens = Math.max(
      1,
      Math.round(normalizedText.length / 4),
    );
    writeChunk(
      {},
      result.status === "tool_calls" ? "tool_calls" : "stop",
      {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      },
    );
    if (opts.usageLogPath && opts.usagePathname) {
      recordProxyUsage(
        opts.usageLogPath,
        opts.usagePathname,
        opts.model,
        promptTokens,
        completionTokens,
      );
    }
    opts.res.write("data: [DONE]\n\n");
    opts.res.end();
    return result;
  } finally {
    stopKeepalive();
  }
}

export async function handleChatCompletions(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ctx: ChatCompletionsCtx,
  rawBody: string,
  method: string,
  pathname: string,
  remoteAddress: string,
): Promise<void> {
  const { config, lastRequestedModelRef, modelCacheRef } = ctx;
  const body = JSON.parse(rawBody || "{}") as OpenAiChatCompletionRequest;
  let selectedTools;
  let toolInstruction: string | undefined;
  let requireToolCall = false;
  let maxParallelToolCalls: number | undefined;
  let submittedToolOutputs;
  try {
    const parsed = parseOpenAiFunctionTools(body.tools, body.functions);
    const ignored = droppedToolsNote(parsed.dropped);
    if (ignored) logToolSession(config.verbose, ignored);
    const choice = resolveToolChoice(
      parsed.tools,
      body.tool_choice ?? body.function_call,
      {
      parallelToolCalls: (body as any).parallel_tool_calls,
      dropped: parsed.dropped,
      },
    );
    selectedTools = choice.tools;
    toolInstruction = choice.instruction;
    requireToolCall = choice.required;
    maxParallelToolCalls = choice.maxParallelToolCalls;
    submittedToolOutputs = chatToolOutputs(body.messages ?? []);
  } catch (error) {
    json(res, 400, {
      error: {
        message: error instanceof Error ? error.message : String(error),
        code: "invalid_tools",
        type: "invalid_request_error",
      },
    });
    return;
  }
  const ownerKey = toolSessionOwnerKey(req, remoteAddress);

  let webChatAccountConfigDir: string | undefined;
  if (pathname === "/api/agent/chat") {
    const webChatAccounts = allowedAccountConfigDirs(config);
    const rawAccount = (body as { accountConfigDir?: unknown }).accountConfigDir;
    if (webChatAccounts.length > 0) {
      if (rawAccount === undefined || rawAccount === null || rawAccount === "") {
        json(res, 400, {
          error: {
            message: "accountConfigDir is required for web chat",
            code: "missing_account",
            type: "invalid_request_error",
          },
        });
        return;
      }
      if (typeof rawAccount !== "string") {
        json(res, 400, {
          error: {
            message: "accountConfigDir must be a string",
            code: "invalid_account",
            type: "invalid_request_error",
          },
        });
        return;
      }
      const resolved = resolveAllowedAccountConfigDir(config, rawAccount);
      if (!resolved) {
        json(res, 400, {
          error: {
            message: "Unknown account configuration directory",
            code: "invalid_account",
            type: "invalid_request_error",
          },
        });
        return;
      }
      webChatAccountConfigDir = resolved;
    } else if (
      rawAccount !== undefined &&
      rawAccount !== null &&
      rawAccount !== ""
    ) {
      if (typeof rawAccount !== "string") {
        json(res, 400, {
          error: {
            message: "accountConfigDir must be a string",
            code: "invalid_account",
            type: "invalid_request_error",
          },
        });
        return;
      }
      const resolved = resolveAllowedAccountConfigDir(config, rawAccount);
      if (!resolved) {
        json(res, 400, {
          error: {
            message: "Unknown account configuration directory",
            code: "invalid_account",
            type: "invalid_request_error",
          },
        });
        return;
      }
      webChatAccountConfigDir = resolved;
    }
  }

  // `/v1` rotates Cursor accounts unless the model id is `claude/<id>`; web chat
  // picks its account explicitly.
  const route = webChatAccountConfigDir
    ? undefined
    : routeV1Model(typeof body.model === "string" ? body.model : undefined);
  if (route && !route.ok) {
    json(res, route.status, {
      error: {
        message: route.message,
        code: route.code,
        type: "invalid_request_error",
      },
    });
    return;
  }
  const claudeRoute = route?.ok && route.provider === "claude" ? route : undefined;
  // `undefined` = every pool account is at its concurrency limit.
  const pickConfigDir = (): { configDir: string | undefined } | undefined =>
    webChatAccountConfigDir
      ? { configDir: webChatAccountConfigDir }
      : pickV1Account(claudeRoute ? "claude" : "cursor");
  // A web chat account that is full queues until a slot frees or `signal`
  // aborts; pool picks already skipped full accounts.
  const startAccountRequest = (
    configDir: string | undefined,
    signal: AbortSignal,
    onPosition?: (position: number) => void,
  ): Promise<boolean> => {
    if (webChatAccountConfigDir) {
      return acquireAccountSlot(configDir, signal, onPosition);
    }
    reportRequestStart(configDir);
    return Promise.resolve(true);
  };
  const accountProvider = claudeRoute
    ? getProvider("claude")
    : providerForConfigDir(webChatAccountConfigDir);

  const requested = claudeRoute
    ? claudeRoute.model
    : normalizeModelId(body.model);
  const model = resolveModel(requested, lastRequestedModelRef, config);
  const models = await getCachedCursorModels(
    config,
    modelCacheRef,
    webChatAccountConfigDir ?? claudeRoute?.catalogConfigDir,
  );
  let decision;
  try {
    decision = (accountProvider.id === "claude" ? resolveClaudeModel : resolveModelForExecution)({
      requested: model,
      defaultModel: config.defaultModel,
      availableCursorIds: models.map((m) => m.id),
      reasoningEffort: body.reasoning_effort,
    });
  } catch (error) {
    if (!(error instanceof UnsupportedReasoningEffortError)) throw error;
    json(res, 400, {
      error: {
        message: error.message,
        code: error.code,
        type: "invalid_request_error",
      },
    });
    return;
  }
  const rejected = route && claudeModelRejection(route, decision);
  if (rejected) {
    json(res, rejected.status, {
      error: {
        message: rejected.message,
        code: rejected.code,
        type: "invalid_request_error",
      },
    });
    return;
  }
  const cursorModel = decision.final;
  if (accountProvider.id === "cursor") {
    rememberResolvedModel(cursorModel, lastRequestedModelRef);
  }
  logModelResolution(config.verbose, decision);
  // When request is "default", use defaultModel for response display (dashboard) if set; else echo "default"
  const displayModel =
    decision.requestedWasDefault && config.defaultModel !== "default"
      ? config.defaultModel
      : model;
  const modelCatalogName = models.find(
    (item) => item.id === cursorModel,
  )?.name;
  const id = `chatcmpl_${randomUUID().replace(/-/g, "")}`;
  const created = Math.floor(Date.now() / 1000);

  const cleanMessages = sanitizeMessages(body.messages ?? []);

  const fromWebChatForMedia = pathname === "/api/agent/chat";
  let mediaBlocks: AcpPromptBlock[] | undefined;
  let promptItems = cleanMessages;
  if (!fromWebChatForMedia) {
    const media = await prepareRequestMedia(cleanMessages, {
      useAcp: config.useAcp,
      resumesToolSession: config.useAcp && submittedToolOutputs.length > 0,
    });
    if (!media.ok) {
      json(
        res,
        422,
        openAiErrorBody({ status: 422, code: "unsupported_media", message: media.error }),
      );
      return;
    }
    mediaBlocks = media.blocks;
    promptItems = media.items;
  }

  const structuredToolStart =
    config.useAcp &&
    selectedTools.length > 0 &&
    submittedToolOutputs.length === 0;
  const toolsText = structuredToolStart
    ? undefined
    : body.tool_choice === "none"
      ? undefined
      : toolsToSystemText(body.tools, body.functions);
  const messagesWithTools = [
    ...(toolInstruction && structuredToolStart
      ? [{ role: "system", content: toolInstruction }]
      : []),
    ...(toolsText ? [{ role: "system", content: toolsText }] : []),
    ...promptItems,
  ];
  const prompt = buildPromptFromMessages(messagesWithTools);

  const trafficMessages: TrafficMessage[] = cleanMessages.map((m: any) => {
    const content =
      typeof m?.content === "string"
        ? m.content
        : Array.isArray(m?.content)
          ? (m.content as Array<{ type?: string; text?: string }>)
              .filter((p) => p.type === "text")
              .map((p) => p.text ?? "")
              .join("")
          : "";
    return { role: String(m?.role ?? "user"), content };
  });
  logTrafficRequest(
    config.verbose,
    config.verboseFull,
    model ?? cursorModel,
    trafficMessages,
    !!body.stream,
  );

  if (config.useAcp && submittedToolOutputs.length > 0) {
    const record = ctx.toolSessions.findByCallIds(
      "chat",
      ownerKey,
      submittedToolOutputs.map((output) => output.callId),
    );
    if (!record) {
      json(res, 409, {
        error: {
          message:
            "Tool session is missing or expired; restart the conversation",
          code: "tool_session_expired",
          type: "invalid_request_error",
        },
      });
      return;
    }
    const configDir = record.configDir;
    logAccountAssigned(configDir);
    reportRequestStart(configDir);
    const startedAt = Date.now();
    const abortController = new AbortController();
    abortOnClientDisconnect(res, abortController);
    abortController.signal.addEventListener(
      "abort",
      () => void record.session.close(),
      { once: true },
    );
    try {
      const result = await writeStructuredChatTurn({
        res,
        stream: !!body.stream,
        id,
        created,
        model: displayModel,
        promptLength: prompt.length,
        usageLogPath: config.sessionsLogPath,
        usagePathname: pathname,
        run: (listener) =>
          ctx.toolSessions.resume(record, submittedToolOutputs, listener),
      });
      reportRequestSuccess(configDir, Date.now() - startedAt);
      const replyText = normalizeAssistantReplyText(result.text);
      logTrafficResponse(
        config.verbose,
        config.verboseFull,
        model ?? cursorModel,
        replyText,
        !!body.stream,
      );
      maybeRecordProxyChatSession(
        config,
        pathname,
        ownerKey,
        trafficMessages,
        replyText,
        displayModel ?? cursorModel,
        undefined,
        undefined,
        configDir,
      );
    } catch (error) {
      reportRequestError(configDir, Date.now() - startedAt);
      if (!res.headersSent) {
        json(res, error instanceof ToolSessionError ? error.status : 500, {
          error: {
            message: error instanceof Error ? error.message : String(error),
            code:
              error instanceof ToolSessionError
                ? error.code
                : "tool_session_error",
          },
        });
      } else if (!res.writableEnded) {
        res.write(
          `data: ${JSON.stringify({
            error: {
              message: error instanceof Error ? error.message : String(error),
              code: "tool_session_error",
            },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
      }
    } finally {
      reportRequestEnd(configDir);
      logAccountStats(config.verbose, getAccountStats());
    }
    return;
  }

  let mode: CursorExecutionMode;
  try {
    mode = resolveRequestMode(
      config,
      req.headers["x-cursor-mode"],
      body.mode,
      body.messages,
    );
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Invalid mode";
    json(res, 400, { error: { message: msg, code: "invalid_mode" } });
    return;
  }
  if (!accountProvider.modes.includes(mode)) {
    const error = new UnsupportedModeError(accountProvider.label, mode);
    json(res, 400, { error: { message: error.message, code: error.code } });
    return;
  }

  // A chat may switch provider between turns (the full history is resent each
  // turn); only a turn that is still running pins its provider.
  if (
    pathname === "/api/agent/chat" &&
    webChatAccountConfigDir &&
    typeof body.threadId === "string" &&
    body.threadId.trim() &&
    getGeneration(body.threadId.trim())?.status === "running"
  ) {
    const prior = await webThreadAccountWithHistory(
      config,
      body.threadId.trim(),
      typeof body.workspaceId === "string" ? body.workspaceId : undefined,
    ).catch(() => undefined);
    if (
      prior &&
      fs.existsSync(prior) &&
      providerIdForConfigDir(prior) !== accountProvider.id
    ) {
      json(res, 409, {
        error: {
          message: `This chat is still running on ${providerForConfigDir(prior).label}; wait for it to finish before switching to ${accountProvider.label}`,
          code: "provider_locked",
          type: "invalid_request_error",
        },
      });
      return;
    }
  }

  const effectiveChatOnly =
    mode === "ask"
      ? config.chatOnlyWorkspace
      : config.chatOnlyWorkspaceExplicit && config.chatOnlyWorkspace;

  const headerWs = req.headers["x-cursor-workspace"];
  const fromWebChat = pathname === "/api/agent/chat";
  let workspaceDir: string;
  let tempDir: string | undefined;
  let workspaceId = "default";
  let workspaceName: string | undefined;
  if (
    fromWebChat &&
    isWorkspaceWriteLocked(typeof body.workspaceId === "string" && body.workspaceId ? body.workspaceId : "default")
  ) {
    json(res, 409, {
      error: {
        message: "A review with write access is running in this workspace; try again when it finishes",
        code: "workspace_busy",
      },
    });
    return;
  }
  try {
    const ws = await resolveAgentWorkspace(config, {
      workspaceId: fromWebChat && typeof body.workspaceId === "string" ? body.workspaceId : undefined,
      headerWs,
      chatOnly: effectiveChatOnly,
      fromWebChat,
    });
    workspaceDir = ws.workspaceDir;
    tempDir = ws.tempDir;
    workspaceId = ws.record.id;
    workspaceName = fromWebChat ? ws.record.name : undefined;
  } catch (e) {
    // Anything else is the proxy's fault: the request listener answers it
    // as a safe 500 and logs the detail.
    if (!(e instanceof WorkspaceError)) throw e;
    json(res, 400, {
      error: {
        message: e.message,
        code: "invalid_workspace",
        type: "invalid_request_error",
      },
    });
    return;
  }

  const agentPrompt = config.contextPreamble
    ? `${buildBridgeContextPreamble({
        headers: req.headers,
        bridgeWorkspaceBase: config.workspace,
        agentWorkspaceDir: workspaceDir,
        isolatedChatOnly: tempDir !== undefined,
        cursorMode: mode,
        contextExtra: config.contextExtra,
        workspaceName,
      })}${BRIDGE_AGENT_PROMPT_SEPARATOR}${prompt}`
    : prompt;

  const fixedArgs = buildAgentFixedArgs(
    config,
    workspaceDir,
    cursorModel,
    !!body.stream,
    mode,
    effectiveChatOnly,
  );
  const fit = fitPromptToWinCmdline(config.agentBin, fixedArgs, agentPrompt, {
    maxCmdline: config.winCmdlineMax,
    platform: process.platform,
    cwd: workspaceDir,
  });
  if (!fit.ok) {
    removeChatOnlyTempDir(tempDir);
    json(res, 500, {
      error: {
        message: fit.error,
        code: "windows_cmdline_limit",
        type: "api_error",
      },
    });
    return;
  }
  if (fit.truncated) {
    warnPromptTruncated(fit.originalLength, fit.finalPromptLength);
  }
  // When the prompt is delivered via stdin (or ACP), keep it OUT of argv,
  // otherwise a long prompt still blows past the kernel ARG_MAX (spawn E2BIG
  // on Linux). fit.args appends the full prompt for the argv path only.
  const multimodal = fromWebChatForMedia && messagesHaveMultimodalContent(cleanMessages);
  let acpPromptBlocks: AcpPromptBlock[] | undefined;
  if (multimodal) {
    acpPromptBlocks = buildMultimodalAcpPrompt(
      cleanMessages,
      agentPrompt,
      workspaceDir,
    );
  }

  const usePromptDelivery =
    sendsPromptOnStdin(config, agentPrompt) || multimodal;
  const cmdArgs = usePromptDelivery ? fixedArgs : fit.args;

  const promptForAgent: string | AcpPromptBlock[] | undefined = usePromptDelivery
    ? acpPromptBlocks ?? agentPrompt
    : undefined;

  const truncatedHeaders = fit.truncated
    ? { "X-Cursor-Proxy-Prompt-Truncated": "true" }
    : undefined;

  if (structuredToolStart) {
    const picked = pickConfigDir();
    if (!picked) {
      writeAccountBusy(res);
      return;
    }
    const { configDir } = picked;
    logAccountAssigned(configDir);
    const abortController = new AbortController();
    abortOnClientDisconnect(res, abortController);
    if (!(await startAccountRequest(configDir, abortController.signal))) {
      if (!res.writableEnded) res.end();
      return;
    }
    const startedAt = Date.now();
    let record: ToolSessionRecord | undefined;
    try {
      const session = await startAgentToolSession({
        config,
        workspaceDir,
        effectiveChatOnly,
        cmdArgs,
        prompt: agentPrompt,
        tools: selectedTools,
        tempDir,
        configDir,
        signal: abortController.signal,
        modelDisplayName: modelCatalogName,
        requireToolCall,
        maxParallelToolCalls,
      });
      record = ctx.toolSessions.createRecord({
        api: "chat",
        ownerKey,
        model: displayModel ?? cursorModel,
        configDir,
        session,
      });
      abortController.signal.addEventListener(
        "abort",
        () => void session.close(),
        { once: true },
      );
      const result = await writeStructuredChatTurn({
        res,
        stream: !!body.stream,
        id,
        created,
        model: displayModel,
        promptLength: agentPrompt.length,
        usageLogPath: config.sessionsLogPath,
        usagePathname: pathname,
        run: (listener) => ctx.toolSessions.collect(record!, listener),
      });
      reportRequestSuccess(configDir, Date.now() - startedAt);
      if (
        result.status === "completed" &&
        result.stderr &&
        isRateLimited(result.stderr)
      ) {
        reportRateLimit(configDir, 60_000);
      }
      const replyText = normalizeAssistantReplyText(result.text);
      logTrafficResponse(
        config.verbose,
        config.verboseFull,
        model ?? cursorModel,
        replyText,
        !!body.stream,
      );
      maybeRecordProxyChatSession(
        config,
        pathname,
        ownerKey,
        trafficMessages,
        replyText,
        displayModel ?? cursorModel,
        mode,
        workspaceDir,
      );
    } catch (error) {
      if (record) {
        ctx.toolSessions.remove(record);
        await record.session.close().catch(() => undefined);
      }
      reportRequestError(configDir, Date.now() - startedAt);
      const failure = toolTurnFailure(error);
      if (failure.code === PLAN_LIMIT_CODE) {
        reportRateLimit(configDir, PLAN_LIMIT_PENALTY_MS);
      }
      if (error instanceof ToolSessionError) {
        // The client's own request: no logging.
      } else if (error instanceof AcpChildExitError || error instanceof PlanLimitError) {
        logTurnFailure(
          config.sessionsLogPath,
          method,
          pathname,
          remoteAddress,
          failure,
          error instanceof AcpChildExitError ? error.diagnostics : undefined,
        );
      } else {
        logTurnError(
          { config, method, pathname, remoteAddress },
          failure,
          error,
        );
      }
      if (!res.headersSent) {
        json(res, failure.status, openAiErrorBody(failure));
      } else if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify(openAiErrorBody(failure))}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
      }
    } finally {
      reportRequestEnd(configDir);
      logAccountStats(config.verbose, getAccountStats());
    }
    return;
  }

  if (body.stream) {
    const picked = pickConfigDir();
    if (!picked) {
      writeAccountBusy(res);
      return;
    }
    const { configDir } = picked;
    const webThreadId =
      pathname === "/api/agent/chat" && typeof body.threadId === "string"
        ? body.threadId.trim() || undefined
        : undefined;

    let agentSignal: AbortSignal;
    let webSyncMessages: WebThreadSyncMessage[] = [];
    if (webThreadId) {
      // Regenerate threads: the prompt omits unpicked options,
      // while the stored thread keeps the full history including every option.
      const hasStore = Array.isArray(body.storeMessages);
      const compare = body.compare === true && hasStore;
      webSyncMessages = (hasStore ? body.storeMessages! : cleanMessages)
        .filter((m: { role?: string }) => m?.role === "user" || m?.role === "assistant")
        .map((m: any) => ({
          role: String(m.role),
          content: m.content,
          attachments: Array.isArray(m.attachments) ? m.attachments : undefined,
          ...(typeof m.runInfo === "string" ? { runInfo: m.runInfo } : {}),
          ...(hasStore && m.candidate === true
            ? { candidate: true, ...(m.picked === true ? { picked: true } : {}) }
            : {}),
        }));
      await syncWebThreadFromChatRequest(config, webThreadId, {
        model: displayModel,
        mode,
        messages: webSyncMessages,
        workspaceId,
        compare,
      }).catch(() => undefined);
      // The Chat page sends the label it showed the user; fall back to the resolved values.
      const runInfo =
        (typeof body.runInfo === "string" && body.runInfo.trim().slice(0, 120)) ||
        `${accountProvider.id === "claude" ? "Claude" : "Cursor"}/${displayModel || "default"}:${mode}`;
      const previousUsage = await getWebThreadContextUsage(
        config,
        webThreadId,
        workspaceId,
      ).catch(() => undefined);
      const reg = startWebGeneration(config, webThreadId, workspaceId, runInfo, previousUsage);
      if (reg.existed) {
        writeGenerationSse(res, webThreadId);
        return;
      }
      agentSignal = reg.signal;
      res.on("close", () => detachWebChatClient(webThreadId));
    } else {
      const abortController = new AbortController();
      abortOnClientDisconnect(res, abortController);
      agentSignal = abortController.signal;
    }

    logAccountAssigned(configDir);
    writeSseHeaders(res, truncatedHeaders);
    const stopKeepalive = startSseKeepalive(res);
    res.on("error", () => {
      /* client disconnected mid-stream */
    });

    let queued = false;
    const writeQueuePosition = (position: number) => {
      if (webThreadId) setWebGenerationQueuePosition(webThreadId, position);
      if (!res.writableEnded && !res.destroyed) {
        res.write(
          `data: ${JSON.stringify({ object: "bridge.queue", position })}\n\n`,
        );
      }
    };
    const acquired = await startAccountRequest(configDir, agentSignal, (position) => {
      queued = true;
      writeQueuePosition(position);
    });
    if (!acquired) {
      // Stopped while queued: abortWebGeneration already finalized the turn.
      stopKeepalive();
      if (!res.writableEnded) res.end();
      return;
    }
    if (queued) writeQueuePosition(0);
    const streamStart = Date.now();

    const chunkWriter = createChatCompletionChunkWriter(res, {
      id,
      created,
      model: displayModel,
    });
    // Web chat only: hide server path prefixes and link files to the b64 download route.
    const pathRewriter = fromWebChat
      ? createWorkspacePathRewriter({
          workspaceDir,
          bridgeWorkspace: config.workspace,
          canServe: (full) => {
            const resolved = resolveWorkspaceFilePath(full, config);
            return !!resolved && classifyWorkspaceFile(resolved, config) !== null;
          },
        })
      : null;
    const emitContent = (delta: string) => {
      if (!delta) return;
      chunkWriter.write(delta);
      if (webThreadId) appendWebGenerationDelta(webThreadId, { content: delta });
    };
    const writeContentDelta = (delta: string) => {
      emitContent(pathRewriter ? pathRewriter.push(delta) : delta);
    };
    const writeReasoningDelta = (delta: string) => {
      chunkWriter.writeReasoning(delta);
      if (webThreadId) appendWebGenerationDelta(webThreadId, { reasoning: delta });
    };
    const finishWeb = (outcome: { ok: true } | { ok: false; error: string }) => {
      if (pathRewriter) emitContent(pathRewriter.flush());
      if (!webThreadId) return;
      writeBridgeTurnTiming(res, finishWebGeneration(webThreadId, outcome));
    };
    const streamResponseMeta = () => ({
      wireDeltaChars: chunkWriter.wireDeltaChars(),
      rawAccumulatedChars: accumulated.length,
    });
    let accumulated = "";
    let contextUsageReported = false;
    const holdback = new PlanLimitHoldback();
    const account = configDir ? path.basename(configDir) : "default";
    let streamFinished = false;
    const writeStreamFailure = (failure: AgentFailure) => {
      if (streamFinished) return;
      streamFinished = true;
      if (!res.writableEnded && !res.destroyed) {
        res.write(`data: ${JSON.stringify(openAiErrorBody(failure))}\n\n`);
        res.write("data: [DONE]\n\n");
      }
    };
    const writeStreamCompletion = () => {
      if (streamFinished) return;
      streamFinished = true;
      const held = holdback.release();
      if (held) writeContentDelta(held);
      const normalizedAccumulated = normalizeAssistantReplyText(accumulated);
      logTrafficResponse(
        config.verbose,
        config.verboseFull,
        model ?? cursorModel,
        normalizedAccumulated,
        true,
        streamResponseMeta(),
      );
      maybeRecordProxyChatSession(
        config,
        pathname,
        ownerKey,
        trafficMessages,
        normalizedAccumulated,
        displayModel ?? cursorModel,
        mode,
        workspaceDir,
        configDir,
      );
      const promptTokens = Math.max(1, Math.round(agentPrompt.length / 4));
      const completionTokens = Math.max(
        1,
        Math.round(normalizedAccumulated.length / 4),
      );
      recordProxyUsage(
        config.sessionsLogPath,
        pathname,
        displayModel ?? cursorModel,
        promptTokens,
        completionTokens,
      );
      finishWeb({ ok: true });
      if (!res.writableEnded && !res.destroyed) {
        res.write(
          `data: ${JSON.stringify({
            id,
            object: "chat.completion.chunk",
            created,
            model: displayModel,
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: {
              prompt_tokens: promptTokens,
              completion_tokens: completionTokens,
              total_tokens: promptTokens + completionTokens,
            },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
      }
    };
    const pushHeldText = createGuardedAssistantTextEmitter((text) => {
      accumulated += text;
      const shown = holdback.push(text);
      if (shown) writeContentDelta(shown);
    });

    if (config.useAcp || Array.isArray(promptForAgent)) {
      const pushAssistantText = pushHeldText;
      runAgentStream(
        config,
        workspaceDir,
        effectiveChatOnly,
        cmdArgs,
        pushAssistantText,
        tempDir,
        promptForAgent,
        configDir,
        agentSignal,
        modelCatalogName,
        mediaBlocks,
        writeReasoningDelta,
        (reported) => {
          const usage = webThreadId
            ? appendWebGenerationContextUsage(webThreadId, reported)
            : reported;
          if (usage.used > 0) contextUsageReported = true;
          if (!res.writableEnded && !res.destroyed) {
            res.write(
              `data: ${JSON.stringify({ object: "bridge.context_usage", usage })}\n\n`,
            );
          }
        },
      )
        .then(({ code, stderr: stderrOut }) => {
          stopKeepalive();
          const latencyMs = Date.now() - streamStart;
          reportRequestEnd(configDir);

          if (stderrOut && isRateLimited(stderrOut)) {
            reportRateLimit(configDir, 60000);
          }

          if (agentSignal.aborted) {
            /* stopped explicitly — background job already finalized */
            logAccountStats(config.verbose, getAccountStats());
            if (!res.writableEnded) res.end();
            return;
          }

          const text = normalizeAssistantReplyText(accumulated);
          if (hitPlanLimit({ text, failed: code !== 0, diagnostics: [stderrOut] })) {
            reportRequestError(configDir, latencyMs);
            reportRateLimit(configDir, PLAN_LIMIT_PENALTY_MS);
            logTurnFailure(
              config.sessionsLogPath,
              method,
              pathname,
              remoteAddress,
              PLAN_LIMIT_FAILURE,
              `account ${account}, exit ${code}`,
            );
            finishWeb({ ok: false, error: PLAN_LIMIT_FAILURE.message });
            writeStreamFailure(PLAN_LIMIT_FAILURE);
            logAccountStats(config.verbose, getAccountStats());
            if (!res.writableEnded) res.end();
            return;
          }
          if (code !== 0) {
            reportRequestError(configDir, latencyMs);
            const publicMsg = logAgentError(
              config.sessionsLogPath,
              method,
              pathname,
              remoteAddress,
              code,
              stderrOut,
              providerForConfigDir(configDir).label,
            );
            finishWeb({ ok: false, error: publicMsg });
            writeStreamFailure(agentExitFailure(publicMsg));
            logAccountStats(config.verbose, getAccountStats());
            if (!res.writableEnded) res.end();
            return;
          }
          reportRequestSuccess(configDir, latencyMs);
          logAccountStats(config.verbose, getAccountStats());
          if (webThreadId && !contextUsageReported) {
            const history = webSyncMessages.map((m) => ({
              content: typeof m.content === "string" ? m.content : "",
            }));
            if (text) {
              history.push({ content: text });
            }
            const knownWindowSize = getWebGenerationContextUsage(webThreadId)?.size;
            const estimated = estimateContextWindowUsageFromMessages(
              history,
              displayModel ?? cursorModel,
              knownWindowSize,
            );
            if (estimated) {
              appendWebGenerationContextUsage(webThreadId, estimated);
              if (!res.writableEnded && !res.destroyed) {
                res.write(
                  `data: ${JSON.stringify({
                    object: "bridge.context_usage",
                    usage: estimated,
                  })}\n\n`,
                );
              }
            }
          }
          writeStreamCompletion();
          if (!res.writableEnded) res.end();
        })
        .catch((err) => {
          stopKeepalive();
          reportRequestEnd(configDir);
          if (!agentSignal.aborted) {
            reportRequestError(configDir, Date.now() - streamStart);
            logTurnError(
              { config, method, pathname, remoteAddress },
              AGENT_START_FAILURE,
              err,
            );
            finishWeb({ ok: false, error: AGENT_START_FAILURE.message });
            writeStreamFailure(AGENT_START_FAILURE);
          }
          logAccountStats(config.verbose, getAccountStats());
          if (!res.writableEnded) res.end();
        });
      return;
    }

    const pushAssistantText = pushHeldText;
    const parseLine = createStreamParser(
      pushAssistantText,
      () => {
        // The CLI's result line: the answer is done. The plan-limit reply is
        // held back until this line rules it in or out.
        if (holdback.heldReply) {
          writeStreamFailure(PLAN_LIMIT_FAILURE);
          return;
        }
        writeStreamCompletion();
      },
    );

    runAgentStream(
      config,
      workspaceDir,
      effectiveChatOnly,
      cmdArgs,
      parseLine,
      tempDir,
      promptForAgent,
      configDir,
      agentSignal,
      modelCatalogName,
      mediaBlocks,
    )
      .then(({ code, stderr: stderrOut }) => {
        stopKeepalive();
        const latencyMs = Date.now() - streamStart;
        reportRequestEnd(configDir);

        if (stderrOut && isRateLimited(stderrOut)) {
          reportRateLimit(configDir, 60000);
        }

        if (agentSignal.aborted) {
          /* stopped explicitly */
          logAccountStats(config.verbose, getAccountStats());
          if (!res.writableEnded) res.end();
          return;
        }

        const text = normalizeAssistantReplyText(accumulated);
        if (hitPlanLimit({ text, failed: code !== 0, diagnostics: [stderrOut] })) {
          reportRequestError(configDir, latencyMs);
          reportRateLimit(configDir, PLAN_LIMIT_PENALTY_MS);
          logTurnFailure(
            config.sessionsLogPath,
            method,
            pathname,
            remoteAddress,
            PLAN_LIMIT_FAILURE,
            `account ${account}, exit ${code}`,
          );
          finishWeb({ ok: false, error: PLAN_LIMIT_FAILURE.message });
          writeStreamFailure(PLAN_LIMIT_FAILURE);
          logAccountStats(config.verbose, getAccountStats());
          if (!res.writableEnded) res.end();
          return;
        }
        if (code !== 0) {
          reportRequestError(configDir, latencyMs);
          const publicMsg = logAgentError(
            config.sessionsLogPath,
            method,
            pathname,
            remoteAddress,
            code,
            stderrOut,
            providerForConfigDir(configDir).label,
          );
          finishWeb({ ok: false, error: publicMsg });
          writeStreamFailure(agentExitFailure(publicMsg));
          logAccountStats(config.verbose, getAccountStats());
          if (!res.writableEnded) res.end();
          return;
        }
        reportRequestSuccess(configDir, latencyMs);
        logAccountStats(config.verbose, getAccountStats());
        writeStreamCompletion();
        if (!res.writableEnded) res.end();
      })
      .catch((err) => {
        stopKeepalive();
        reportRequestEnd(configDir);
        if (!agentSignal.aborted) {
          reportRequestError(configDir, Date.now() - streamStart);
          logTurnError(
            { config, method, pathname, remoteAddress },
            AGENT_START_FAILURE,
            err,
          );
          finishWeb({ ok: false, error: AGENT_START_FAILURE.message });
          writeStreamFailure(AGENT_START_FAILURE);
        }
        logAccountStats(config.verbose, getAccountStats());
        if (!res.writableEnded) res.end();
      });
    return;
  }

  const picked = pickConfigDir();
  if (!picked) {
    writeAccountBusy(res);
    return;
  }
  const { configDir } = picked;
  logAccountAssigned(configDir);
  const abortController = new AbortController();
  abortOnClientDisconnect(res, abortController);
  if (!(await startAccountRequest(configDir, abortController.signal))) {
    if (!res.writableEnded) res.end();
    return;
  }
  const syncStart = Date.now();
  const account = configDir ? path.basename(configDir) : "default";

  let out;
  let startError: unknown;
  try {
    out = await runAgentSync(
      config,
      workspaceDir,
      effectiveChatOnly,
      cmdArgs,
      tempDir,
      promptForAgent,
      configDir,
      abortController.signal,
      modelCatalogName,
      mediaBlocks,
    );
  } catch (error) {
    startError = error;
  } finally {
    reportRequestEnd(configDir);
  }
  const syncLatency = Date.now() - syncStart;

  if (startError) {
    reportRequestError(configDir, syncLatency);
    logTurnError(
      { config, method, pathname, remoteAddress },
      AGENT_START_FAILURE,
      startError,
    );
    logAccountStats(config.verbose, getAccountStats());
    json(res, AGENT_START_FAILURE.status, openAiErrorBody(AGENT_START_FAILURE));
    return;
  }
  const result = out!;

  if (result.stderr && isRateLimited(result.stderr)) {
    reportRateLimit(configDir, 60000);
  }

  const content = normalizeAssistantReplyText(result.stdout.trim());
  if (hitPlanLimit({
    text: content,
    failed: result.code !== 0,
    diagnostics: [result.stderr, result.error],
  })) {
    reportRequestError(configDir, syncLatency);
    reportRateLimit(configDir, PLAN_LIMIT_PENALTY_MS);
    logTurnFailure(
      config.sessionsLogPath,
      method,
      pathname,
      remoteAddress,
      PLAN_LIMIT_FAILURE,
      `account ${account}, exit ${result.code}`,
    );
    logAccountStats(config.verbose, getAccountStats());
    json(res, PLAN_LIMIT_FAILURE.status, openAiErrorBody(PLAN_LIMIT_FAILURE));
    return;
  }

  if (result.code !== 0) {
    reportRequestError(configDir, syncLatency);
    logAccountStats(config.verbose, getAccountStats());
    const errMsg = logAgentError(
      config.sessionsLogPath,
      method,
      pathname,
      remoteAddress,
      result.code,
      result.stderr,
      providerForConfigDir(configDir).label,
    );
    json(res, 500, openAiErrorBody(agentExitFailure(errMsg)));
    return;
  }

  reportRequestSuccess(configDir, syncLatency);
  logTrafficResponse(config.verbose, config.verboseFull, model ?? cursorModel, content, false);
  maybeRecordProxyChatSession(
    config,
    pathname,
    ownerKey,
    trafficMessages,
    content,
    displayModel ?? cursorModel,
    mode,
    workspaceDir,
    configDir,
  );

  const promptTokens = Math.max(1, Math.round(agentPrompt.length / 4));
  const completionTokens = Math.max(1, Math.round(content.length / 4));
  const totalTokens = promptTokens + completionTokens;
  recordProxyUsage(
    config.sessionsLogPath,
    pathname,
    displayModel ?? cursorModel,
    promptTokens,
    completionTokens,
  );

  logAccountStats(config.verbose, getAccountStats());
  json(
    res,
    200,
    {
      id,
      object: "chat.completion",
      created,
      model: displayModel,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content },
          finish_reason: "stop",
        },
      ],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: totalTokens,
      },
    },
    truncatedHeaders,
  );
}
