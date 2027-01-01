import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { BridgeConfig } from "../config.js";
import { getPluginDeployStatus } from "./deploy-status.js";
import { installPlugin } from "./manager.js";
import * as marketplace from "./marketplace.js";
import { readRegistry, writeRegistry } from "./store.js";

describe("background plugin install", () => {
  let tmp: string;
  let config: BridgeConfig;
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-bg-install-"));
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
      JSON.stringify({ plugins: [{ name: "shs", source: "plugins/shs" }] }),
    );
    const shs = path.join(mp, "plugins", "shs");
    fs.mkdirSync(shs, { recursive: true });
    fs.writeFileSync(
      path.join(shs, ".mcp.json"),
      JSON.stringify({ mcpServers: { history: { command: "node", args: ["x.js"] } } }),
    );
    const reg = readRegistry(config);
    reg.marketplaces.push({ id: "mp", name: "mp", url: mp, addedAt: "" });
    writeRegistry(config, reg);

    fetchSpy = vi.spyOn(marketplace, "fetchPluginSource").mockImplementation(async (_c, _m, source) => {
      await new Promise((r) => setTimeout(r, 120));
      const dir = path.join(tmp, "fetched", String(source).replace(/\//g, "_"));
      fs.mkdirSync(dir, { recursive: true });
      fs.cpSync(shs, dir, { recursive: true });
      return { dir, commit: "abc", cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
    });
  });

  afterEach(() => {
    fetchSpy.mockRestore();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("returns while source fetch is still running and shows Installing", async () => {
    const plugin = await installPlugin(config, "mp", "shs", { background: true });
    expect(plugin.deployed?.mcpServers).toEqual([]);
    expect(getPluginDeployStatus("mp/shs")).toMatchObject({ state: "installing", step: "fetch" });
    expect(fs.existsSync(path.join(tmp, "state", "installed", "mp__shs"))).toBe(false);

    const until = Date.now() + 5000;
    while (getPluginDeployStatus("mp/shs")?.state === "installing" && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const done = getPluginDeployStatus("mp/shs");
    expect(done?.state === "deployed" || done?.state === "deploying").toBe(true);
    expect(readRegistry(config).plugins[0].commit).toBe("abc");
  });
});