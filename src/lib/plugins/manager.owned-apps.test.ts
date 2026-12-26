import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { BridgeConfig } from "../config.js";
import { appsDirOf } from "../dynamic-apps.js";
import { installPlugin, uninstallPlugin } from "./manager.js";
import { readRegistry, writeRegistry } from "./store.js";

describe("uninstall removes apps owned by the plugin", () => {
  let tmp: string;
  let config: BridgeConfig;
  const prevEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-owned-apps-"));
    for (const k of ["HOME", "CURSOR_BRIDGE_PLUGINS_DIR", "CURSOR_BRIDGE_APPS_DIR"]) {
      prevEnv[k] = process.env[k];
    }
    process.env.HOME = tmp;
    process.env.CURSOR_BRIDGE_PLUGINS_DIR = path.join(tmp, "state");
    delete process.env.CURSOR_BRIDGE_APPS_DIR;
    config = {
      configDirs: [],
      sessionsLogPath: path.join(tmp, "sessions.log"),
      workspace: tmp,
    } as unknown as BridgeConfig;

    const mp = path.join(tmp, "mp");
    fs.mkdirSync(path.join(mp, ".cursor-plugin"), { recursive: true });
    fs.writeFileSync(
      path.join(mp, ".cursor-plugin", "marketplace.json"),
      JSON.stringify({ plugins: [{ name: "withapp", source: "plugins/withapp" }] }),
    );
    const root = path.join(mp, "plugins", "withapp");
    fs.mkdirSync(path.join(root, ".cursor-plugin"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".cursor-plugin", "plugin.json"),
      JSON.stringify({ name: "withapp", apps: ["dash", { name: "report" }, "missing"] }),
    );
    fs.writeFileSync(
      path.join(root, ".mcp.json"),
      JSON.stringify({ mcpServers: { s: { command: "node", args: ["x.js"] } } }),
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

  function makeStaticApp(name: string): string {
    const dir = path.join(appsDirOf(config), name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "index.html"), "<p>hi</p>");
    return dir;
  }

  it("deletes declared apps and leaves others alone", async () => {
    const dash = makeStaticApp("dash");
    const report = makeStaticApp("report");
    const other = makeStaticApp("other");

    await installPlugin(config, "mp", "withapp");
    await uninstallPlugin(config, "mp/withapp");

    expect(fs.existsSync(dash)).toBe(false);
    expect(fs.existsSync(report)).toBe(false);
    expect(fs.existsSync(other)).toBe(true);
    expect(readRegistry(config).plugins).toEqual([]);
  });
});
