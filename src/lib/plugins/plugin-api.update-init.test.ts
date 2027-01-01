import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { BridgeConfig } from "../config.js";
import { handlePluginApi } from "./plugin-api.js";

const initGate = vi.hoisted(() => {
  let release: (() => void) | undefined;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { ready, release: () => release?.() };
});

const updatePlugin = vi.hoisted(() => vi.fn());

vi.mock("./manager.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./manager.js")>();
  return {
    ...actual,
    updatePlugin,
    startPluginsUiBackgroundInit: vi.fn(),
    waitForPluginsUiInitialized: vi.fn(async () => {
      await initGate.ready;
    }),
  };
});

describe("POST installed plugin update", () => {
  let server: http.Server | undefined;

  afterEach(async () => {
    initGate.release();
    if (server) {
      await new Promise((r) => server!.close(r));
      server = undefined;
    }
    updatePlugin.mockReset();
  });

  it("does not wait for registry init before returning", async () => {
    updatePlugin.mockResolvedValue({
      id: "mp/shs",
      name: "shs",
      marketplaceId: "mp",
      enabled: true,
    });
    server = http.createServer((req, res) => {
      void handlePluginApi(req, res, {} as BridgeConfig);
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;

    const pending = fetch(`http://127.0.0.1:${port}/api/plugins/installed/mp%2Fshs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "update" }),
    });
    await new Promise((r) => setTimeout(r, 40));
    initGate.release();
    const res = await pending;
    expect(res.status).toBe(200);
    expect(updatePlugin).toHaveBeenCalledWith(expect.anything(), "mp/shs", { background: true });
  });
});