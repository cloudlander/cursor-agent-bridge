import { planAcpModelSelection } from "./acp-model.js";
import {
  UnsupportedReasoningEffortError,
  type ModelResolutionDecision,
} from "./model-map.js";

const EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);

/**
 * Pick the Claude Code model for a request. Same inputs as
 * `resolveModelForExecution`, but a Claude catalog lists bare ids (`sonnet`);
 * effort and fast ride on the id (`sonnet-high-fast`) and the ACP layer
 * applies them as session options, so the suffixed id is kept.
 */
export function resolveClaudeModel(args: {
  requested: string | undefined;
  defaultModel?: string;
  availableCursorIds: string[];
  reasoningEffort?: string;
}): ModelResolutionDecision {
  const requested = args.requested?.trim();
  if (!requested || requested.toLowerCase() === "default") {
    return {
      requested,
      mapped: "default",
      final: "default",
      requestedWasDefault: true,
      validated: true,
      fallbackUsed: false,
    };
  }

  let candidate = requested;
  const effort = args.reasoningEffort?.trim().toLowerCase();
  if (effort) {
    if (!EFFORTS.has(effort)) {
      throw new UnsupportedReasoningEffortError(requested, args.reasoningEffort ?? effort);
    }
    const fast = /-fast$/i.test(requested);
    const core = fast ? requested.slice(0, -5) : requested;
    const hasEffort = [...EFFORTS].some((e) => core.toLowerCase().endsWith(`-${e}`));
    if (!hasEffort) candidate = `${core}-${effort}${fast ? "-fast" : ""}`;
  }

  const catalog = args.availableCursorIds.map((id) => ({ modelId: id, name: id }));
  if (!catalog.length) {
    return {
      requested,
      mapped: candidate,
      final: candidate,
      requestedWasDefault: false,
      validated: false,
      fallbackUsed: false,
      fallbackReason: "catalog_unavailable",
    };
  }
  const plan = planAcpModelSelection(candidate, catalog);
  if (plan.action === "set" || plan.action === "passthrough") {
    return {
      requested,
      mapped: candidate,
      final: candidate,
      requestedWasDefault: false,
      validated: true,
      fallbackUsed: false,
    };
  }
  return {
    requested,
    mapped: candidate,
    final: "default",
    requestedWasDefault: false,
    validated: true,
    fallbackUsed: true,
    fallbackReason: "mapped_model_unavailable",
  };
}
