import { randomUUID } from "node:crypto";
import * as http from "node:http";

import type { AnthropicMessagesRequest } from "../anthropic.js";
import { buildPromptFromAnthropicMessages } from "../anthropic.js";
import {
  buildBridgeContextPreamble,
  BRIDGE_AGENT_PROMPT_SEPARATOR,
} from "../bridge-context-preamble.js";
import { resolveClientLaunchInfo } from "../client-process.js";
import { buildAgentFixedArgs } from "../agent-cmd-args.js";
import {
  runAgentStream,
  runAgentSync,
  startAgentToolSession,
} from "../agent-runner.js";
import type { ToolTurnEvent, ToolTurnResult } from "../acp-tool-session.js";
import { createStreamParser } from "../cli-stream-parser.js";
import { createGuardedAssistantTextEmitter } from "../assistant-stream-dedupe.js";
import type { BridgeConfig } from "../config.js";
import type { CursorExecutionMode } from "../execution-mode.js";
import type { ModelCacheRef } from "./models.js";
import { getCachedCursorModels } from "./models.js";
import { json, startSseKeepalive, writeSseHeaders } from "../http.js";
import { resolveModelForExecution } from "../model-map.js";
import { normalizeModelId, toolsToSystemText } from "../openai.js";
import {
  logAgentError,
  logToolSession,
  logAccountAssigned,
  logAccountStats,
  logModelResolution,
  logTrafficRequest,
  logTrafficResponse,
  type TrafficMessage,
} from "../request-log.js";
import { normalizeAssistantReplyText } from "../assistant-text-dedupe.js";
import { recordProxyUsage } from "../token-usage.js";
import { rememberResolvedModel, resolveModel } from "../resolve-model.js";
import { resolveClaudeModel } from "../claude-model.js";
import { getProvider, providerForConfigDir } from "../providers/registry.js";
import { UnsupportedModeError } from "../providers/types.js";
import {
  claudeModelRejection,
  pickV1Account,
  routeV1Model,
  writeAccountBusy,
} from "../v1-model-route.js";
import { resolveRequestMode } from "../resolve-mode.js";
import { resolveAgentWorkspace } from "../workspaces.js";
import { sanitizeMessages, sanitizeSystem } from "../sanitize.js";
import {
  reportRequestStart,
  reportRequestEnd,
  reportRateLimit,
  reportRequestSuccess,
  reportRequestError,
  getAccountStats,
} from "../account-pool.js";
import {
  fitPromptToWinCmdline,
  warnPromptTruncated,
} from "../win-cmdline-limit.js";
import { abortOnClientDisconnect } from "../client-disconnect.js";
import {
  anthropicToolOutputs,
  droppedToolsNote,
  parseAnthropicFunctionTools,
  resolveToolChoice,
  type PendingClientToolCall,
} from "../tool-types.js";
import {
  ToolSessionError,
  toolSessionOwnerKey,
  type ToolSessionRecord,
  type ToolSessionRegistry,
} from "../tool-session-registry.js";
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
  anthropicErrorBody,
  PLAN_LIMIT_FAILURE,
  toolTurnFailure,
  type AgentFailure,
} from "./agent-failure.js";
import { AcpChildExitError } from "../acp-connection.js";
import { removeChatOnlyTempDir, WorkspaceError } from "../workspace.js";
import { logTurnError } from "./agent-turn.js";
import { logTurnFailure } from "../request-log.js";
import { sendsPromptOnStdin } from "../prompt-delivery.js";
import * as path from "node:path";

function isRateLimited(stderr: string): boolean {
  return /\b429\b|rate.?limit|too many requests/i.test(stderr);
}

export type AnthropicMessagesCtx = {
  config: BridgeConfig;
  lastRequestedModelRef: { current?: string };
  modelCacheRef: ModelCacheRef;
  toolSessions: ToolSessionRegistry;
};

function anthropicToolUse(call: PendingClientToolCall) {
  let input: unknown = {};
  try {
    input = JSON.parse(call.arguments);
  } catch {
    input = {};
  }
  return {
    type: "tool_use",
    id: call.callId,
    name: call.name,
    input,
  };
}

function structuredAnthropicResponse(opts: {
  body: AnthropicMessagesRequest;
  id: string;
  model: string | undefined;
  result: ToolTurnResult;
  promptLength: number;
}) {
  const content: Array<Record<string, unknown>> = [];
  if (opts.result.text) content.push({ type: "text", text: opts.result.text });
  if (opts.result.status === "tool_calls") {
    content.push(...opts.result.toolCalls.map(anthropicToolUse));
  }
  return {
    id: opts.id,
    type: "message",
    role: "assistant",
    model: opts.model,
    content,
    stop_reason:
      opts.result.status === "tool_calls" ? "tool_use" : "end_turn",
    stop_sequence: null,
    usage: {
      input_tokens: Math.max(1, Math.round(opts.promptLength / 4)),
      output_tokens: Math.max(1, Math.round(opts.result.text.length / 4)),
    },
  };
}

function writeAnthropicEvent(
  res: http.ServerResponse,
  event: string,
  data: Record<string, unknown>,
): void {
  res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
}

async function writeStructuredAnthropicTurn(opts: {
  res: http.ServerResponse;
  body: AnthropicMessagesRequest;
  stream: boolean;
  id: string;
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
    const responseBody = structuredAnthropicResponse({
      body: opts.body,
      id: opts.id,
      model: opts.model,
      result,
      promptLength: opts.promptLength,
    });
    if (opts.usageLogPath && opts.usagePathname) {
      recordProxyUsage(
        opts.usageLogPath,
        opts.usagePathname,
        opts.model,
        responseBody.usage.input_tokens,
        responseBody.usage.output_tokens,
      );
    }
    json(opts.res, 200, responseBody);
    return result;
  }

  writeSseHeaders(opts.res);
  const stopKeepalive = startSseKeepalive(opts.res);
  try {
    writeAnthropicEvent(opts.res, "message_start", {
      message: {
        id: opts.id,
        type: "message",
        role: "assistant",
        model: opts.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: Math.max(1, Math.round(opts.promptLength / 4)),
          output_tokens: 0,
        },
      },
    });

    let nextIndex = 0;
    let textIndex: number | undefined;
    let emittedText = "";
    const emit = (event: ToolTurnEvent) => {
      if (event.type !== "text") return;
      if (event.type === "text") {
        if (textIndex === undefined) {
          textIndex = nextIndex++;
          writeAnthropicEvent(opts.res, "content_block_start", {
            index: textIndex,
            content_block: { type: "text", text: "" },
          });
        }
        emittedText += event.text;
        writeAnthropicEvent(opts.res, "content_block_delta", {
          index: textIndex,
          delta: { type: "text_delta", text: event.text },
        });
        return;
      }
    };

    const result = await opts.run(emit);
    if (result.text.length > emittedText.length) {
      emit({ type: "text", text: result.text.slice(emittedText.length) });
    }
    if (textIndex !== undefined) {
      writeAnthropicEvent(opts.res, "content_block_stop", { index: textIndex });
    }
    if (result.status === "tool_calls") {
      for (const call of result.toolCalls) {
        const index = nextIndex++;
        writeAnthropicEvent(opts.res, "content_block_start", {
          index,
          content_block: {
            type: "tool_use",
            id: call.callId,
            name: call.name,
            input: {},
          },
        });
        writeAnthropicEvent(opts.res, "content_block_delta", {
          index,
          delta: { type: "input_json_delta", partial_json: call.arguments },
        });
        writeAnthropicEvent(opts.res, "content_block_stop", { index });
      }
    }
    const outputTokens = Math.max(1, Math.round(result.text.length / 4));
    const inputTokens = Math.max(1, Math.round(opts.promptLength / 4));
    if (opts.usageLogPath && opts.usagePathname) {
      recordProxyUsage(
        opts.usageLogPath,
        opts.usagePathname,
        opts.model,
        inputTokens,
        outputTokens,
      );
    }
    writeAnthropicEvent(opts.res, "message_delta", {
      delta: {
        stop_reason:
          result.status === "tool_calls" ? "tool_use" : "end_turn",
        stop_sequence: null,
      },
      usage: {
        output_tokens: outputTokens,
      },
    });
    writeAnthropicEvent(opts.res, "message_stop", {});
    opts.res.end();
    return result;
  } finally {
    stopKeepalive();
  }
}

export async function handleAnthropicMessages(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ctx: AnthropicMessagesCtx,
  rawBody: string,
  method: string,
  pathname: string,
  remoteAddress: string,
): Promise<void> {
  const { config, lastRequestedModelRef, modelCacheRef } = ctx;
  const body = JSON.parse(rawBody || "{}") as AnthropicMessagesRequest;
  let selectedTools;
  let toolInstruction: string | undefined;
  let requireToolCall = false;
  let maxParallelToolCalls: number | undefined;
  let submittedToolOutputs;
  try {
    const parsed = parseAnthropicFunctionTools(body.tools);
    const ignored = droppedToolsNote(parsed.dropped);
    if (ignored) logToolSession(config.verbose, ignored);
    const choice = resolveToolChoice(parsed.tools, body.tool_choice, {
      parallelToolCalls:
        body.tool_choice?.disable_parallel_tool_use === true
          ? false
          : undefined,
      dropped: parsed.dropped,
    });
    selectedTools = choice.tools;
    toolInstruction = choice.instruction;
    requireToolCall = choice.required;
    maxParallelToolCalls = choice.maxParallelToolCalls;
    submittedToolOutputs = anthropicToolOutputs(body.messages ?? []);
  } catch (error) {
    json(res, 400, {
      error: {
        type: "invalid_request_error",
        message: error instanceof Error ? error.message : String(error),
      },
    });
    return;
  }
  if (config.useAcp && submittedToolOutputs.length > 0) {
    const last = body.messages?.[body.messages.length - 1];
    if (
      Array.isArray(last?.content) &&
      last.content.some((block) => block?.type !== "tool_result")
    ) {
      json(res, 400, {
        error: {
          type: "invalid_request_error",
          message:
            "A tool_result resume message cannot contain additional content blocks",
        },
      });
      return;
    }
  }
  const ownerKey = toolSessionOwnerKey(req, remoteAddress);
  const route = routeV1Model(typeof body.model === "string" ? body.model : undefined);
  if (!route.ok) {
    json(res, route.status, {
      error: {
        message: route.message,
        code: route.code,
        type: "invalid_request_error",
      },
    });
    return;
  }
  const claudeRoute = route.provider === "claude" ? route : undefined;
  const requested = claudeRoute ? claudeRoute.model : normalizeModelId(body.model);
  const model = resolveModel(requested, lastRequestedModelRef, config);
  const models = await getCachedCursorModels(
    config,
    modelCacheRef,
    claudeRoute?.catalogConfigDir,
  );
  const decision = (claudeRoute ? resolveClaudeModel : resolveModelForExecution)({
    requested: model,
    defaultModel: config.defaultModel,
    availableCursorIds: models.map((m) => m.id),
  });
  const rejected = claudeModelRejection(route, decision);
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
  if (!claudeRoute) rememberResolvedModel(cursorModel, lastRequestedModelRef);
  logModelResolution(config.verbose, decision);
  const displayModel =
    decision.requestedWasDefault && config.defaultModel !== "default"
      ? config.defaultModel
      : model;
  const modelCatalogName = models.find(
    (item) => item.id === cursorModel,
  )?.name;
  const msgId = `msg_${randomUUID().replace(/-/g, "")}`;

  const cleanSystem = sanitizeSystem(body.system);
  const cleanMessages = sanitizeMessages(
    body.messages ?? [],
  ) as AnthropicMessagesRequest["messages"];

  const structuredToolStart =
    config.useAcp &&
    selectedTools.length > 0 &&
    submittedToolOutputs.length === 0;
  const toolsText = structuredToolStart
    ? undefined
    : body.tool_choice?.type === "none"
      ? undefined
      : toolsToSystemText(body.tools);
  const cleanSystemText =
    typeof cleanSystem === "string"
      ? cleanSystem
      : (cleanSystem ?? [])
          .filter(
            (part: { type?: string; text?: string }) => part?.type === "text",
          )
          .map((part: { type?: string; text?: string }) => part.text ?? "")
          .join("\n");
  const systemWithTools = [cleanSystemText, toolsText, toolInstruction]
    .filter(Boolean)
    .join("\n\n");
  if (body.max_tokens == null || typeof body.max_tokens !== "number") {
    json(res, 400, {
      error: {
        type: "invalid_request_error",
        message: "max_tokens is required",
      },
    });
    return;
  }

  const media = await prepareRequestMedia(cleanMessages, {
    useAcp: config.useAcp,
    resumesToolSession: config.useAcp && submittedToolOutputs.length > 0,
  });
  if (!media.ok) {
    json(
      res,
      422,
      anthropicErrorBody({
        status: 422,
        code: "unsupported_media",
        message: media.error,
      }),
    );
    return;
  }
  const mediaBlocks = media.blocks;
  const prompt = buildPromptFromAnthropicMessages(
    media.items,
    systemWithTools as AnthropicMessagesRequest["system"],
  );

  const trafficMessages: TrafficMessage[] = [];
  if (cleanSystem) {
    const sys =
      typeof cleanSystem === "string"
        ? cleanSystem
        : (cleanSystem as Array<{ type?: string; text?: string }>)
            .filter((p) => p.type === "text")
            .map((p) => p.text ?? "")
            .join("\n");
    if (sys.trim())
      trafficMessages.push({ role: "system", content: sys.trim() });
  }
  for (const m of cleanMessages) {
    const text =
      typeof m.content === "string"
        ? m.content
        : (m.content as Array<{ type?: string; text?: string }>)
            .filter((p) => p.type === "text")
            .map((p) => p.text ?? "")
            .join("");
    if (text) trafficMessages.push({ role: m.role, content: text });
  }
  logTrafficRequest(
    config.verbose,
    config.verboseFull,
    model ?? cursorModel,
    trafficMessages,
    !!body.stream,
  );

  if (config.useAcp && submittedToolOutputs.length > 0) {
    const record = ctx.toolSessions.findByCallIds(
      "anthropic",
      ownerKey,
      submittedToolOutputs.map((output) => output.callId),
    );
    if (!record) {
      json(res, 409, {
        error: {
          type: "invalid_request_error",
          message:
            "Tool session is missing or expired; restart the conversation",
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
      const result = await writeStructuredAnthropicTurn({
        res,
        body,
        stream: !!body.stream,
        id: msgId,
        model: displayModel,
        promptLength: prompt.length,
        usageLogPath: config.sessionsLogPath,
        usagePathname: pathname,
        run: (listener) =>
          ctx.toolSessions.resume(record, submittedToolOutputs, listener),
      });
      reportRequestSuccess(configDir, Date.now() - startedAt);
      logTrafficResponse(
        config.verbose,
        config.verboseFull,
        model ?? cursorModel,
        result.text,
        !!body.stream,
      );
    } catch (error) {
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
        json(res, failure.status, anthropicErrorBody(failure));
      } else if (!res.writableEnded) {
        writeAnthropicEvent(res, "error", anthropicErrorBody(failure));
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
    );
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Invalid mode";
    json(res, 400, {
      error: {
        type: "invalid_request_error",
        message: msg,
        code: "invalid_mode",
      },
    });
    return;
  }

  if (claudeRoute && !getProvider("claude").modes.includes(mode)) {
    const error = new UnsupportedModeError(getProvider("claude").label, mode);
    json(res, 400, {
      error: {
        message: error.message,
        code: error.code,
        type: "invalid_request_error",
      },
    });
    return;
  }

  const effectiveChatOnly =
    mode === "ask"
      ? config.chatOnlyWorkspace
      : config.chatOnlyWorkspaceExplicit && config.chatOnlyWorkspace;

  const headerWs = req.headers["x-cursor-workspace"];
  let workspaceDir: string;
  let tempDir: string | undefined;
  try {
    const ws = await resolveAgentWorkspace(config, {
      headerWs,
      chatOnly: effectiveChatOnly,
      fromWebChat: false,
    });
    workspaceDir = ws.workspaceDir;
    tempDir = ws.tempDir;
  } catch (e) {
    // Anything else is the proxy's fault: the request listener answers it
    // as a safe 500 and logs the detail.
    if (!(e instanceof WorkspaceError)) throw e;
    json(res, 400, anthropicErrorBody({
      status: 400,
      code: "invalid_workspace",
      message: e instanceof Error ? e.message : "Invalid workspace",
    }));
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
    json(res, 500, anthropicErrorBody({
      status: 500,
      code: "windows_cmdline_limit",
      message: fit.error,
    }));
    return;
  }
  if (fit.truncated) {
    warnPromptTruncated(fit.originalLength, fit.finalPromptLength);
  }
  // When the prompt is delivered via stdin (or ACP), keep it OUT of argv,
  // otherwise a long prompt still blows past the kernel ARG_MAX (spawn E2BIG
  // on Linux). fit.args appends the full prompt for the argv path only.
  const viaStdin = sendsPromptOnStdin(config, agentPrompt);
  const cmdArgs = viaStdin ? fixedArgs : fit.args;

  const truncatedHeaders = fit.truncated
    ? { "X-Cursor-Proxy-Prompt-Truncated": "true" }
    : undefined;

  const promptForAgent = viaStdin ? agentPrompt : undefined;

  const picked = pickV1Account(claudeRoute ? "claude" : "cursor");
  if (!picked) {
    writeAccountBusy(res);
    return;
  }
  const { configDir } = picked;

  if (structuredToolStart) {
    logAccountAssigned(configDir);
    reportRequestStart(configDir);
    const startedAt = Date.now();
    const abortController = new AbortController();
    abortOnClientDisconnect(res, abortController);
    let record: ToolSessionRecord | undefined;
    try {
      const session = await startAgentToolSession({
        config,
        workspaceDir,
        effectiveChatOnly,
        cmdArgs,
        prompt: agentPrompt,
        mediaBlocks,
        tools: selectedTools,
        tempDir,
        configDir,
        signal: abortController.signal,
        modelDisplayName: modelCatalogName,
        requireToolCall,
        maxParallelToolCalls,
      });
      record = ctx.toolSessions.createRecord({
        api: "anthropic",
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
      const result = await writeStructuredAnthropicTurn({
        res,
        body,
        stream: !!body.stream,
        id: msgId,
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
      logTrafficResponse(
        config.verbose,
        config.verboseFull,
        model ?? cursorModel,
        result.text,
        !!body.stream,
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
        json(res, failure.status, anthropicErrorBody(failure));
      } else if (!res.writableEnded) {
        writeAnthropicEvent(res, "error", anthropicErrorBody(failure));
        res.end();
      }
    } finally {
      reportRequestEnd(configDir);
      logAccountStats(config.verbose, getAccountStats());
    }
    return;
  }

  if (body.stream) {
    writeSseHeaders(res, truncatedHeaders);
    const stopKeepalive = startSseKeepalive(res);
    res.on("error", () => {
      /* client disconnected mid-stream */
    });

    let blockOpen = false;
    const openBlock = () => {
      if (blockOpen) return;
      blockOpen = true;
      writeAnthropicEvent(res, "content_block_start", {
        index: 0,
        content_block: { type: "text", text: "" },
      });
    };

    writeAnthropicEvent(res, "message_start", {
      message: {
        id: msgId,
        type: "message",
        role: "assistant",
        model: displayModel ?? cursorModel,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: Math.max(1, Math.round(agentPrompt.length / 4)),
          output_tokens: 0,
        },
      },
    });

    logAccountAssigned(configDir);
    reportRequestStart(configDir);
    const streamStart = Date.now();

    const abortController = new AbortController();
    abortOnClientDisconnect(res, abortController);
    const account = configDir ? path.basename(configDir) : "default";

    const holdback = new PlanLimitHoldback();
    let accumulated = "";
    let settled = false;
    const writeError = (failure: AgentFailure) => {
      if (settled) return;
      settled = true;
      stopKeepalive();
      if (!res.writableEnded && !res.destroyed) {
        writeAnthropicEvent(res, "error", anthropicErrorBody(failure));
      }
    };
    const writeCompletion = () => {
      if (settled) return;
      settled = true;
      stopKeepalive();
      const held = holdback.release();
      if (held) {
        openBlock();
        writeAnthropicEvent(res, "content_block_delta", {
          index: 0,
          delta: { type: "text_delta", text: held },
        });
      }
      const normalized = normalizeAssistantReplyText(accumulated);
      logTrafficResponse(
        config.verbose,
        config.verboseFull,
        model ?? cursorModel,
        normalized,
        true,
      );
      recordProxyUsage(
        config.sessionsLogPath,
        pathname,
        displayModel ?? cursorModel,
        Math.max(1, Math.round(agentPrompt.length / 4)),
        Math.max(1, Math.round(normalized.length / 4)),
      );
      openBlock();
      writeAnthropicEvent(res, "content_block_stop", { index: 0 });
      writeAnthropicEvent(res, "message_delta", {
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: {
          output_tokens: Math.max(1, Math.round(normalized.length / 4)),
        },
      });
      writeAnthropicEvent(res, "message_stop", {});
    };
    const pushHeldText = createGuardedAssistantTextEmitter((text) => {
      accumulated += text;
      const shown = holdback.push(text);
      if (shown) {
        openBlock();
        writeAnthropicEvent(res, "content_block_delta", {
          index: 0,
          delta: { type: "text_delta", text: shown },
        });
      }
    });

    const handleRun = (code: number, stderrOut: string) => {
      stopKeepalive();
      const latencyMs = Date.now() - streamStart;
      reportRequestEnd(configDir);

      if (stderrOut && isRateLimited(stderrOut)) {
        reportRateLimit(configDir, 60000);
      }
      if (abortController.signal.aborted) {
        /* client disconnected — do not count as success or failure */
        logAccountStats(config.verbose, getAccountStats());
        if (!res.writableEnded) res.end();
        return;
      }
      const text = normalizeAssistantReplyText(accumulated);
      if (
        hitPlanLimit({ text, failed: code !== 0, diagnostics: [stderrOut] })
      ) {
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
        writeError(PLAN_LIMIT_FAILURE);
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
        writeError(agentExitFailure(publicMsg));
        logAccountStats(config.verbose, getAccountStats());
        if (!res.writableEnded) res.end();
        return;
      }
      reportRequestSuccess(configDir, latencyMs);
      writeCompletion();
      logAccountStats(config.verbose, getAccountStats());
      if (!res.writableEnded) res.end();
    };

    const handleStartError = (err: unknown) => {
      stopKeepalive();
      reportRequestEnd(configDir);
      if (!abortController.signal.aborted) {
        reportRequestError(configDir, Date.now() - streamStart);
        logTurnError(
          { config, method, pathname, remoteAddress },
          AGENT_START_FAILURE,
          err,
        );
        writeError(AGENT_START_FAILURE);
      }
      logAccountStats(config.verbose, getAccountStats());
      if (!res.writableEnded) res.end();
    };

    if (config.useAcp || Array.isArray(promptForAgent)) {
      runAgentStream(
        config,
        workspaceDir,
        effectiveChatOnly,
        cmdArgs,
        pushHeldText,
        tempDir,
        promptForAgent,
        configDir,
        abortController.signal,
        modelCatalogName,
        mediaBlocks,
      )
        .then(({ code, stderr }) => handleRun(code, stderr))
        .catch(handleStartError);
      return;
    }

    const parseLine = createStreamParser(pushHeldText, () => {
      // The CLI's result line: the answer is done. The plan-limit reply is
      // held back until this line rules it in or out.
      if (holdback.heldReply) {
        writeError(PLAN_LIMIT_FAILURE);
        return;
      }
      writeCompletion();
    });

    runAgentStream(
      config,
      workspaceDir,
      effectiveChatOnly,
      cmdArgs,
      parseLine,
      tempDir,
      promptForAgent,
      configDir,
      abortController.signal,
      modelCatalogName,
      mediaBlocks,
    )
      .then(({ code, stderr }) => handleRun(code, stderr))
      .catch(handleStartError);
    return;
  }

  logAccountAssigned(configDir);
  reportRequestStart(configDir);
  const syncStart = Date.now();

  const abortController = new AbortController();
  abortOnClientDisconnect(res, abortController);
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
    json(res, AGENT_START_FAILURE.status, anthropicErrorBody(AGENT_START_FAILURE));
    return;
  }
  const result = out!;

  if (result.stderr && isRateLimited(result.stderr)) {
    reportRateLimit(configDir, 60000);
  }

  const content = normalizeAssistantReplyText(result.stdout.trim());
  if (
    hitPlanLimit({
      text: content,
      failed: result.code !== 0,
      diagnostics: [result.stderr, result.error],
    })
  ) {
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
    json(res, PLAN_LIMIT_FAILURE.status, anthropicErrorBody(PLAN_LIMIT_FAILURE));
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
    json(res, 500, anthropicErrorBody(agentExitFailure(errMsg)));
    return;
  }

  reportRequestSuccess(configDir, syncLatency);
  logTrafficResponse(config.verbose, config.verboseFull, model ?? cursorModel, content, false);
  logAccountStats(config.verbose, getAccountStats());
  const inTok = Math.max(1, Math.round(agentPrompt.length / 4));
  const outTok = Math.max(1, Math.round(content.length / 4));
  recordProxyUsage(
    config.sessionsLogPath,
    pathname,
    displayModel ?? cursorModel,
    inTok,
    outTok,
  );
  json(
    res,
    200,
    {
      id: msgId,
      type: "message",
      role: "assistant",
      content: [{ type: "text", text: content }],
      model: displayModel ?? cursorModel,
      stop_reason: "end_turn",
      usage: {
        input_tokens: inTok,
        output_tokens: outTok,
      },
    },
    truncatedHeaders,
  );
}
