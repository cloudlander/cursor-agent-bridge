import { beforeEach, describe, expect, it, vi } from "vitest";

const listCursorCliModels = vi.hoisted(() => vi.fn());
const listAccountConfigDirs = vi.hoisted(() => vi.fn());
const providerForConfigDir = vi.hoisted(() => vi.fn());
const fetchAcpSessionCatalog = vi.hoisted(() => vi.fn());

vi.mock("../cursor-cli.js", () => ({ listCursorCliModels }));
vi.mock("../account-pool.js", () => ({ listAccountConfigDirs }));
vi.mock("../providers/registry.js", () => ({ providerForConfigDir }));
vi.mock("../acp-model-catalog.js", () => ({
  fetchAcpSessionCatalog,
  filterCliModelsForAcpCatalog: (m: unknown) => m,
  getCachedAcpAvailableModels: vi.fn(),
}));

import type { BridgeConfig } from "../config.js";
import { createModelCacheRef, handleModels } from "./models.js";

const config = { agentBin: "agent", workspace: "/ws" } as unknown as BridgeConfig;

function fakeRes() {
  const out: { status?: number; body?: any } = {};
  const res = {
    writeHead(status: number) {
      out.status = status;
    },
    end(chunk?: string) {
      out.body = chunk ? JSON.parse(chunk) : undefined;
    },
  };
  return { res: res as any, out };
}

beforeEach(() => {
  vi.resetAllMocks();
  providerForConfigDir.mockImplementation((dir?: string) =>
    dir?.includes("claude")
      ? { id: "claude", modes: ["agent", "plan"] }
      : { id: "cursor", modes: ["agent", "plan", "ask"] },
  );
  listAccountConfigDirs.mockImplementation((p: string) =>
    p === "claude" ? ["/acc/claude-a", "/acc/claude-b"] : ["/acc/cursor-a", "/acc/cursor-b"],
  );
  listCursorCliModels.mockResolvedValue([{ id: "auto", name: "Auto" }]);
  fetchAcpSessionCatalog.mockResolvedValue({
    models: [{ modelId: "sonnet", name: "Sonnet" }],
    choices: [],
  });
});

describe("GET /v1/models account selection", () => {
  it("lists Cursor models through the first enabled Cursor account, not the global CLI", async () => {
    const { res, out } = fakeRes();
    await handleModels(res, {
      config,
      modelCacheRef: createModelCacheRef(),
      includeClaude: true,
    });
    expect(listCursorCliModels).toHaveBeenCalledTimes(1);
    expect(listCursorCliModels.mock.calls[0][0].configDir).toMatch(/cursor-a$/);
    expect(out.body.data.map((m: any) => m.id)).toContain("auto");
  });

  it("lists claude/<id> rows from the first enabled Claude account", async () => {
    const { res, out } = fakeRes();
    await handleModels(res, {
      config,
      modelCacheRef: createModelCacheRef(),
      includeClaude: true,
    });
    expect(fetchAcpSessionCatalog.mock.calls[0][2]).toBe("/acc/claude-a");
    expect(out.body.data.map((m: any) => m.id)).toContain("claude/sonnet");
  });

  it("still lists Claude models when the Cursor catalog fails", async () => {
    listCursorCliModels.mockRejectedValue(new Error("not logged in"));
    const { res, out } = fakeRes();
    await handleModels(res, {
      config,
      modelCacheRef: createModelCacheRef(),
      includeClaude: true,
    });
    expect(out.status).toBe(200);
    expect(out.body.data.map((m: any) => m.id)).toEqual(["claude/sonnet"]);
  });

  it("falls back to the global CLI only when no Cursor account is enabled", async () => {
    listAccountConfigDirs.mockImplementation((p: string) =>
      p === "claude" ? [] : [],
    );
    const { res } = fakeRes();
    await handleModels(res, {
      config,
      modelCacheRef: createModelCacheRef(),
      includeClaude: true,
    });
    expect(listCursorCliModels.mock.calls[0][0].configDir).toBeUndefined();
  });
});
