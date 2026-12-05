import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  claudeModelRejection,
  pickV1Account,
  routeV1Model,
  writeAccountBusy,
} from "./v1-model-route.js";

const claudeDirs: string[] = [];
const pool = { next: undefined as string | undefined, busy: false };
vi.mock("./account-pool.js", () => ({
  listAccountConfigDirs: (provider: string) =>
    provider === "claude" ? claudeDirs : [],
  getNextAccountConfigDir: () => pool.next,
  isProviderBusy: () => pool.busy,
}));

beforeEach(() => {
  claudeDirs.length = 0;
  pool.next = undefined;
  pool.busy = false;
});

describe("pickV1Account", () => {
  it("returns the rotated account", () => {
    pool.next = "/accounts/a";
    expect(pickV1Account("cursor")).toEqual({ configDir: "/accounts/a" });
  });

  it("falls back to the default login when there is no pool", () => {
    expect(pickV1Account("cursor")).toEqual({ configDir: undefined });
  });

  it("signals busy when every account is at its limit", () => {
    pool.busy = true;
    expect(pickV1Account("claude")).toBeUndefined();
  });

  it("writes 429 account_busy with Retry-After", () => {
    const res = { writeHead: vi.fn(), end: vi.fn() };
    writeAccountBusy(res as never);
    expect(res.writeHead).toHaveBeenCalledWith(
      429,
      expect.objectContaining({ "Retry-After": "5" }),
    );
    expect(JSON.parse(res.end.mock.calls[0][0])).toMatchObject({
      error: { code: "account_busy", type: "rate_limit_error" },
    });
  });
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
