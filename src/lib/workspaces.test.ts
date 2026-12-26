import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { BridgeConfig } from "./config.js";
import {
  ARCHIVE_WORKSPACE_ID,
  createWorkspace,
  deleteWorkspace,
  ensureArchiveWorkspace,
  getApiWorkspaceId,
  listWorkspaces,
  normalizeWorkspaceName,
  readWorkspaceAgentsMd,
  renameWorkspace,
  resolveAgentWorkspace,
  setApiWorkspace,
  setWorkspaceArchived,
  userWorkspacesRoot,
  writeWorkspaceAgentsMd,
} from "./workspaces.js";

const tmpDirs: string[] = [];

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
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

describe("workspace names", () => {
  it("trims whitespace and rejects empty or overlong names", () => {
    expect(normalizeWorkspaceName("  Research \n")).toBe("Research");
    expect(normalizeWorkspaceName("   ")).toBeNull();
    expect(normalizeWorkspaceName("x".repeat(65))).toBeNull();
  });
});

describe("workspace registry", () => {
  it("creates a default workspace and a generated directory for new names", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-"));
    tmpDirs.push(dir);
    const config = testConfig(dir);
    const listed = await listWorkspaces(config);
    expect(listed[0]).toMatchObject({ id: "default", name: "Default", dirName: null, isDefault: true });

    const created = await createWorkspace(config, "  Lab  ");
    expect(created.name).toBe("Lab");
    expect(created.id).toMatch(/^ws_[0-9a-f]{16}$/);
    expect(created.dirName).toBe(created.id);
    expect(fs.statSync(path.join(userWorkspacesRoot(config), created.id)).isDirectory()).toBe(true);

    const renamed = await renameWorkspace(config, created.id, "Bench");
    expect(renamed.name).toBe("Bench");
    expect(renamed.dirName).toBe(created.id);

    const resolved = await resolveAgentWorkspace(config, {
      workspaceId: created.id,
      chatOnly: false,
      fromWebChat: true,
    });
    expect(resolved.workspaceDir).toBe(fs.realpathSync(path.join(userWorkspacesRoot(config), created.id)));
    expect(resolved.record.name).toBe("Bench");

    const fallback = await resolveAgentWorkspace(config, {
      workspaceId: "missing",
      chatOnly: false,
      fromWebChat: true,
    });
    expect(fallback.workspaceDir).toBe(path.resolve(dir));
    expect(fallback.record.id).toBe("default");

    await expect(deleteWorkspace(config, "default")).rejects.toThrow(/cannot be deleted/);
    await deleteWorkspace(config, created.id);
    expect(fs.existsSync(path.join(userWorkspacesRoot(config), created.id))).toBe(false);
    const after = await listWorkspaces(config);
    expect(after.map((row) => row.id)).toEqual(["default"]);
  });

  it("keeps chat-only cwd on a temp dir and API paths under the project workspace", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-"));
    tmpDirs.push(dir);
    const config = { ...testConfig(dir), chatOnlyWorkspace: true };
    const created = await createWorkspace(config, "Sandbox");
    const isolated = await resolveAgentWorkspace(config, {
      workspaceId: created.id,
      chatOnly: true,
      fromWebChat: true,
    });
    expect(isolated.tempDir).toBeTruthy();
    expect(isolated.workspaceDir).toBe(path.join(isolated.tempDir!, "workspace"));
    expect(isolated.record.id).toBe(created.id);
    fs.rmSync(isolated.tempDir!, { recursive: true, force: true });

    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ws-out-"));
    tmpDirs.push(outside);
    await expect(
      resolveAgentWorkspace(config, {
        headerWs: outside,
        chatOnly: false,
        fromWebChat: false,
      }),
    ).rejects.toThrow(/configured workspace base/);
  });
});

describe("workspace archive", () => {
  it("archives and restores user workspaces without changing how they resolve", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-"));
    tmpDirs.push(dir);
    const config = testConfig(dir);
    const lab = await createWorkspace(config, "Lab");

    expect((await setWorkspaceArchived(config, lab.id, true)).archived).toBe(true);
    const listed = await listWorkspaces(config);
    expect(listed.find((row) => row.id === lab.id)?.archived).toBe(true);
    const viaHeader = await resolveAgentWorkspace(config, { headerWs: lab.id, chatOnly: false, fromWebChat: false });
    expect(viaHeader.record.id).toBe(lab.id);

    const restored = await setWorkspaceArchived(config, lab.id, false);
    expect(restored.archived).toBeUndefined();
    expect((await listWorkspaces(config)).find((row) => row.id === lab.id)?.archived).toBeUndefined();
  });

  it("rejects the default workspace, unknown ids, bad values and the API workspace", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-"));
    tmpDirs.push(dir);
    const config = testConfig(dir);
    const lab = await createWorkspace(config, "Lab");
    await expect(setWorkspaceArchived(config, "default", true)).rejects.toThrow(/cannot be archived/);
    await expect(setWorkspaceArchived(config, "ws_0123456789abcdef", true)).rejects.toThrow("Workspace not found");
    await expect(setWorkspaceArchived(config, lab.id, "yes")).rejects.toThrow(/boolean/);
    await setApiWorkspace(config, lab.id);
    await expect(setWorkspaceArchived(config, lab.id, true)).rejects.toThrow(/API requests/);
  });
});

describe("Archived Chats workspace", () => {
  it("is created hidden on first use, once, and keeps the user's later changes", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-"));
    tmpDirs.push(dir);
    const config = testConfig(dir);
    const first = await ensureArchiveWorkspace(config);
    expect(first).toMatchObject({ id: ARCHIVE_WORKSPACE_ID, name: "Archived Chats", archived: true });
    expect(fs.existsSync(path.join(userWorkspacesRoot(config), ARCHIVE_WORKSPACE_ID))).toBe(true);

    await renameWorkspace(config, ARCHIVE_WORKSPACE_ID, "Old stuff");
    await setWorkspaceArchived(config, ARCHIVE_WORKSPACE_ID, false);
    const again = await ensureArchiveWorkspace(config);
    expect(again.name).toBe("Old stuff");
    expect(again.archived).toBeUndefined();
    expect((await listWorkspaces(config)).filter((w) => w.id === ARCHIVE_WORKSPACE_ID)).toHaveLength(1);
  });

  it("cannot be deleted or used for API requests", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-"));
    tmpDirs.push(dir);
    const config = testConfig(dir);
    await ensureArchiveWorkspace(config);
    await expect(deleteWorkspace(config, ARCHIVE_WORKSPACE_ID)).rejects.toThrow(/cannot be deleted/);
    await expect(setApiWorkspace(config, ARCHIVE_WORKSPACE_ID)).rejects.toThrow(/API requests/);
  });
});

describe("API workspace", () => {
  it("defaults to Default, runs API requests in the selected workspace and survives registry writes", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-"));
    tmpDirs.push(dir);
    const config = testConfig(dir);
    expect(await getApiWorkspaceId(config)).toBe("default");
    const apiDefault = await resolveAgentWorkspace(config, { chatOnly: false, fromWebChat: false });
    expect(apiDefault.workspaceDir).toBe(path.resolve(dir));

    const lab = await createWorkspace(config, "Lab");
    await setApiWorkspace(config, lab.id);
    await renameWorkspace(config, lab.id, "Lab2");
    expect(await getApiWorkspaceId(config)).toBe(lab.id);

    const viaApi = await resolveAgentWorkspace(config, { chatOnly: false, fromWebChat: false });
    expect(viaApi.record.id).toBe(lab.id);
    expect(viaApi.workspaceDir).toBe(fs.realpathSync(path.join(userWorkspacesRoot(config), lab.id)));

    // Web chat still follows its own workspaceId; X-Cursor-Workspace still wins for API requests.
    const web = await resolveAgentWorkspace(config, { workspaceId: "default", chatOnly: false, fromWebChat: true });
    expect(web.workspaceDir).toBe(path.resolve(dir));
    const sub = path.join(dir, "sub");
    fs.mkdirSync(sub);
    const header = await resolveAgentWorkspace(config, { headerWs: sub, chatOnly: false, fromWebChat: false });
    expect(header.workspaceDir).toBe(fs.realpathSync(sub));

    await expect(setApiWorkspace(config, "ws_0123456789abcdef")).rejects.toThrow("Workspace not found");
    await setApiWorkspace(config, "default");
    expect(await getApiWorkspaceId(config)).toBe("default");
  });

  it("accepts X-Cursor-Workspace as an absolute path, workspace name or id and rejects anything else", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-"));
    tmpDirs.push(dir);
    const config = testConfig(dir);
    const lab = await createWorkspace(config, "Lab");
    const labDir = fs.realpathSync(path.join(userWorkspacesRoot(config), lab.id));
    const resolve = (headerWs: string, chatOnly = false) =>
      resolveAgentWorkspace(config, { headerWs, chatOnly, fromWebChat: false });

    const byName = await resolve(" lab ");
    expect(byName.workspaceDir).toBe(labDir);
    expect(byName.record.id).toBe(lab.id);
    expect((await resolve(lab.id)).workspaceDir).toBe(labDir);
    expect((await resolve("Default")).workspaceDir).toBe(path.resolve(dir));
    expect((await resolve("default")).record.isDefault).toBe(true);

    await expect(resolve("nope")).rejects.toThrow(/neither an absolute path nor the name/);
    await expect(resolve("./relative")).rejects.toThrow(/neither an absolute path nor the name/);
    await expect(resolve(path.join(dir, "missing"))).rejects.toThrow(/existing directory/);
    await expect(resolve("nope", true)).rejects.toThrow(/neither an absolute path nor the name/);
    await expect(resolve(path.join(dir, "missing"), true)).rejects.toThrow(/existing directory/);

    await createWorkspace(config, "LAB");
    await expect(resolve("lab")).rejects.toThrow(/more than one workspace/);
    expect((await resolve(lab.id)).record.id).toBe(lab.id);
  });

  it("falls back to Default when the API workspace is deleted", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-"));
    tmpDirs.push(dir);
    const config = testConfig(dir);
    const lab = await createWorkspace(config, "Lab");
    await setApiWorkspace(config, lab.id);
    await deleteWorkspace(config, lab.id);
    expect(await getApiWorkspaceId(config)).toBe("default");
    const resolved = await resolveAgentWorkspace(config, { chatOnly: false, fromWebChat: false });
    expect(resolved.workspaceDir).toBe(path.resolve(dir));
  });
});

describe("workspace AGENTS.md", () => {
  it("reads, creates and updates AGENTS.md in the default and user workspaces", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-"));
    tmpDirs.push(dir);
    const config = testConfig(dir);

    const missing = await readWorkspaceAgentsMd(config, "default");
    expect(missing).toMatchObject({ content: "", exists: false });
    await writeWorkspaceAgentsMd(config, "default", "# Root\n");
    expect(fs.readFileSync(path.join(dir, "AGENTS.md"), "utf8")).toBe("# Root\n");

    const created = await createWorkspace(config, "Docs");
    await writeWorkspaceAgentsMd(config, created.id, "# Docs\n");
    expect(await readWorkspaceAgentsMd(config, created.id)).toMatchObject({ content: "# Docs\n", exists: true });
    expect(fs.existsSync(path.join(userWorkspacesRoot(config), created.id, "AGENTS.md"))).toBe(true);
  });

  it("rejects unknown workspaces, non-string content and symlinked files", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-"));
    tmpDirs.push(dir);
    const config = testConfig(dir);
    await expect(readWorkspaceAgentsMd(config, "ws_0123456789abcdef")).rejects.toThrow("Workspace not found");
    await expect(writeWorkspaceAgentsMd(config, "default", 42)).rejects.toThrow(/string/);

    const created = await createWorkspace(config, "Linked");
    const target = path.join(dir, "secret.txt");
    fs.writeFileSync(target, "secret");
    fs.symlinkSync(target, path.join(userWorkspacesRoot(config), created.id, "AGENTS.md"));
    await expect(readWorkspaceAgentsMd(config, created.id)).rejects.toThrow(/symlink/);
    await expect(writeWorkspaceAgentsMd(config, created.id, "x")).rejects.toThrow(/symlink/);
    expect(fs.readFileSync(target, "utf8")).toBe("secret");
  });
});
