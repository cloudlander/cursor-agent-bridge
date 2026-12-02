import { beforeEach, describe, expect, it, vi } from "vitest";

import { claudeModelRejection, routeV1Model } from "./v1-model-route.js";

const claudeDirs: string[] = [];
vi.mock("./account-pool.js", () => ({
  listAccountConfigDirs: (provider: string) =>
    provider === "claude" ? claudeDirs : [],
}));

beforeEach(() => {
  claudeDirs.length = 0;
});

describe("routeV1Model", () => {
  it("keeps plain and Anthropic-style ids on Cursor", () => {
    expect(routeV1Model("auto")).toEqual({ ok: true, provider: "cursor", model: "auto" });
    expect(routeV1Model("claude-opus-4-6")).toMatchObject({ provider: "cursor" });
    expect(routeV1Model(undefined)).toMatchObject({ provider: "cursor", model: undefined });
  });

  it("sends claude/ ids to a Claude account and strips the prefix", () => {
    claudeDirs.push("/accounts/claude-a");
    expect(routeV1Model("claude/sonnet")).toEqual({
      ok: true,
      provider: "claude",
      model: "sonnet",
      catalogConfigDir: "/accounts/claude-a",
    });
    expect(routeV1Model("Claude/Opus-high")).toMatchObject({ model: "Opus-high" });
    expect(routeV1Model("claude/")).toMatchObject({ model: "default" });
  });

  it("fails clearly when no Claude account exists", () => {
    expect(routeV1Model("claude/sonnet")).toMatchObject({
      ok: false,
      status: 400,
      code: "no_claude_account",
    });
  });
});

describe("claudeModelRejection", () => {
  const decision = (fallbackUsed: boolean) => ({
    final: "x",
    requestedWasDefault: false,
    validated: true,
    fallbackUsed,
  });

  it("rejects a Claude model that fell back to another one", () => {
    claudeDirs.push("/accounts/claude-a");
    const route = routeV1Model("claude/nope");
    expect(claudeModelRejection(route, decision(true))).toMatchObject({
      status: 400,
      code: "model_not_found",
    });
    expect(claudeModelRejection(route, decision(false))).toBeUndefined();
  });

  it("leaves Cursor fallbacks alone", () => {
    expect(claudeModelRejection(routeV1Model("auto"), decision(true))).toBeUndefined();
  });
});
