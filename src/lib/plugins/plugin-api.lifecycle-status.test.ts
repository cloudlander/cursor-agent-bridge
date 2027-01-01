import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import type { BridgeConfig } from "../config.js";
import { handlePluginApi } from "./plugin-api.js";
import { setPluginDeployStatus, clearPluginDeployStatus } from "./deploy-status.js";

describe("GET /api/plugins/lifecycle-status", () => {
  let server: http.Server | undefined;

  afterEach(() => {
    server?.close();
    server = undefined;
    clearPluginDeployStatus("mp/demo");
  });

  async function get(): Promise<{ status: number; body: Record<string, unknown> }> {
    server = http.createServer((req, res) => {
      void handlePluginApi(req, res, {} as BridgeConfig);
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/api/plugins/lifecycle-status`);
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  it("returns in-memory deploy statuses without reading the registry", async () => {
    setPluginDeployStatus("mp/demo", {
      state: "deploying",
      step: "config",
      mcpKeys: ["plugin-demo-srv"],
      startedAt: Date.now(),
    });
    const r = await get();
    expect(r.status).toBe(200);
    expect(r.body.anyBusy).toBe(true);
    const statuses = r.body.statuses as Record<string, { state: string }>;
    expect(statuses["mp/demo"]?.state).toBe("deploying");
  });

  it("reports anyBusy false when nothing is installing or deploying", async () => {
    setPluginDeployStatus("mp/demo", {
      state: "failed",
      mcpKeys: [],
      startedAt: Date.now(),
      error: "oops",
    });
    const r = await get();
    expect(r.body.anyBusy).toBe(false);
  });
});