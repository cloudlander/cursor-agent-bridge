import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { BridgeConfig } from "./config.js";
import {
  checkUpstreamVersion,
  compareSemver,
  loadUpstreamSyncOptions,
  parseSemver,
  pickLatestSemverTag,
  readUpstreamSyncState,
  stateFilePath,
  writeUpstreamSyncState,
} from "./upstream-sync.js";

function minimalConfig(sessionsLogPath: string): BridgeConfig {
  return {
    sessionsLogPath,
  } as BridgeConfig;
}

let tmpRoot: string;
let repoRoot: string;
let savedEnv: NodeJS.ProcessEnv;

function makeConfig(): BridgeConfig {
  return minimalConfig(path.join(tmpRoot, "sessions.log"));
}

function fakeFetch(tags: string[]): (repoUrl: string) => Promise<string | undefined> {
  return async () => pickLatestSemverTag(tags);
}

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "upstream-sync-"));
  repoRoot = path.join(tmpRoot, "repo");
  fs.mkdirSync(repoRoot, { recursive: true });
  fs.writeFileSync(
    path.join(repoRoot, "package.json"),
    JSON.stringify({ name: "cursor-agent-bridge", version: "1.8.0" }),
  );
  savedEnv = { ...process.env };
  process.env.CURSOR_API_PROXY_ROOT = repoRoot;
});

afterEach(() => {
  process.env = savedEnv;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("upstream-sync semver", () => {
  it("parses and compares semver tags", () => {
    expect(parseSemver("v1.7.0")).toEqual([1, 7, 0]);
    expect(compareSemver("v1.8.0", "v1.7.0")).toBe(1);
    expect(compareSemver("1.7.0", "1.7.0")).toBe(0);
    expect(pickLatestSemverTag(["v1.6.0", "v1.7.0", "v1.6.9"])).toBe("v1.7.0");
  });
});

describe("upstream-sync options", () => {
  it("is disabled by default and reads interval/first-delay", () => {
    const opts = loadUpstreamSyncOptions({});
    expect(opts.enabled).toBe(false);
    expect(opts.intervalMs).toBe(7 * 24 * 60 * 60 * 1000);
    expect(opts.firstRunDelayMs).toBe(120_000);

    const on = loadUpstreamSyncOptions({
      CURSOR_BRIDGE_UPSTREAM_SYNC: "true",
      CURSOR_BRIDGE_UPSTREAM_SYNC_INTERVAL_MS: "60000",
      CURSOR_BRIDGE_UPSTREAM_SYNC_FIRST_DELAY_MS: "1000",
    });
    expect(on.enabled).toBe(true);
    expect(on.intervalMs).toBe(60_000);
    expect(on.firstRunDelayMs).toBe(1_000);
  });

  it("defaults the upstream repo and honors an override", () => {
    expect(loadUpstreamSyncOptions({}).upstreamRepo).toContain("cursor-api-proxy");
    expect(
      loadUpstreamSyncOptions({ CURSOR_BRIDGE_UPSTREAM_SYNC_REPO: "https://x/y.git" }).upstreamRepo,
    ).toBe("https://x/y.git");
  });
});

describe("upstream-sync state file", () => {
  it("persists banner and dismiss flag", () => {
    const config = makeConfig();
    expect(stateFilePath(config)).toBe(path.join(tmpRoot, "upstream-sync.json"));

    writeUpstreamSyncState(config, {
      enabled: true,
      lastOutcome: "update-available",
      banner: {
        id: "b1",
        kind: "info",
        title: "Updated",
        upstreamTag: "v1.9.0",
        dismissed: false,
        createdAt: new Date().toISOString(),
      },
    });

    const loaded = readUpstreamSyncState(config);
    expect(loaded.banner?.title).toBe("Updated");
    expect(loaded.banner?.upstreamTag).toBe("v1.9.0");

    writeUpstreamSyncState(config, {
      ...loaded,
      banner: { ...loaded.banner!, dismissed: true },
    });
    expect(readUpstreamSyncState(config).banner?.dismissed).toBe(true);
  });
});

describe("upstream-sync check", () => {
  it("reports disabled without writing state", async () => {
    const result = await checkUpstreamVersion(makeConfig(), {
      enabled: false,
      intervalMs: 60_000,
      firstRunDelayMs: 1_000,
      upstreamRepo: "https://example.com/x.git",
    }, fakeFetch(["v1.9.0"]));
    expect(result.outcome).toBe("disabled");
    expect(readUpstreamSyncState(makeConfig()).lastOutcome).toBeUndefined();
  });

  it("prompts for the skill when upstream is newer", async () => {
    const config = makeConfig();
    const result = await checkUpstreamVersion(config, {
      enabled: true,
      intervalMs: 60_000,
      firstRunDelayMs: 1_000,
      upstreamRepo: "https://example.com/x.git",
    }, fakeFetch(["v1.8.0", "v1.9.0"]));

    expect(result.outcome).toBe("update-available");
    expect(result.upstreamTag).toBe("v1.9.0");
    expect(result.localVersion).toBe("1.8.0");

    const state = readUpstreamSyncState(config);
    expect(state.needsSync).toBe(true);
    expect(state.banner?.kind).toBe("info");
    expect(state.banner?.upstreamTag).toBe("v1.9.0");
    expect(state.banner?.href).toBe("/chat");
    expect(state.banner?.actionLabel).toBeTruthy();
    expect(state.banner?.dismissed).toBe(false);
  });

  it("does not create a banner when already up to date", async () => {
    const config = makeConfig();
    const result = await checkUpstreamVersion(config, {
      enabled: true,
      intervalMs: 60_000,
      firstRunDelayMs: 1_000,
      upstreamRepo: "https://example.com/x.git",
    }, fakeFetch(["v1.8.0"]));

    expect(result.outcome).toBe("up-to-date");
    const state = readUpstreamSyncState(config);
    expect(state.needsSync).toBe(false);
    expect(state.banner).toBeUndefined();
  });

  it("keeps the same banner across checks for the same tag (no re-toast)", async () => {
    const config = makeConfig();
    const opts = {
      enabled: true,
      intervalMs: 60_000,
      firstRunDelayMs: 1_000,
      upstreamRepo: "https://example.com/x.git",
    };
    await checkUpstreamVersion(config, opts, fakeFetch(["v1.9.0"]));
    const firstId = readUpstreamSyncState(config).banner?.id;
    expect(firstId).toBeTruthy();
    await checkUpstreamVersion(config, opts, fakeFetch(["v1.9.0"]));
    await checkUpstreamVersion(config, opts, fakeFetch(["v1.9.0"]));
    // banner id is stable across checks for the same tag (no re-toast, no churn)
    expect(readUpstreamSyncState(config).banner?.id).toBe(firstId);
  });

  it("keeps a dismissed banner dismissed for the same tag", async () => {
    const config = makeConfig();
    const opts = {
      enabled: true,
      intervalMs: 60_000,
      firstRunDelayMs: 1_000,
      upstreamRepo: "https://example.com/x.git",
    };
    await checkUpstreamVersion(config, opts, fakeFetch(["v1.9.0"]));
    const state = readUpstreamSyncState(config);
    writeUpstreamSyncState(config, {
      ...state,
      banner: { ...state.banner!, dismissed: true },
    });

    await checkUpstreamVersion(config, opts, fakeFetch(["v1.9.0"]));
    const after = readUpstreamSyncState(config);
    expect(after.banner?.dismissed).toBe(true);
  });

  it("replaces a dismissed banner when the upstream tag moves on", async () => {
    const config = makeConfig();
    const opts = {
      enabled: true,
      intervalMs: 60_000,
      firstRunDelayMs: 1_000,
      upstreamRepo: "https://example.com/x.git",
    };
    await checkUpstreamVersion(config, opts, fakeFetch(["v1.9.0"]));
    const state = readUpstreamSyncState(config);
    writeUpstreamSyncState(config, {
      ...state,
      banner: { ...state.banner!, dismissed: true },
    });

    await checkUpstreamVersion(config, opts, fakeFetch(["v1.9.0", "v1.10.0"]));
    const after = readUpstreamSyncState(config);
    expect(after.banner?.dismissed).toBe(false);
    expect(after.banner?.upstreamTag).toBe("v1.10.0");
  });

  it("reports failure when tag discovery fails", async () => {
    const config = makeConfig();
    const result = await checkUpstreamVersion(config, {
      enabled: true,
      intervalMs: 60_000,
      firstRunDelayMs: 1_000,
      upstreamRepo: "https://example.com/x.git",
    }, async () => { throw new Error("network down"); });
    expect(result.outcome).toBe("failure");
    expect(result.message).toContain("network down");
  });
});
