import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { saveChatUpload } from "./chat-attachments.js";
import { copyChatToWorkspace } from "./chat-move.js";
import { readWorkspaceChatStore, saveWebThreads, type WebChatThread } from "./chat-store.js";
import type { BridgeConfig } from "./config.js";
import { createWorkspace, resolveAgentWorkspace } from "./workspaces.js";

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

async function seedChat(config: BridgeConfig, workspaceId: string, title: string | null) {
  const { workspaceDir } = await resolveAgentWorkspace(config, {
    workspaceId,
    chatOnly: false,
    fromWebChat: true,
  });
  const upload = saveChatUpload(workspaceDir, "notes.txt", "text/plain", Buffer.from("hello"));
  const thread: WebChatThread = {
    id: "thread-1",
    source: "web",
    title,
    pinned: true,
    createdAt: 1,
    updatedAt: 2,
    model: "m",
    mode: "agent",
    messages: [
      { role: "user", content: "see file", attachments: [upload] },
      { role: "assistant", content: "ok" },
    ],
  };
  await saveWebThreads(config, { threads: [thread], workspaceId });
  return { thread, upload };
}

describe("copyChatToWorkspace", () => {
  it("copies the chat and its files into another workspace and keeps the source", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "copy-"));
    tmpDirs.push(dir);
    const config = testConfig(dir);
    const target = await createWorkspace(config, "Target");
    const { upload } = await seedChat(config, "default", "Report");

    const result = await copyChatToWorkspace(config, {
      threadId: "thread-1",
      fromWorkspaceId: "default",
      toWorkspaceId: target.id,
    });

    expect(result).toMatchObject({ workspaceId: target.id, copiedFiles: 1 });
    expect(result.threadId).not.toBe("thread-1");
    const source = await readWorkspaceChatStore(config, "default");
    expect(source.threads.map((t) => t.id)).toEqual(["thread-1"]);
    expect(fs.existsSync(upload.path)).toBe(true);

    const copy = (await readWorkspaceChatStore(config, target.id)).threads[0]!;
    expect(copy).toMatchObject({ id: result.threadId, title: "Report", pinned: false });
    const copiedPath = copy.messages[0]!.attachments![0]!.path;
    expect(copiedPath.startsWith(path.join(dir, "workspaces", target.id))).toBe(true);
    expect(fs.readFileSync(copiedPath, "utf8")).toBe("hello");
  });

  it("copies within the same workspace with a new id, a (copy) title and its own file", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "copy-"));
    tmpDirs.push(dir);
    const config = testConfig(dir);
    const { upload } = await seedChat(config, "default", "Report");

    const result = await copyChatToWorkspace(config, {
      threadId: "thread-1",
      fromWorkspaceId: "default",
      toWorkspaceId: "default",
    });

    const threads = (await readWorkspaceChatStore(config, "default")).threads;
    expect(threads).toHaveLength(2);
    const copy = threads.find((t) => t.id === result.threadId)!;
    expect(copy.title).toBe("Report (copy)");
    const copiedPath = copy.messages[0]!.attachments![0]!.path;
    expect(copiedPath).not.toBe(upload.path);
    expect(fs.readFileSync(copiedPath, "utf8")).toBe("hello");
    const original = threads.find((t) => t.id === "thread-1")!;
    expect(original.messages[0]!.attachments![0]!.path).toBe(upload.path);
  });

  it("rejects unknown chats and workspaces", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "copy-"));
    tmpDirs.push(dir);
    const config = testConfig(dir);
    await expect(
      copyChatToWorkspace(config, {
        threadId: "missing",
        fromWorkspaceId: "default",
        toWorkspaceId: "default",
      }),
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      copyChatToWorkspace(config, {
        threadId: "x",
        fromWorkspaceId: "default",
        toWorkspaceId: "ws_0123456789abcdef",
      }),
    ).rejects.toMatchObject({ statusCode: 404 });
  });
});
