import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { BridgeConfig } from "../config.js";
import {
  fetchPluginSource,
  isGitCommitRef,
  loadCatalog,
  parseSource,
  validateMarketplaceUrl,
} from "./marketplace.js";

describe("isGitCommitRef", () => {
  it("detects full commit SHAs", () => {
    expect(isGitCommitRef("9de1ab435251042efbb6839a1ca748eacecf4727")).toBe(true);
    expect(isGitCommitRef("2776ddd2355d6d6c8747d3964600f28daf62f049")).toBe(true);
  });

  it("rejects branch and tag names", () => {
    expect(isGitCommitRef("main")).toBe(false);
    expect(isGitCommitRef("v0.3.0")).toBe(false);
    expect(isGitCommitRef("9de1ab4")).toBe(false);
  });
});

describe("parseSource", () => {
  it("accepts local path objects used by Slack-style marketplaces", () => {
    expect(parseSource({ source: "local", path: "./" }, undefined)).toEqual({
      kind: "path",
      path: "",
    });
  });

  it("accepts github repo shorthand", () => {
    expect(parseSource({ source: "github", repo: "org/repo" }, undefined)).toEqual({
      kind: "git",
      url: "https://github.com/org/repo",
      ref: undefined,
      path: undefined,
    });
  });
});

describe("local directory marketplace", () => {
  let tmp: string;
  let prevPluginsDir: string | undefined;
  const config = {} as BridgeConfig;

  beforeEach(() => {
    prevPluginsDir = process.env.CURSOR_BRIDGE_PLUGINS_DIR;
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "local-mp-"));
    process.env.CURSOR_BRIDGE_PLUGINS_DIR = path.join(tmp, "state");
    fs.mkdirSync(path.join(tmp, "mp", ".cursor-plugin"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "mp", "plugins", "demo"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "mp", "plugins", "demo", "hello.txt"), "hi");
    fs.writeFileSync(
      path.join(tmp, "mp", ".cursor-plugin", "marketplace.json"),
      JSON.stringify({ plugins: [{ name: "demo", source: "plugins/demo" }] }),
    );
  });

  afterEach(() => {
    if (prevPluginsDir === undefined) delete process.env.CURSOR_BRIDGE_PLUGINS_DIR;
    else process.env.CURSOR_BRIDGE_PLUGINS_DIR = prevPluginsDir;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("validates absolute directories and still rejects other local forms", () => {
    expect(validateMarketplaceUrl(path.join(tmp, "mp"))).toBe(path.join(tmp, "mp"));
    expect(() => validateMarketplaceUrl(path.join(tmp, "missing"))).toThrow(/not found/);
    expect(() => validateMarketplaceUrl(path.join(tmp, "mp", ".cursor-plugin", "marketplace.json"))).toThrow(/not a directory/);
    expect(() => validateMarketplaceUrl("file:///tmp/x")).toThrow();
    expect(() => validateMarketplaceUrl("relative/dir")).toThrow();
  });

  it("loads the catalog and fetches plugin files straight from the directory", async () => {
    const dir = path.join(tmp, "mp");
    const m = { id: "mp", name: "mp", url: dir, addedAt: "" };
    const entries = await loadCatalog(config, m);
    expect(entries.map((e) => e.name)).toEqual(["demo"]);
    const fetched = await fetchPluginSource(config, m, entries[0]!.source);
    try {
      expect(fs.readFileSync(path.join(fetched.dir, "hello.txt"), "utf8")).toBe("hi");
    } finally {
      fetched.cleanup();
    }
  });
});
