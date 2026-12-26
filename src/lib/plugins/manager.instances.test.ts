import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { BridgeConfig } from "../config.js";
import {
  installPlugin,
  patchPluginConfig,
  searchCatalog,
  uninstallPlugin,
  updatePlugin,
} from "./manager.js";
import { ApiError, readRegistry, writeRegistry } from "./store.js";

describe("plugin instances", () => {
  let tmp: string;
  let config: BridgeConfig;
  const prevEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-instances-"));
    for (const k of ["HOME", "CURSOR_BRIDGE_PLUGINS_DIR"]) prevEnv[k] = process.env[k];
    process.env.HOME = tmp;
    process.env.CURSOR_BRIDGE_PLUGINS_DIR = path.join(tmp, "state");
    config = {
      configDirs: [],
      sessionsLogPath: path.join(tmp, "sessions.log"),
      workspace: tmp,
    } as unknown as BridgeConfig;

    const mp = path.join(tmp, "mp");
    fs.mkdirSync(path.join(mp, ".cursor-plugin"), { recursive: true });
    fs.writeFileSync(
      path.join(mp, ".cursor-plugin", "marketplace.json"),
      JSON.stringify({
        plugins: [
          { name: "shs", source: "plugins/shs" },
          { name: "plain", source: "plugins/plain" },
          { name: "other", source: "plugins/shs" },
        ],
      }),
    );
    const shs = path.join(mp, "plugins", "shs");
    fs.mkdirSync(path.join(shs, "skills", "shs-help"), { recursive: true });
    fs.writeFileSync(path.join(shs, "skills", "shs-help", "SKILL.md"), "---\nname: shs-help\n---\nhi");
    fs.writeFileSync(
      path.join(shs, ".mcp.json"),
      JSON.stringify({ mcpServers: { history: { command: "node", args: ["x.js"] } } }),
    );
    fs.mkdirSync(path.join(mp, "plugins", "plain"), { recursive: true });
    fs.writeFileSync(path.join(mp, "plugins", "plain", "hello.txt"), "hi");

    const reg = readRegistry(config);
    reg.marketplaces.push({ id: "mp", name: "mp", url: mp, addedAt: "" });
    writeRegistry(config, reg);
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  async function apiError(p: Promise<unknown>): Promise<ApiError> {
    try {
      await p;
    } catch (e) {
      if (e instanceof ApiError) return e;
      throw e;
    }
    throw new Error("expected ApiError");
  }

  it("answers a duplicate install with 409, existing MCP keys and a suggested name", async () => {
    await installPlugin(config, "mp", "shs");
    const err = await apiError(installPlugin(config, "mp", "shs"));
    expect(err.status).toBe(409);
    expect(err.extra).toMatchObject({
      code: "already_installed",
      suggestedName: "shs-2",
      instances: [{ id: "mp/shs", name: "shs", mcpKeys: ["plugin-shs-history"] }],
    });
  });

  it("installs an instance with its own MCP key, config and no skills", async () => {
    const base = await installPlugin(config, "mp", "shs");
    expect(base.deployed?.skills).toEqual(["shs-help"]);

    const inst = await installPlugin(config, "mp", "shs", { instanceName: "shs-prod" });
    expect(inst.id).toBe("mp/shs-prod");
    expect(inst.baseName).toBe("shs");
    expect(inst.deployed?.mcpServers).toEqual(["plugin-shs-prod-history"]);
    expect(inst.deployed?.skills).toEqual([]);

    await patchPluginConfig(config, inst.id, {
      env: {},
      headers: {},
      servers: { history: { env: { SHS_URL: "http://prod:18080" } } },
    });
    const reg = readRegistry(config);
    expect(reg.plugins.find((p) => p.id === "mp/shs")?.config.servers).toEqual({});

    const mcp = JSON.parse(
      fs.readFileSync(path.join(tmp, ".cursor", "mcp.json"), "utf8"),
    ).mcpServers;
    expect(Object.keys(mcp).sort()).toEqual(["plugin-shs-history", "plugin-shs-prod-history"]);
    expect(mcp["plugin-shs-prod-history"].env.SHS_URL).toBe("http://prod:18080");
    expect(mcp["plugin-shs-history"].env).toBeUndefined();

    const sug = await apiError(installPlugin(config, "mp", "shs"));
    expect((sug.extra as { suggestedName: string }).suggestedName).toBe("shs-2");
    expect((sug.extra as { instances: unknown[] }).instances).toHaveLength(2);
  });

  it("rejects used or invalid instance names", async () => {
    await installPlugin(config, "mp", "shs");
    await installPlugin(config, "mp", "shs", { instanceName: "shs-a" });
    const taken = await apiError(installPlugin(config, "mp", "shs", { instanceName: "shs-a" }));
    expect(taken.status).toBe(409);
    expect(taken.extra).toMatchObject({ code: "name_taken" });
    expect((await apiError(installPlugin(config, "mp", "shs", { instanceName: "shs" }))).status).toBe(409);
    expect((await apiError(installPlugin(config, "mp", "shs", { instanceName: "a/b" }))).status).toBe(400);
    expect((await apiError(installPlugin(config, "mp", "shs", { instanceName: "../x" }))).status).toBe(400);
  });

  it("rejects an instance whose MCP key collides with a plugin in another marketplace", async () => {
    const reg = readRegistry(config);
    reg.marketplaces.push({ id: "mp2", name: "mp2", url: path.join(tmp, "mp"), addedAt: "" });
    writeRegistry(config, reg);
    // mp/shs deploys plugin-shs-history; an mp2 instance named "shs" would deploy the same key.
    await installPlugin(config, "mp", "shs");
    const err = await apiError(installPlugin(config, "mp2", "other", { instanceName: "shs" }));
    expect(err.status).toBe(409);
    expect(err.extra).toMatchObject({ code: "name_taken" });
    expect(readRegistry(config).plugins.map((p) => p.id)).toEqual(["mp/shs"]);
  });

  it("refuses instances of plugins without MCP servers", async () => {
    await installPlugin(config, "mp", "plain");
    const err = await apiError(installPlugin(config, "mp", "plain", { instanceName: "plain-2" }));
    expect(err.status).toBe(400);
  });

  it("uninstalls one instance without touching the other and does not block CLI sync", async () => {
    await installPlugin(config, "mp", "shs");
    await installPlugin(config, "mp", "shs", { instanceName: "shs-prod" });
    await uninstallPlugin(config, "mp/shs-prod");

    const reg = readRegistry(config);
    expect(reg.plugins.map((p) => p.id)).toEqual(["mp/shs"]);
    expect(reg.cliSyncBlocked ?? []).not.toContain("mp/shs-prod");
    const mcp = JSON.parse(
      fs.readFileSync(path.join(tmp, ".cursor", "mcp.json"), "utf8"),
    ).mcpServers;
    expect(Object.keys(mcp)).toEqual(["plugin-shs-history"]);
  });

  it("updates an instance from its base catalog entry", async () => {
    await installPlugin(config, "mp", "shs", { instanceName: "shs-prod" });
    const updated = await updatePlugin(config, "mp/shs-prod");
    expect(updated.id).toBe("mp/shs-prod");
    expect(updated.deployed?.mcpServers).toEqual(["plugin-shs-prod-history"]);
  });

  it("lists instances on the catalog row without marking the base installed", async () => {
    await installPlugin(config, "mp", "shs", { instanceName: "shs-prod" });
    const r = await searchCatalog(config, { marketplaceId: "mp", pageSize: 50 });
    const row = r.plugins.find((p) => p.name === "shs");
    expect(row?.installed).toBe(false);
    expect(row?.instances).toEqual([{ id: "mp/shs-prod", name: "shs-prod" }]);
  });
});
