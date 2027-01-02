import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { BridgeConfig } from "./config.js";
import {
  appendWebThreadReview,
  finalizeOrphanedStreams,
  getChatSession,
  INTERRUPTED_BY_RESTART,
  readWorkspaceChatStore,
  listChatSessions,
  parseAgentTranscript,
  summarizeAgentTranscript,
  readChatStore,
  recordApiSession,
  mergeWebThreadPair,
  saveWebThreads,
  syncWebThreadFromChatRequest,
  writeChatStore,
  webThreadMessagesFromApiBody,
  type WebChatThread,
} from "./chat-store.js";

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
    chatOnlyWorkspace: true,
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

function makeTmpConfig(): BridgeConfig {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chat-store-"));
  tmpDirs.push(dir);
  return testConfig(dir);
}

describe("parseAgentTranscript", () => {
  it("extracts user query and merges assistant chunks", () => {
    const raw = [
      JSON.stringify({
        role: "user",
        message: {
          content: [
            {
              type: "text",
              text: "<user_query>\nhello world\n</user_query>",
            },
          ],
        },
      }),
      JSON.stringify({
        role: "assistant",
        message: { content: [{ type: "text", text: "Hi" }] },
      }),
      JSON.stringify({ type: "turn_ended", status: "success" }),
    ].join("\n");
    const messages = parseAgentTranscript(raw);
    expect(messages).toEqual([
      { role: "user", content: "hello world" },
      { role: "assistant", content: "Hi" },
    ]);
    const summary = summarizeAgentTranscript(raw);
    expect(summary.messageCount).toBe(2);
    expect(summary.firstUser).toBe("hello world");
  });
});

describe("chat store persistence", () => {
  it("mergeWebThreadPair keeps the thread with more history when timestamps tie", () => {
    const base: WebChatThread = {
      id: "t1",
      source: "web",
      title: null,
      pinned: false,
      createdAt: 1,
      updatedAt: 100,
      model: "",
      mode: "agent",
      messages: [{ role: "user", content: "a" }, { role: "assistant", content: "b" }],
    };
    const stale: WebChatThread = {
      ...base,
      messages: [{ role: "user", content: "a" }],
    };
    const merged = mergeWebThreadPair(stale, base);
    expect(merged.messages).toHaveLength(2);
  });

  it("saveWebThreads merges partial PUT without dropping other threads", async () => {
    const config = makeTmpConfig();
    const keep: WebChatThread = {
      id: "keep",
      source: "web",
      title: "Keep",
      pinned: false,
      createdAt: 1,
      updatedAt: 5000,
      model: "",
      mode: "agent",
      messages: [{ role: "user", content: "saved" }],
    };
    const dropAttempt: WebChatThread = {
      id: "touch",
      source: "web",
      title: null,
      pinned: true,
      createdAt: 2,
      updatedAt: 100,
      model: "x",
      mode: "agent",
      messages: [],
    };
    await saveWebThreads(config, { activeId: "keep", threads: [keep, dropAttempt] });
    await saveWebThreads(config, {
      activeId: "touch",
      threads: [{ ...dropAttempt, updatedAt: 200, pinned: true }],
    });
    const store = await readChatStore(config);
    expect(store.threads.map((t) => t.id).sort()).toEqual(["keep", "touch"]);
    expect(store.threads.find((t) => t.id === "keep")?.messages[0]?.content).toBe(
      "saved",
    );
    expect(store.threads.find((t) => t.id === "touch")?.pinned).toBe(true);
  });

  it("saves and lists web threads", async () => {
    const config = makeTmpConfig();
    const thread: WebChatThread = {
      id: "web-1",
      source: "web",
      title: "Test",
      pinned: false,
      createdAt: 1000,
      updatedAt: 2000,
      model: "auto",
      mode: "agent",
      messages: [{ role: "user", content: "ping" }],
    };
    await saveWebThreads(config, { activeId: "web-1", threads: [thread] });
    const store = await readChatStore(config);
    expect(store.threads).toHaveLength(1);
    const listed = await listChatSessions(config);
    expect(listed.activeId).toBe("web-1");
    expect(listed.threads[0]?.messages?.[0]?.content).toBe("ping");
    expect(listed.sessions.some((s) => s.id === "web-1" && s.source === "web")).toBe(
      true,
    );
    const compact = await listChatSessions(config, { compactThreads: true });
    expect(compact.compact).toBe(true);
    expect(compact.threads).toHaveLength(1);
    expect(compact.threads[0]?.messages).toBeUndefined();
    expect(compact.threads[0]?.id).toBe("web-1");
  });

  it("does not persist the New chat placeholder as a real title", async () => {
    const config = makeTmpConfig();
    const thread: WebChatThread = {
      id: "put-placeholder",
      source: "web",
      title: "New chat",
      pinned: false,
      createdAt: 1,
      updatedAt: 5,
      model: "",
      mode: "agent",
      messages: [{ role: "user", content: "hello from put" }],
    };
    await saveWebThreads(config, { threads: [thread] });
    const stored = await readChatStore(config);
    expect(stored.threads.find((t) => t.id === thread.id)?.title).toBeNull();
    const listed = await listChatSessions(config);
    expect(listed.sessions.find((s) => s.id === thread.id)?.title).toBe("hello from put");
    expect(listed.threads.find((t) => t.id === thread.id)?.title).toBeNull();
  });

  it("excludes zero-message sessions and sorts by createdAt", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chat-store-isolated-"));
    tmpDirs.push(dir);
    const isolatedHome = path.join(dir, "home");
    fs.mkdirSync(isolatedHome, { recursive: true });
    const prevHome = process.env.HOME;
    process.env.HOME = isolatedHome;
    const config = { ...testConfig(dir), configDirs: [isolatedHome] };
    const threads: WebChatThread[] = [
      {
        id: "old-with-msg",
        source: "web",
        title: "Old",
        pinned: false,
        createdAt: 1000,
        updatedAt: 9000,
        model: "",
        mode: "agent",
        messages: [{ role: "user", content: "a" }],
      },
      {
        id: "new-empty",
        source: "web",
        title: null,
        pinned: false,
        createdAt: 5000,
        updatedAt: 5000,
        model: "",
        mode: "agent",
        messages: [],
      },
      {
        id: "new-with-msg",
        source: "web",
        title: "New",
        pinned: false,
        createdAt: 3000,
        updatedAt: 1000,
        model: "",
        mode: "agent",
        messages: [{ role: "user", content: "b" }],
      },
    ];
    try {
      await saveWebThreads(config, { activeId: "new-empty", threads });
      const { sessions } = await listChatSessions(config);
      expect(sessions.map((s) => s.id)).toEqual(["new-with-msg", "old-with-msg"]);
      expect(sessions.every((s) => s.messageCount > 0)).toBe(true);
    } finally {
      process.env.HOME = prevHome;
    }
  });
});

describe("webThreadMessagesFromApiBody", () => {
  it("keeps attachment-only user messages", () => {
    const msgs = webThreadMessagesFromApiBody([
      {
        role: "user",
        content: "",
        attachments: [
          {
            name: "a.png",
            mimeType: "image/png",
            path: "/tmp/ws/.cursor-api-proxy/uploads/a.png",
          },
        ],
      },
    ]);
    expect(msgs).toHaveLength(1);
    expect(msgs[0].content).toBe("");
    expect(msgs[0].attachments?.[0]?.path).toContain("uploads/a.png");
  });

  it("extracts text from multipart content", () => {
    const msgs = webThreadMessagesFromApiBody([
      {
        role: "user",
        content: [
          { type: "text", text: "hello" },
          { type: "image_url", image_url: { url: "https://x/y" } },
        ],
      },
    ]);
    expect(msgs[0].content).toBe("hello");
  });
});

describe("syncWebThreadFromChatRequest", () => {
  it("persists attachments from chat sync", async () => {
    const config = makeTmpConfig();
    const threadId = "sync-att-thread";
    await syncWebThreadFromChatRequest(config, threadId, {
      messages: [
        {
          role: "user",
          content: "see file",
          attachments: [
            {
              name: "doc.pdf",
              mimeType: "application/pdf",
              path: path.join(config.workspace, ".cursor-api-proxy/uploads/u1.pdf"),
            },
          ],
        },
      ],
    });
    const store = await readChatStore(config);
    const thread = store.threads.find((t) => t.id === threadId);
    expect(thread?.messages[0]?.attachments?.[0]?.name).toBe("doc.pdf");
  });

  it("preserves attachments when sync payload omits them", async () => {
    const config = makeTmpConfig();
    const threadId = "sync-preserve";
    const filePath = path.join(config.workspace, ".cursor-api-proxy/uploads/keep.png");
    await syncWebThreadFromChatRequest(config, threadId, {
      messages: [
        {
          role: "user",
          content: "pic",
          attachments: [
            { name: "keep.png", mimeType: "image/png", path: filePath },
          ],
        },
      ],
    });
    await syncWebThreadFromChatRequest(config, threadId, {
      messages: [{ role: "user", content: "pic" }],
    });
    const store = await readChatStore(config);
    const thread = store.threads.find((t) => t.id === threadId);
    expect(thread?.messages[0]?.attachments?.[0]?.path).toBe(filePath);
  });

  it("preserves assistant timing and reasoning across a later sync", async () => {
    const config = makeTmpConfig();
    const threadId = "sync-timing";
    await syncWebThreadFromChatRequest(config, threadId, {
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: "hello" },
      ],
    });
    const store = await readChatStore(config);
    const thread = store.threads.find((t) => t.id === threadId);
    const assistant = thread?.messages.find((m) => m.role === "assistant");
    expect(assistant).toBeTruthy();
    assistant!.reasoning = "ponder";
    assistant!.durationMs = 4200;
    assistant!.thinkMs = 1500;
    assistant!.runInfo = "Claude/sonnet:plan";
    assistant!.ts = 1_700_000_000_000;
    await writeChatStore(config, store);

    await syncWebThreadFromChatRequest(config, threadId, {
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: "hello" },
        { role: "user", content: "again" },
      ],
    });
    const next = await readChatStore(config);
    const saved = next.threads.find((t) => t.id === threadId)?.messages.find((m) => m.role === "assistant");
    expect(saved?.reasoning).toBe("ponder");
    expect(saved?.durationMs).toBe(4200);
    expect(saved?.thinkMs).toBe(1500);
    expect(saved?.runInfo).toBe("Claude/sonnet:plan");
    expect(saved?.ts).toBe(1_700_000_000_000);
  });

  it("keeps the model label of a stopped reply whose stored text no longer matches", async () => {
    const config = makeTmpConfig();
    const threadId = "sync-stopped-runinfo";
    await syncWebThreadFromChatRequest(config, threadId, {
      messages: [{ role: "user", content: "hi" }],
    });
    await syncWebThreadFromChatRequest(config, threadId, {
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: "partial reply", runInfo: "Cursor/m1:agent" },
        { role: "user", content: "again" },
      ],
    });
    const saved = (await readChatStore(config)).threads
      .find((t) => t.id === threadId)
      ?.messages.find((m) => m.role === "assistant");
    expect(saved?.runInfo).toBe("Cursor/m1:agent");
  });

  it("keeps stored reviews on an assistant reply across a later sync", async () => {
    const config = makeTmpConfig();
    const threadId = "sync-reviews";
    await syncWebThreadFromChatRequest(config, threadId, {
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: "hello" },
      ],
    });
    const store = await readChatStore(config);
    const assistant = store.threads.find((t) => t.id === threadId)?.messages.find((m) => m.role === "assistant");
    assistant!.reviews = [
      {
        reviewer: {
          account: "a",
          provider: "cursor",
          model: "m",
          mode: "ask",
          workspaceAccess: "none",
          promptSource: "builtin",
        },
        ts: 1,
        review: { scores: { correctness: 8 }, overall: 8, verdict: "adopt", issues: [] },
      },
    ];
    await writeChatStore(config, store);

    await syncWebThreadFromChatRequest(config, threadId, {
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: "hello" },
        { role: "user", content: "again" },
      ],
    });
    const next = await readChatStore(config);
    const saved = next.threads.find((t) => t.id === threadId)?.messages.find((m) => m.role === "assistant");
    expect(saved?.reviews?.[0]?.review?.overall).toBe(8);
  });

  it("appends a review to the matching reply and survives a later sync", async () => {
    const config = makeTmpConfig();
    const threadId = "append-review";
    await syncWebThreadFromChatRequest(config, threadId, {
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: "hello" },
      ],
    });
    const run = {
      reviewer: {
        account: "a",
        provider: "cursor" as const,
        model: "m",
        mode: "ask" as const,
        workspaceAccess: "none" as const,
        promptSource: "builtin" as const,
      },
      ts: 1,
      review: { scores: {}, overall: 7, verdict: "adopt" as const, issues: [] },
    };
    expect(await appendWebThreadReview(config, threadId, undefined, { content: " hello " }, run)).toBe(true);
    expect(await appendWebThreadReview(config, threadId, undefined, { content: "other" }, run)).toBe(false);
    expect(await appendWebThreadReview(config, "missing", undefined, { content: "hello" }, run)).toBe(false);

    await syncWebThreadFromChatRequest(config, threadId, {
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: "hello" },
        { role: "user", content: "again" },
      ],
    });
    const saved = (await readChatStore(config)).threads
      .find((t) => t.id === threadId)
      ?.messages.find((m) => m.role === "assistant");
    expect(saved?.reviews).toHaveLength(1);
  });

  it("keeps earlier replies and adds a streaming candidate on a compare sync", async () => {
    const config = makeTmpConfig();
    const threadId = "sync-compare";
    await syncWebThreadFromChatRequest(config, threadId, {
      messages: [
        { role: "user", content: "q1" },
        { role: "assistant", content: "a1" },
        { role: "user", content: "q2" },
        { role: "assistant", content: "a2" },
      ],
    });
    await syncWebThreadFromChatRequest(config, threadId, {
      compare: true,
      messages: [
        { role: "user", content: "q1" },
        { role: "assistant", content: "a1" },
        { role: "user", content: "q2" },
        { role: "assistant", content: "a2", candidate: true },
      ],
    });
    const store = await readChatStore(config);
    const msgs = store.threads.find((t) => t.id === threadId)!.messages;
    expect(msgs.map((m) => m.content)).toEqual(["q1", "a1", "q2", "a2", ""]);
    expect(msgs.map((m) => !!m.candidate)).toEqual([false, false, false, true, true]);
    expect(msgs[4]?.streaming).toBe(true);
  });

  it("keeps unpicked options and the picked flag when the thread is synced", async () => {
    const config = makeTmpConfig();
    const threadId = "sync-picked";
    await syncWebThreadFromChatRequest(config, threadId, {
      messages: [
        { role: "user", content: "q1" },
        { role: "assistant", content: "a1", candidate: true },
        { role: "assistant", content: "a1b", candidate: true, picked: true },
        { role: "user", content: "q2" },
      ],
    });
    const store = await readChatStore(config);
    const msgs = store.threads.find((t) => t.id === threadId)!.messages;
    expect(msgs.map((m) => m.content)).toEqual(["q1", "a1", "a1b", "q2"]);
    expect(msgs.map((m) => !!m.picked)).toEqual([false, false, true, false]);
    expect(msgs.map((m) => !!m.candidate)).toEqual([false, true, true, false]);
  });

  it("names a new web thread from the first user message", async () => {
    const config = makeTmpConfig();
    const threadId = "sync-title";
    await syncWebThreadFromChatRequest(config, threadId, {
      messages: [{ role: "user", content: "Fix the sidebar title" }],
    });
    const store = await readChatStore(config);
    expect(store.threads.find((t) => t.id === threadId)?.title).toBe("Fix the sidebar title");

    const thread = store.threads.find((t) => t.id === threadId);
    expect(thread).toBeTruthy();
    thread!.title = "Custom";
    await writeChatStore(config, store);
    await syncWebThreadFromChatRequest(config, threadId, {
      messages: [
        { role: "user", content: "Fix the sidebar title" },
        { role: "user", content: "follow up" },
      ],
    });
    const kept = await readChatStore(config);
    expect(kept.threads.find((t) => t.id === threadId)?.title).toBe("Custom");
  });

  it("replaces a stored New chat placeholder and does not list it as the title", async () => {
    const config = makeTmpConfig();
    const thread: WebChatThread = {
      id: "placeholder",
      source: "web",
      title: "New chat",
      pinned: false,
      createdAt: 1,
      updatedAt: 2,
      model: "",
      mode: "agent",
      messages: [{ role: "user", content: "UI 加强: chat 标题" }],
    };
    await writeChatStore(config, {
      version: 1,
      activeId: thread.id,
      threads: [thread],
      apiSessions: [],
    });
    const listed = await listChatSessions(config);
    expect(listed.sessions.find((s) => s.id === thread.id)?.title).toBe("UI 加强: chat 标题");
    expect(listed.threads.find((t) => t.id === thread.id)?.title).toBeNull();

    await syncWebThreadFromChatRequest(config, thread.id, {
      messages: [{ role: "user", content: "UI 加强: chat 标题" }],
    });
    const stored = await readChatStore(config);
    expect(stored.threads.find((t) => t.id === thread.id)?.title).toBe("UI 加强: chat 标题");
  });

  it("keeps server turn timing when a newer snapshot omits it", () => {
    const base = {
      id: "t",
      source: "web" as const,
      title: null,
      pinned: false,
      createdAt: 1,
      updatedAt: 10,
      model: "",
      mode: "agent",
    };
    const server: WebChatThread = {
      ...base,
      messages: [
        { role: "user", content: "hi", ts: 1 },
        {
          role: "assistant",
          content: "hello",
          reasoning: "hmm",
          durationMs: 4200,
          thinkMs: 1500,
          ts: 9,
        },
      ],
    };
    const client: WebChatThread = {
      ...base,
      updatedAt: 20,
      messages: [
        { role: "user", content: "hi", ts: 1 },
        { role: "assistant", content: "hello", reasoning: "hmm", ts: 20 },
      ],
    };
    const merged = mergeWebThreadPair(server, client);
    const assistant = merged.messages.find((m) => m.role === "assistant");
    expect(merged.updatedAt).toBe(20);
    expect(assistant?.durationMs).toBe(4200);
    expect(assistant?.thinkMs).toBe(1500);
    expect(assistant?.ts).toBe(20);
  });
});

describe("finalizeOrphanedStreams", () => {
  it("marks streaming assistant replies in every workspace as interrupted", async () => {
    const config = makeTmpConfig();
    const storesDir = path.join(path.dirname(config.sessionsLogPath), "chat-stores");
    fs.mkdirSync(storesDir, { recursive: true });
    const thread = (id: string, messages: WebChatThread["messages"]) => ({
      id,
      source: "web",
      title: null,
      pinned: false,
      createdAt: 1,
      updatedAt: 2,
      model: "",
      mode: "agent",
      messages,
    });
    fs.writeFileSync(
      path.join(storesDir, "default.json"),
      JSON.stringify({
        version: 1,
        activeId: null,
        threads: [
          thread("t1", [
            { role: "user", content: "q" },
            { role: "assistant", content: "partial answer", streaming: true },
          ]),
          thread("t2", [
            { role: "user", content: "q" },
            { role: "assistant", content: "done" },
          ]),
        ],
      }),
    );
    fs.writeFileSync(
      path.join(storesDir, "ws_4e1bf123aa4fca0a.json"),
      JSON.stringify({
        version: 1,
        activeId: null,
        threads: [
          thread("t3", [
            { role: "user", content: "q" },
            { role: "assistant", content: "a", candidate: true, picked: true },
            { role: "assistant", content: "", candidate: true, streaming: true },
          ]),
        ],
      }),
    );

    expect(await finalizeOrphanedStreams(config)).toBe(2);

    const def = (await readWorkspaceChatStore(config, "default")).threads;
    expect(def[0]!.messages[1]).toMatchObject({
      content: "partial answer",
      streaming: false,
      error: true,
      errorDetail: INTERRUPTED_BY_RESTART,
    });
    expect(def[1]!.messages[1]).toEqual({ role: "assistant", content: "done" });
    const ws = (await readWorkspaceChatStore(config, "ws_4e1bf123aa4fca0a")).threads;
    expect(ws[0]!.messages[2]).toMatchObject({
      content: "(interrupted)",
      streaming: false,
      error: true,
      candidate: true,
    });

    expect(await finalizeOrphanedStreams(config)).toBe(0);
  });
});

describe("per-workspace chat stores", () => {
  it("migrates a legacy chat-store.json into the default workspace once", async () => {
    const config = makeTmpConfig();
    const dir = path.dirname(config.sessionsLogPath);
    const legacy = path.join(dir, "chat-store.json");
    fs.writeFileSync(
      legacy,
      JSON.stringify({
        version: 1,
        activeId: "t1",
        threads: [
          {
            id: "t1",
            source: "web",
            title: "Old",
            pinned: false,
            createdAt: 1,
            updatedAt: 2,
            model: "",
            mode: "agent",
            messages: [{ role: "user", content: "hi" }],
          },
        ],
        apiSessions: [
          {
            id: "api1",
            source: "api",
            api: "chat",
            apiPath: "/v1/chat/completions",
            title: "API",
            createdAt: 1,
            updatedAt: 2,
            messages: [{ role: "user", content: "q" }],
          },
        ],
      }),
    );
    const store = await readChatStore(config);
    expect(store.activeId).toBe("t1");
    expect(store.threads.map((t) => t.id)).toEqual(["t1"]);
    expect(store.apiSessions.map((s) => s.id)).toEqual(["api1"]);
    expect(fs.existsSync(legacy)).toBe(false);
    expect(fs.existsSync(`${legacy}.migrated`)).toBe(true);
    expect(fs.existsSync(path.join(dir, "chat-stores", "default.json"))).toBe(true);
    const again = await readChatStore(config);
    expect(again.threads).toHaveLength(1);
    expect(fs.existsSync(`${legacy}.migrated`)).toBe(true);
  });

  it("reads and lists only the requested workspace", async () => {
    const { createWorkspace } = await import("./workspaces.js");
    const config = makeTmpConfig();
    const research = await createWorkspace(config, "Research");
    const thread = (id: string): WebChatThread => ({
      id,
      source: "web",
      title: id,
      pinned: false,
      createdAt: 1,
      updatedAt: 2,
      model: "",
      mode: "agent",
      messages: [{ role: "user", content: id }],
    });
    await saveWebThreads(config, { activeId: "a", threads: [thread("a")] });
    await saveWebThreads(config, {
      workspaceId: research.id,
      activeId: "b",
      threads: [thread("b")],
    });
    await recordApiSession(config, {
      api: "chat",
      apiPath: "/v1/chat/completions",
      messages: [{ role: "user", content: "from api" }],
      assistantText: "ok",
      cwd: path.join(config.workspace, "sub"),
    });
    const { userWorkspacesRoot } = await import("./workspaces.js");
    const researchDir = path.join(userWorkspacesRoot(config), research.id);
    fs.mkdirSync(researchDir, { recursive: true });
    await recordApiSession(config, {
      api: "chat",
      apiPath: "/v1/chat/completions",
      messages: [{ role: "user", content: "to research" }],
      assistantText: "ok",
      cwd: researchDir,
    });
    const def = await listChatSessions(config, { workspaceId: "default" });
    const other = await listChatSessions(config, { workspaceId: research.id });
    expect(def.threads.map((t) => t.id)).toEqual(["a"]);
    expect(def.activeId).toBe("a");
    expect(other.threads.map((t) => t.id)).toEqual(["b"]);
    expect(other.activeId).toBe("b");
    expect(def.sessions.some((s) => s.source === "api" && s.cwd?.endsWith("sub"))).toBe(true);
    expect(def.sessions.filter((s) => s.source === "api")).toHaveLength(1);
    expect(other.sessions.filter((s) => s.source === "api").map((s) => s.cwd)).toEqual([researchDir]);
  });

  it("labels API session replies with Provider/model:mode", async () => {
    const config = makeTmpConfig();
    await recordApiSession(config, {
      api: "chat",
      apiPath: "/v1/chat/completions",
      model: "sonnet-4",
      mode: "agent",
      provider: "claude",
      messages: [{ role: "user", content: "hi" }],
      assistantText: "hello",
      sessionId: "api_runinfo",
    });
    await recordApiSession(config, {
      api: "chat",
      apiPath: "/v1/chat/completions",
      messages: [{ role: "user", content: "hi" }],
      assistantText: "hello",
      sessionId: "api_runinfo_default",
      mode: "agent",
    });
    const claude = await getChatSession(config, "api_runinfo");
    expect(claude?.messages?.find((m) => m.role === "assistant")?.runInfo).toBe("Claude/sonnet-4:agent");
    expect(claude?.messages?.find((m) => m.role === "user")?.runInfo).toBeUndefined();
    const plain = await getChatSession(config, "api_runinfo_default");
    expect(plain?.messages?.find((m) => m.role === "assistant")?.runInfo).toBe("Cursor/default:agent");
  });

  it("updates one API session across turns of a tool-calling conversation", async () => {
    const config = makeTmpConfig();
    const sessionId = "api_conversation";
    await recordApiSession(config, {
      api: "chat",
      apiPath: "/v1/chat/completions",
      messages: [{ role: "user", content: "list workspaces" }],
      assistantText: "Checking.",
      sessionId,
    });
    await recordApiSession(config, {
      api: "chat",
      apiPath: "/v1/chat/completions",
      messages: [
        { role: "user", content: "list workspaces" },
        { role: "assistant", content: "Checking." },
        { role: "tool", content: "[\"a\",\"b\"]" },
      ],
      assistantText: "Workspaces: a, b",
      sessionId,
    });
    const { sessions } = await listChatSessions(config);
    const api = sessions.filter((s) => s.source === "api");
    expect(api.map((s) => s.id)).toEqual([sessionId]);
    const stored = await getChatSession(config, sessionId);
    expect(stored?.messages?.map((m) => [m.role, m.content])).toEqual([
      ["user", "list workspaces"],
      ["assistant", "Checking."],
      ["assistant", "Workspaces: a, b"],
    ]);
  });

  it("lists host CLI history when the adopted account dir has no sessions", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "chat-host-cli-"));
    tmpDirs.push(home);
    const prevHome = process.env.HOME;
    const prevXdg = process.env.XDG_CONFIG_HOME;
    const prevConfigDir = process.env.CURSOR_CONFIG_DIR;
    process.env.HOME = home;
    delete process.env.XDG_CONFIG_HOME;
    delete process.env.CURSOR_CONFIG_DIR;
    try {
      const account = path.join(home, ".cursor-api-proxy", "accounts", "adopted");
      fs.mkdirSync(account, { recursive: true });
      const cursor = path.join(home, ".cursor");
      const transcriptId = "11111111-1111-1111-1111-111111111111";
      const transcriptDir = path.join(
        cursor,
        "projects",
        "home-proj",
        "agent-transcripts",
        transcriptId,
      );
      fs.mkdirSync(transcriptDir, { recursive: true });
      fs.writeFileSync(
        path.join(transcriptDir, `${transcriptId}.jsonl`),
        `${JSON.stringify({
          role: "user",
          message: {
            content: [{ type: "text", text: "<user_query>\nfrom cli\n</user_query>" }],
          },
        })}\n`,
      );

      const acpId = "22222222-2222-2222-2222-222222222222";
      const acpDir = path.join(cursor, "acp-sessions", acpId);
      fs.mkdirSync(acpDir, { recursive: true });
      fs.writeFileSync(
        path.join(acpDir, "meta.json"),
        JSON.stringify({ cwd: "/work", title: "ACP title" }),
      );
      fs.writeFileSync(path.join(acpDir, "store.db"), "");

      const emptyId = "44444444-4444-4444-4444-444444444444";
      const emptyDir = path.join(cursor, "acp-sessions", emptyId);
      fs.mkdirSync(emptyDir, { recursive: true });
      fs.writeFileSync(
        path.join(emptyDir, "meta.json"),
        JSON.stringify({ cwd: "/work" }),
      );

      const cliId = "33333333-3333-3333-3333-333333333333";
      const chatDir = path.join(cursor, "chats", "abcd", cliId);
      fs.mkdirSync(chatDir, { recursive: true });
      fs.writeFileSync(
        path.join(chatDir, "meta.json"),
        JSON.stringify({
          cwd: "/work",
          title: "CLI title",
          hasConversation: true,
          createdAtMs: 10,
          updatedAtMs: 20,
        }),
      );

      const config = {
        ...testConfig(path.join(home, "state")),
        configDirs: [account],
      };
      const { sessions } = await listChatSessions(config);
      expect(sessions.map((s) => s.id).sort()).toEqual([cliId, transcriptId].sort());
      expect(sessions.find((s) => s.id === cliId)?.source).toBe("cli");
      expect(sessions.find((s) => s.id === cliId)?.title).toBe("CLI title");
      expect(sessions.find((s) => s.id === transcriptId)?.source).toBe("cli");
      // ACP store.db is not loaded into Web Chat, so the row would open empty.
      expect(sessions.find((s) => s.id === acpId)).toBeUndefined();
      expect(sessions.find((s) => s.id === emptyId)).toBeUndefined();
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevXdg;
      if (prevConfigDir === undefined) delete process.env.CURSOR_CONFIG_DIR;
      else process.env.CURSOR_CONFIG_DIR = prevConfigDir;
    }
  });
});
