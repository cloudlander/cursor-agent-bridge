import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { BridgeConfig } from "../config.js";
import { appsDirOf } from "../dynamic-apps.js";
import { clearPluginDeployStatus, getPluginDeployStatus } from "./deploy-status.js";
import * as deploy from "./deploy.js";
import { getInstalledPlugins, installPlugin, updatePlugin } from "./manager.js";
import * as marketplace from "./marketplace.js";
import { withRegistryLock } from "./store.js";
import type { CatalogEntry } from "./marketplace.js";
import { readRegistry, writeRegistry } from "./store.js";

describe("background plugin update", () => {
  let tmp: string;
  let config: BridgeConfig;
  let fetchSpy: ReturnType<typeof vi.spyOn>;
  let loadCatalogSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    clearPluginDeployStatus("mp/shs");
    clearPluginDeployStatus("mp/withapp");
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-bg-update-"));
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
      JSON.stringify({ plugins: [{ name: "shs", version: "2", source: "plugins/shs" }] }),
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

    await installPlugin(config, "mp", "shs", { skipDeploy: true });

    loadCatalogSpy = vi.spyOn(marketplace, "loadCatalog").mockImplementation(async (_c, _m, refresh) => {
      const base = {
        marketplaceId: "mp",
        keywords: [] as string[],
        source: { kind: "path" as const, path: "plugins/shs" },
      };
      const rows: CatalogEntry[] = refresh
        ? [{ ...base, name: "shs", version: "3", description: "new" }]
        : [{ ...base, name: "shs", version: "2", description: "" }];
      return rows;
    });

    fetchSpy = vi.spyOn(marketplace, "fetchPluginSource").mockImplementation(async (_c, _m, source) => {
      await new Promise((r) => setTimeout(r, 80));
      const dir = path.join(tmp, "fetched-update", String(source).replace(/\//g, "_"));
      fs.mkdirSync(dir, { recursive: true });
      fs.cpSync(shs, dir, { recursive: true });
      fs.writeFileSync(path.join(dir, ".version-marker"), "v3");
      return { dir, commit: "def", cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
    });
  });

  afterEach(() => {
    loadCatalogSpy?.mockRestore();
    fetchSpy?.mockRestore();
    clearPluginDeployStatus("mp/shs");
    clearPluginDeployStatus("mp/withapp");
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("does not hold the registry lock while plugin files are swapped", async () => {
    let releaseRm!: () => void;
    const rmGate = new Promise<void>((resolve) => {
      releaseRm = resolve;
    });
    const rmOrig = fs.promises.rm.bind(fs.promises);
    const rmSpy = vi.spyOn(fs.promises, "rm").mockImplementation(async (target, opts) => {
      if (String(target).includes("installed")) await rmGate;
      return rmOrig(target, opts);
    });

    void updatePlugin(config, "mp/shs", { background: true });
    const until = Date.now() + 8000;
    while (!rmSpy.mock.calls.length && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(rmSpy).toHaveBeenCalled();

    const t0 = Date.now();
    expect(getInstalledPlugins(config).length).toBe(1);
    expect(Date.now() - t0).toBeLessThan(100);

    const lockT0 = Date.now();
    const n = await withRegistryLock(() => 1);
    expect(n).toBe(1);
    expect(Date.now() - lockT0).toBeLessThan(200);
    releaseRm();
    const settleUntil = Date.now() + 8000;
    while (
      getPluginDeployStatus("mp/shs")?.state === "installing" ||
      getPluginDeployStatus("mp/shs")?.state === "deploying"
    ) {
      if (Date.now() > settleUntil) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    rmSpy.mockRestore();
  });

  it("does not hold the registry lock while deployInstalledPluginAsync runs", async () => {
    let releaseDeploy!: () => void;
    const deployGate = new Promise<void>((resolve) => {
      releaseDeploy = resolve;
    });
    const deploySpy = vi.spyOn(deploy, "deployInstalledPluginAsync").mockImplementation(async () => {
      await deployGate;
      return {
        skills: [],
        commands: [],
        agents: [],
        mcpServers: ["plugin-shs-history"],
        warnings: [],
      };
    });

    void updatePlugin(config, "mp/shs", { background: true });
    const until = Date.now() + 8000;
    while (getPluginDeployStatus("mp/shs")?.state !== "deploying" && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(getPluginDeployStatus("mp/shs")?.state).toBe("deploying");

    const t0 = Date.now();
    const n = await withRegistryLock(async () => 1);
    expect(n).toBe(1);
    expect(Date.now() - t0).toBeLessThan(200);
    releaseDeploy();
    deploySpy.mockRestore();
  });

  it("returns before fetch finishes and refreshes marketplace catalog", async () => {
    const plugin = await updatePlugin(config, "mp/shs", { background: true });
    expect(plugin.version).not.toBe("3");
    expect(getPluginDeployStatus("mp/shs")).toMatchObject({ state: "installing", step: "fetch" });
    expect(loadCatalogSpy).toHaveBeenCalledWith(expect.anything(), expect.anything(), true);

    const until = Date.now() + 8000;
    while (
      getPluginDeployStatus("mp/shs")?.state === "installing" ||
      getPluginDeployStatus("mp/shs")?.state === "deploying"
    ) {
      if (Date.now() > until) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const done = getPluginDeployStatus("mp/shs");
    expect(done?.state === "deployed" || done?.state === "failed").toBe(true);
    const reg = readRegistry(config).plugins[0];
    expect(reg.version).toBe("3");
    expect(reg.commit).toBe("def");
    expect(
      fs.readFileSync(
        path.join(tmp, "state", "installed", "mp__shs", ".version-marker"),
        "utf8",
      ),
    ).toBe("v3");
  });

  it("removes owned apps before redeploying them from the updated plugin", async () => {
    const root = path.join(tmp, "mp", "plugins", "withapp");
    fs.mkdirSync(path.join(root, ".cursor-plugin"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".cursor-plugin", "plugin.json"),
      JSON.stringify({ name: "withapp", apps: ["dash"] }),
    );
    fs.mkdirSync(path.join(root, "apps", "dash"), { recursive: true });
    fs.writeFileSync(path.join(root, "apps", "dash", "index.html"), "<p>v3</p>");
    fs.writeFileSync(
      path.join(root, ".mcp.json"),
      JSON.stringify({ mcpServers: { s: { command: "node", args: ["x.js"] } } }),
    );

    loadCatalogSpy.mockImplementation(async () => [
      {
        marketplaceId: "mp",
        name: "withapp",
        version: "2",
        source: { kind: "path" as const, path: "plugins/withapp" },
        description: "",
        keywords: [],
      },
    ]);
    fetchSpy.mockImplementation(async () => {
      const dir = path.join(tmp, "fetched-app");
      fs.mkdirSync(dir, { recursive: true });
      fs.cpSync(root, dir, { recursive: true });
      return { dir, commit: "app", cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
    });

    await installPlugin(config, "mp", "withapp", { background: false });
    const dashDir = path.join(appsDirOf(config), "dash");
    fs.mkdirSync(dashDir, { recursive: true });
    fs.writeFileSync(path.join(dashDir, "index.html"), "<p>old</p>");

    await updatePlugin(config, "mp/withapp", { background: true });
    const until = Date.now() + 10_000;
    while (
      getPluginDeployStatus("mp/withapp")?.state === "installing" ||
      getPluginDeployStatus("mp/withapp")?.state === "deploying"
    ) {
      if (Date.now() > until) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(fs.readFileSync(path.join(dashDir, "index.html"), "utf8")).toBe("<p>v3</p>");
  });
});