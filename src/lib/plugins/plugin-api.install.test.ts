import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { BridgeConfig } from "../config.js";
import { handlePluginApi } from "./plugin-api.js";
import { ApiError } from "./store.js";

const install = vi.hoisted(() => vi.fn());

vi.mock("./manager.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./manager.js")>();
  return {
    ...actual,
    installPlugin: install,
    startPluginsUiBackgroundInit: vi.fn(),
    waitForPluginsUiInitialized: vi.fn(async () => {}),
  };
});

describe("POST /api/plugins/install", () => {
  let server: http.Server | undefined;

  afterEach(() => {
    server?.close();
    server = undefined;
    install.mockReset();
  });

  async function post(body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
    server = http.createServer((req, res) => {
      void handlePluginApi(req, res, {} as BridgeConfig);
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/api/plugins/install`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  it("returns the structured already_installed body", async () => {
    install.mockRejectedValue(
      new ApiError(409, "plugin already installed", {
        code: "already_installed",
        instances: [{ id: "mp/shs", name: "shs", mcpKeys: ["plugin-shs-history"] }],
        suggestedName: "shs-2",
      }),
    );
    const r = await post({ marketplaceId: "mp", name: "shs" });
    expect(r.status).toBe(409);
    expect(r.body).toEqual({
      error: "plugin already installed",
      code: "already_installed",
      instances: [{ id: "mp/shs", name: "shs", mcpKeys: ["plugin-shs-history"] }],
      suggestedName: "shs-2",
    });
    expect(install).toHaveBeenCalledWith(expect.anything(), "mp", "shs", { background: true });
  });

  it("passes instanceName through", async () => {
    install.mockResolvedValue({ id: "mp/shs-prod", name: "shs-prod", config: {} });
    const r = await post({ marketplaceId: "mp", name: "shs", instanceName: " shs-prod " });
    expect(r.status).toBe(201);
    expect(install).toHaveBeenCalledWith(expect.anything(), "mp", "shs", {
      instanceName: "shs-prod",
      background: true,
    });
  });
});
