import { describe, expect, it } from "vitest";

import { resolveClaudeModel } from "./claude-model.js";
import { UnsupportedReasoningEffortError } from "./model-map.js";

const ids = ["default", "opus", "sonnet", "haiku"];
const resolve = (requested: string | undefined, reasoningEffort?: string) =>
  resolveClaudeModel({ requested, availableCursorIds: ids, reasoningEffort });

describe("resolveClaudeModel", () => {
  it("passes catalog ids and default through", () => {
    expect(resolve("sonnet")).toMatchObject({ final: "sonnet", fallbackUsed: false });
    expect(resolve("default")).toMatchObject({ final: "default", requestedWasDefault: true });
    expect(resolve(undefined)).toMatchObject({ final: "default" });
  });

  it("keeps effort and fast suffixes for the ACP layer", () => {
    expect(resolve("sonnet-high-fast")).toMatchObject({
      final: "sonnet-high-fast",
      fallbackUsed: false,
    });
  });

  it("turns reasoning_effort into a suffix, before -fast", () => {
    expect(resolve("opus", "high").final).toBe("opus-high");
    expect(resolve("opus-fast", "max").final).toBe("opus-max-fast");
    expect(resolve("opus-low", "high").final).toBe("opus-low");
    expect(() => resolve("opus", "extreme")).toThrow(UnsupportedReasoningEffortError);
  });

  it("falls back to default for an id the catalog lacks", () => {
    expect(resolve("gpt-5")).toMatchObject({
      final: "default",
      fallbackUsed: true,
      fallbackReason: "mapped_model_unavailable",
    });
  });

  it("trusts the request when no catalog is available", () => {
    expect(
      resolveClaudeModel({ requested: "sonnet", availableCursorIds: [] }),
    ).toMatchObject({ final: "sonnet", validated: false });
  });
});
