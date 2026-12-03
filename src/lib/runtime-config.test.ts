import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { buildAgentFixedArgs } from "./agent-cmd-args.js";
import { resolveRequestMode } from "./resolve-mode.js";
import {
  handleConfigPatch,
  liveConfigInfo,
  patchLiveConfig,
  registerLiveConfig,
  unregisterLiveConfig,
} from "./runtime-config.js";
import { testBridgeConfig } from "./test-bridge-config.js";

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "runtime-config-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function cfg(over = {}) {
  return testBridgeConfig({ sessionsLogPath: path.join(dir, "sessions.log"), ...over });
}

describe("patchLiveConfig", () => {
  it("applies to the config the next agent run reads", () => {
    const config = cfg();
    expect(buildAgentFixedArgs(config, dir, "m", true, "agent", false)).not.toContain("--force");

    const r = patchLiveConfig(config, { force: true, approveMcps: true, mode: "plan", timeoutMs: 1234 });
    expect(r).toEqual({ ok: true, changed: ["force", "approveMcps", "mode", "timeoutMs"] });

    const args = buildAgentFixedArgs(config, dir, "m", true, "agent", false);
    expect(args).toContain("--force");
    expect(args).toContain("--approve-mcps");
    expect(resolveRequestMode(config, undefined, undefined)).toBe("plan");
    expect(config.timeoutMs).toBe(1234);
  });

  it("rejects the whole patch when one value is invalid, changing nothing", () => {
    const config = cfg();
    const r = patchLiveConfig(config, { force: true, mode: "bogus" });
    expect(r.ok).toBe(false);
    expect(config.force).toBe(false);
    expect(fs.existsSync(path.join(dir, "runtime-config.json"))).toBe(false);
  });

  it("refuses settings bound at startup", () => {
    const config = cfg();
    for (const key of ["useAcp", "agentBin", "port", "host", "requiredKey"]) {
      const r = patchLiveConfig(config, { [key]: "x" });
      expect(r.ok).toBe(false);
    }
  });

  it("validates types and workspace", () => {
    const config = cfg();
    expect(patchLiveConfig(config, { force: "yes" }).ok).toBe(false);
    expect(patchLiveConfig(config, { timeoutMs: -1 }).ok).toBe(false);
    expect(patchLiveConfig(config, { workspace: "relative/dir" }).ok).toBe(false);
    expect(patchLiveConfig(config, { workspace: path.join(dir, "missing") }).ok).toBe(false);
    expect(patchLiveConfig(config, { workspace: dir }).ok).toBe(true);
    expect(config.workspace).toBe(dir);
  });

  it("normalizes the model id and the preamble note like env loading", () => {
    const config = cfg();
    patchLiveConfig(config, { defaultModel: "cursor/claude-4-sonnet", contextExtra: "  note\0  " });
    expect(config.defaultModel).toBe("claude-4-sonnet");
    expect(config.contextExtra).toBe("note");
    patchLiveConfig(config, { contextExtra: "" });
    expect(config.contextExtra).toBeUndefined();
  });

  it("makes an explicit chatOnlyWorkspace choice stick for every mode, and reset undoes it", () => {
    const config = cfg();
    registerLiveConfig(config);
    patchLiveConfig(config, { chatOnlyWorkspace: false });
    expect(config.chatOnlyWorkspace).toBe(false);
    expect(config.chatOnlyWorkspaceExplicit).toBe(true);
    patchLiveConfig(config, { chatOnlyWorkspace: null });
    expect(config.chatOnlyWorkspace).toBe(true);
    expect(config.chatOnlyWorkspaceExplicit).toBe(false);
    unregisterLiveConfig(config);
  });

  it("updates every registered server config (multi-port copies)", () => {
    const a = cfg();
    const b = cfg({ port: 9000 });
    registerLiveConfig(a);
    registerLiveConfig(b);
    patchLiveConfig(a, { strictModel: false });
    expect(b.strictModel).toBe(false);
    unregisterLiveConfig(a);
    unregisterLiveConfig(b);
  });
});

describe("persistence", () => {
  it("restores overrides on the next start and resets to the env baseline", () => {
    const first = cfg();
    registerLiveConfig(first);
    patchLiveConfig(first, { force: true, defaultModel: "gpt-5" });
    expect(liveConfigInfo(first).overridden.sort()).toEqual(["defaultModel", "force"]);
    unregisterLiveConfig(first);

    const restarted = cfg({ force: false, defaultModel: "default" });
    registerLiveConfig(restarted);
    expect(restarted.force).toBe(true);
    expect(restarted.defaultModel).toBe("gpt-5");

    patchLiveConfig(restarted, { force: null });
    expect(restarted.force).toBe(false);
    expect(liveConfigInfo(restarted).overridden).toEqual(["defaultModel"]);
    unregisterLiveConfig(restarted);
  });

  it("ignores a corrupt or invalid saved file", () => {
    fs.writeFileSync(path.join(dir, "runtime-config.json"), "{nope");
    const a = cfg();
    registerLiveConfig(a);
    expect(a.force).toBe(false);
    unregisterLiveConfig(a);

    fs.writeFileSync(
      path.join(dir, "runtime-config.json"),
      JSON.stringify({ overrides: { mode: "bogus", useAcp: true, force: true } }),
    );
    const b = cfg();
    registerLiveConfig(b);
    expect(b.mode).toBe("ask");
    expect(b.useAcp).toBe(false);
    expect(b.force).toBe(true);
    unregisterLiveConfig(b);
  });
});

describe("handleConfigPatch", () => {
  async function call(config: ReturnType<typeof cfg>, body: string) {
    const server = http.createServer((req, res) => {
      handleConfigPatch(
        req,
        config,
        (status, payload) => {
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify(payload));
        },
        () => ({ force: config.force }),
      );
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as { port: number };
    try {
      const res = await fetch(`http://127.0.0.1:${port}/`, { method: "PATCH", body });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    } finally {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  }

  it("returns the applied settings", async () => {
    const config = cfg();
    const r = await call(config, JSON.stringify({ force: true }));
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ ok: true, changed: ["force"], config: { force: true } });
  });

  it("answers 400 for bad json and bad settings", async () => {
    const config = cfg();
    expect((await call(config, "{")).status).toBe(400);
    expect((await call(config, JSON.stringify({ port: 1 }))).status).toBe(400);
    expect((await call(config, JSON.stringify([]))).status).toBe(400);
  });

  it("answers 413 for an oversized body", async () => {
    const config = cfg();
    expect((await call(config, "x".repeat(70 * 1024))).status).toBe(413);
  });
});
