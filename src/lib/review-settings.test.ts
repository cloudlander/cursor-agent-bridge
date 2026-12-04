import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { BridgeConfig } from "./config.js";
import {
  applyReviewerPatch,
  getReviewSettings,
  readReviewPrompt,
  resolveReviewSettings,
  REVIEW_PROMPT_MAX_BYTES,
  REVIEW_PROMPT_NAME,
  sanitizeReviewer,
  setReviewSettings,
  writeReviewPrompt,
} from "./review-settings.js";
import { createWorkspace, DEFAULT_WORKSPACE_ID, listWorkspaces } from "./workspaces.js";

const tmpDirs: string[] = [];

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function testConfig(dir: string): BridgeConfig {
  return {
    agentBin: "agent",
    acpCommand: "agent",
    acpArgs: ["acp"],
    acpEnv: {},
    host: "127.0.0.1",
    port: 8765,
    defaultModel: "default",
    mode: "agent",
    force: false,
    approveMcps: false,
    strictModel: true,
    workspace: dir,
    timeoutMs: 30_000,
    sessionsLogPath: path.join(dir, "sessions.log"),
    chatOnlyWorkspace: false,
    chatOnlyWorkspaceExplicit: false,
    verbose: false,
    verboseFull: false,
    maxMode: false,
    promptViaStdin: false,
    useAcp: false,
    acpSkipAuthenticate: true,
    acpRawDebug: false,
    configDirs: [],
    multiPort: false,
    winCmdlineMax: 30_000,
    contextPreamble: false,
    appSegment: "cursor-agent",
    cdswBypassAuthentication: true,
    bridgePackageVersion: "test",
  };
}

function tmpConfig(): BridgeConfig {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "review-settings-"));
  tmpDirs.push(dir);
  return testConfig(dir);
}

const base = {
  workspaceId: "ws_0123456789abcdef",
  own: undefined,
  inherited: undefined,
  ownPrompt: "",
  inheritedPrompt: "",
  promptExists: false,
};

describe("applyReviewerPatch", () => {
  it("sets account and model together and defaults mode to ask", () => {
    expect(applyReviewerPatch(undefined, { account: "a1", model: "m1" }, false)).toEqual({
      account: "a1",
      model: "m1",
      mode: "ask",
    });
  });

  it("rejects a half-set reviewer, an unknown mode and mode without a reviewer", () => {
    expect(() => applyReviewerPatch(undefined, { account: "a1" }, false)).toThrow(/both/);
    expect(() => applyReviewerPatch(undefined, { account: "a1", model: "m1", mode: "agent" }, false)).toThrow(/mode/);
    expect(() => applyReviewerPatch(undefined, { mode: "plan" }, false)).toThrow(/requires/);
  });

  it("updates mode and access without touching the reviewer", () => {
    const current = { account: "a1", model: "m1", mode: "ask" as const };
    expect(applyReviewerPatch(current, { mode: "plan", workspaceAccess: "read" }, false)).toEqual({
      account: "a1",
      model: "m1",
      mode: "plan",
      workspaceAccess: "read",
    });
  });

  it("clears fields with null and returns undefined when nothing is left", () => {
    const current = { account: "a1", model: "m1", mode: "plan" as const, workspaceAccess: "read" as const };
    expect(applyReviewerPatch(current, { account: null, model: null }, false)).toEqual({ workspaceAccess: "read" });
    expect(applyReviewerPatch({ workspaceAccess: "read" }, { workspaceAccess: null }, false)).toBeUndefined();
  });

  it("refuses write access on the default workspace only", () => {
    expect(() => applyReviewerPatch(undefined, { workspaceAccess: "write" }, true)).toThrow(/default workspace/);
    expect(applyReviewerPatch(undefined, { workspaceAccess: "write" }, false)).toEqual({ workspaceAccess: "write" });
    expect(() => applyReviewerPatch(undefined, { workspaceAccess: "root" }, false)).toThrow(/workspaceAccess/);
  });

  it("drops invalid stored values", () => {
    expect(sanitizeReviewer({ account: "a", model: "", mode: "agent", workspaceAccess: "x" })).toEqual({});
  });
});

describe("resolveReviewSettings", () => {
  it("falls back to no reviewer, no access and the builtin prompt", () => {
    const r = resolveReviewSettings(base);
    expect(r.reviewer).toEqual({ source: "none" });
    expect(r.workspaceAccess).toEqual({ source: "builtin", value: "none" });
    expect(r.prompt).toEqual({ source: "builtin", content: "" });
  });

  it("inherits reviewer, read access and prompt from Default", () => {
    const r = resolveReviewSettings({
      ...base,
      inherited: { account: "a1", model: "m1", mode: "plan", workspaceAccess: "read" },
      inheritedPrompt: "default rubric",
    });
    expect(r.reviewer).toEqual({ source: "default", account: "a1", model: "m1", mode: "plan" });
    expect(r.workspaceAccess).toEqual({ source: "default", value: "read" });
    expect(r.prompt).toEqual({ source: "default", content: "default rubric" });
  });

  it("resolves each chain independently", () => {
    const r = resolveReviewSettings({
      ...base,
      own: { account: "a2", model: "m2", mode: "ask" },
      inherited: { account: "a1", model: "m1", workspaceAccess: "read" },
      inheritedPrompt: "default rubric",
    });
    expect(r.reviewer).toMatchObject({ source: "workspace", account: "a2", model: "m2" });
    expect(r.workspaceAccess).toEqual({ source: "default", value: "read" });
    expect(r.prompt.source).toBe("default");
  });

  it("never inherits write; a workspace's own write forces agent mode", () => {
    const inherited = resolveReviewSettings({ ...base, inherited: { workspaceAccess: "write" } });
    expect(inherited.workspaceAccess).toEqual({ source: "default", value: "none", downgraded: true });

    const own = resolveReviewSettings({
      ...base,
      own: { account: "a1", model: "m1", mode: "plan", workspaceAccess: "write" },
    });
    expect(own.workspaceAccess).toEqual({ source: "workspace", value: "write" });
    expect(own.reviewer).toMatchObject({ mode: "agent" });
  });

  it("treats a blank own prompt as unset and ignores a stored write on Default", () => {
    const r = resolveReviewSettings({
      ...base,
      workspaceId: DEFAULT_WORKSPACE_ID,
      own: { workspaceAccess: "write" },
      ownPrompt: "  \n",
      inheritedPrompt: "ignored",
    });
    expect(r.prompt).toEqual({ source: "builtin", content: "" });
    expect(r.workspaceAccess).toEqual({ source: "default", value: "none", downgraded: true });
  });
});

describe("review settings storage", () => {
  it("persists reviewer settings and resolves inheritance from the registry", async () => {
    const config = tmpConfig();
    const ws = await createWorkspace(config, "LLLM");

    await setReviewSettings(config, DEFAULT_WORKSPACE_ID, {
      account: "a1",
      model: "m1",
      workspaceAccess: "read",
    });
    await expect(setReviewSettings(config, DEFAULT_WORKSPACE_ID, { workspaceAccess: "write" })).rejects.toThrow(
      /default workspace/,
    );

    const inherited = await getReviewSettings(config, ws.id);
    expect(inherited.reviewer).toMatchObject({ source: "default", model: "m1", mode: "ask" });
    expect(inherited.workspaceAccess).toEqual({ source: "default", value: "read" });

    const overridden = await setReviewSettings(config, ws.id, { model: "m2", account: "a2", workspaceAccess: "write" });
    expect(overridden.reviewer).toMatchObject({ source: "workspace", model: "m2", mode: "agent" });
    expect(overridden.workspaceAccess).toEqual({ source: "workspace", value: "write" });

    const restored = await setReviewSettings(config, ws.id, { account: null, model: null, workspaceAccess: null });
    expect(restored.reviewer).toMatchObject({ source: "default", model: "m1" });
    expect((await listWorkspaces(config)).find((row) => row.id === ws.id)?.reviewer).toBeUndefined();
  });

  it("rejects unknown workspaces", async () => {
    const config = tmpConfig();
    await expect(getReviewSettings(config, "ws_0000000000000000")).rejects.toThrow("Workspace not found");
    await expect(setReviewSettings(config, "ws_0000000000000000", {})).rejects.toThrow("Workspace not found");
  });
});

describe("review prompt file", () => {
  it("writes, inherits from Default, and deletes on blank content", async () => {
    const config = tmpConfig();
    const ws = await createWorkspace(config, "LLLM");

    const written = await writeReviewPrompt(config, DEFAULT_WORKSPACE_ID, "default rubric");
    expect(path.basename(written.path)).toBe(REVIEW_PROMPT_NAME);
    expect((await getReviewSettings(config, ws.id)).prompt).toEqual({ source: "default", content: "default rubric" });

    await writeReviewPrompt(config, ws.id, "my rubric");
    const own = await getReviewSettings(config, ws.id);
    expect(own.prompt).toEqual({ source: "workspace", content: "my rubric" });
    expect(own.own.promptExists).toBe(true);

    await writeReviewPrompt(config, ws.id, "   ");
    expect(await readReviewPrompt(config, ws.id)).toMatchObject({ exists: false, content: "" });
    expect((await getReviewSettings(config, ws.id)).prompt.source).toBe("default");
  });

  it("creates the default workspace directory when it does not exist yet", async () => {
    const config = testConfig(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "review-settings-")), "not-yet"));
    tmpDirs.push(path.dirname(config.workspace));
    const written = await writeReviewPrompt(config, DEFAULT_WORKSPACE_ID, "rubric");
    expect(written.exists).toBe(true);
    expect(fs.readFileSync(written.path, "utf8")).toBe("rubric");
  });

  it("rejects oversized content, non-strings and symlinks in user workspaces", async () => {
    const config = tmpConfig();
    const ws = await createWorkspace(config, "LLLM");
    await expect(writeReviewPrompt(config, ws.id, "x".repeat(REVIEW_PROMPT_MAX_BYTES + 1))).rejects.toThrow(/too large/);
    await expect(writeReviewPrompt(config, ws.id, 5)).rejects.toThrow(/string/);

    const { path: file } = await readReviewPrompt(config, ws.id);
    fs.symlinkSync(path.join(config.workspace, "elsewhere"), file);
    await expect(writeReviewPrompt(config, ws.id, "x")).rejects.toThrow(/symlink/);
    await expect(readReviewPrompt(config, ws.id)).rejects.toThrow(/symlink/);
  });
});
