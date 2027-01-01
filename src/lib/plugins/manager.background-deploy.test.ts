import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { BridgeConfig } from "../config.js";
import { listMcpTools, summarizeTools } from "../tools-manager.js";
import { getPluginDeployStatus } from "./deploy-status.js";
import { installPlugin, patchPluginConfig, uninstallPlugin } from "./manager.js";
import { readRegistry, writeRegistry } from "./store.js";

async function waitFor(check: () => boolean, ms = 10_000): Promise<void> {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

function waitForPluginReady(id: string): Promise<void> {
  return waitFor(() => {
    const st = getPluginDeployStatus(id)?.state;
    return st !== "installing" && st !== "deploying";
  });
}

describe("background plugin deploy", () => {
  let tmp: string;
  let config: BridgeConfig;
  let shs: string;
  const prevEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-bg-deploy-"));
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
      JSON.stringify({ plugins: [{ name: "shs", source: "plugins/shs" }] }),
    );
    shs = path.join(mp, "plugins", "shs");
    fs.mkdirSync(shs, { recursive: true });
    fs.writeFileSync(
      path.join(shs, ".mcp.json"),
      JSON.stringify({ mcpServers: { history: { command: "node", args: ["x.js"] } } }),
    );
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

  it("returns before deploying, shows Deploying in Tools, then deploys and runs setup.sh", async () => {
    fs.writeFileSync(path.join(shs, "setup.sh"), 'sleep 0.3; echo "$SHS_URL" > "$HOME/setup-ran"\n');
    const plugin = await installPlugin(config, "mp", "shs", { background: true });
    expect(plugin.deployed?.mcpServers).toEqual([]);
    const early = getPluginDeployStatus("mp/shs");
    expect(early?.state === "installing" || early?.state === "deploying").toBe(true);

    await waitFor(() => {
      const st = getPluginDeployStatus("mp/shs");
      return st?.state === "deploying" || st?.state === "deployed";
    });
    expect(getPluginDeployStatus("mp/shs")?.mcpKeys).toEqual(["plugin-shs-history"]);

    const row = listMcpTools(config).find((m) => m.name === "plugin-shs-history");
    expect(row).toMatchObject({ status: "deploying", source: "plugin" });
    const summary = summarizeTools(listMcpTools(config));
    expect(summary.deploying).toEqual(["plugin-shs-history"]);
    expect(summary.unavailable).toEqual([]);
    expect(summary.overall).not.toBe("unavailable");

    await waitForPluginReady("mp/shs");
    expect(getPluginDeployStatus("mp/shs")?.state).toBe("deployed");
    expect(fs.existsSync(path.join(tmp, "setup-ran"))).toBe(true);
    expect(readRegistry(config).plugins[0].deployed?.mcpServers).toEqual(["plugin-shs-history"]);
    expect(listMcpTools(config).find((m) => m.name === "plugin-shs-history")?.status).not.toBe(
      "deploying",
    );
  });

  it("marks only a failed deploy as failure and retries after a config change", async () => {
    fs.writeFileSync(
      path.join(shs, "setup.sh"),
      '[ -n "$SHS_URL" ] || { echo "SHS_URL missing" >&2; exit 3; }\n',
    );
    await installPlugin(config, "mp", "shs", { background: true });
    await waitForPluginReady("mp/shs");
    const failed = getPluginDeployStatus("mp/shs");
    expect(failed?.state).toBe("failed");
    expect(failed?.error).toContain("exited with 3");
    expect(failed?.error).toContain("SHS_URL missing");
    const row = listMcpTools(config).find((m) => m.name === "plugin-shs-history");
    expect(row?.status).toBe("unavailable");
    expect(row?.statusDetail).toContain("Plugin deploy failed");

    await patchPluginConfig(config, "mp/shs", { env: { SHS_URL: "http://x" } });
    expect(getPluginDeployStatus("mp/shs")?.state).toBe("deploying");
    await waitForPluginReady("mp/shs");
    expect(getPluginDeployStatus("mp/shs")?.state).toBe("deployed");
  });

  it("forgets the status on uninstall", async () => {
    await installPlugin(config, "mp", "shs", { background: true });
    await waitForPluginReady("mp/shs");
    await uninstallPlugin(config, "mp/shs");
    expect(getPluginDeployStatus("mp/shs")).toBeUndefined();
  });

  it("keeps the synchronous deploy without the background flag", async () => {
    const plugin = await installPlugin(config, "mp", "shs");
    expect(plugin.deployed?.mcpServers).toEqual(["plugin-shs-history"]);
    expect(getPluginDeployStatus("mp/shs")).toBeUndefined();
  });
});
