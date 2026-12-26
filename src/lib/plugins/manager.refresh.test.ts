import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { BridgeConfig } from "../config.js";
import {
  bootstrapPluginsCatalogIndex,
  refreshMarketplace,
  resetPluginsUiInitForTests,
  searchCatalog,
} from "./manager.js";
import { readRegistry, writeRegistry } from "./store.js";

describe("refreshMarketplace", () => {
  let tmp: string;
  let mp: string;
  let config: BridgeConfig;
  const prevEnv: Record<string, string | undefined> = {};

  function writeManifest(names: string[]): void {
    fs.writeFileSync(
      path.join(mp, ".cursor-plugin", "marketplace.json"),
      JSON.stringify({ plugins: names.map((name) => ({ name, source: `plugins/${name}` })) }),
    );
  }

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-refresh-"));
    for (const k of ["HOME", "CURSOR_BRIDGE_PLUGINS_DIR"]) prevEnv[k] = process.env[k];
    process.env.HOME = tmp;
    process.env.CURSOR_BRIDGE_PLUGINS_DIR = path.join(tmp, "state");
    config = {
      configDirs: [],
      sessionsLogPath: path.join(tmp, "sessions.log"),
      workspace: tmp,
    } as unknown as BridgeConfig;
    mp = path.join(tmp, "mp");
    fs.mkdirSync(path.join(mp, ".cursor-plugin"), { recursive: true });
    writeManifest(["one"]);
    const reg = readRegistry(config);
    reg.marketplaces = [{ id: "mp", name: "mp", url: mp, addedAt: "" }];
    writeRegistry(config, reg);
  });

  afterEach(() => {
    resetPluginsUiInitForTests();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("shows plugins added to the marketplace after the catalog index was built", async () => {
    bootstrapPluginsCatalogIndex(config);
    writeManifest(["one", "two"]);
    expect(await refreshMarketplace(config, "mp")).toEqual({ count: 2 });
    const r = await searchCatalog(config, { marketplaceId: "mp", pageSize: 100 });
    expect(r.plugins.map((p) => p.name).sort()).toEqual(["one", "two"]);
    expect(readRegistry(config).marketplaces.find((m) => m.id === "mp")?.lastRefreshed).toBeTruthy();
  });
});
