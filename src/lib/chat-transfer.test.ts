import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Window } from "happy-dom";
import { beforeAll, describe, expect, it } from "vitest";

const root = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));

type Parsed = { title: string; model: string; mode: string; messages: Array<Record<string, unknown>> };
type ChatTransfer = {
  chatToJson: (thread: unknown, title: string, opts?: { includeReasoning?: boolean }) => string;
  chatToMarkdown: (thread: unknown, title: string, opts?: { includeReasoning?: boolean }) => string;
  parseChatJson: (text: string) => Parsed;
  parseChatMarkdown: (text: string) => Parsed;
  parseChatFile: (filename: string, text: string) => Parsed;
  exportFileName: (title: string, ext: string) => string;
};

let t: ChatTransfer;

beforeAll(() => {
  const window = new Window();
  (globalThis as Record<string, unknown>).window = window;
  new Function(readFileSync(path.join(root, "public/chat-transfer.js"), "utf8")).call(window);
  t = (window as unknown as { ChatTransfer: ChatTransfer }).ChatTransfer;
});

const thread = {
  model: "m1",
  mode: "plan",
  messages: [
    { role: "user", content: "hello", attachments: [{ name: "a.txt", path: "/x/a.txt" }] },
    { role: "assistant", content: "hi", runInfo: "Cursor/m1:plan", candidate: true, picked: true, reasoning: "step one\nstep two", thinkMs: 1200 },
    { role: "assistant", content: "partial", streaming: true },
  ],
};

describe("chat JSON export", () => {
  it("round-trips messages, drops streaming ones and attachment paths", () => {
    const parsed = t.parseChatJson(t.chatToJson(thread, "My chat"));
    expect(parsed).toMatchObject({ title: "My chat", model: "m1", mode: "plan" });
    expect(parsed.messages).toEqual([
      { role: "user", content: "hello\n\n[Attached: a.txt]" },
      { role: "assistant", content: "hi", runInfo: "Cursor/m1:plan", candidate: true, picked: true, thinkMs: 1200 },
    ]);
  });

  it("keeps the reasoning trace only when asked", () => {
    const without = t.parseChatJson(t.chatToJson(thread, "T"));
    expect(without.messages[1]).not.toHaveProperty("reasoning");
    const withReasoning = t.parseChatJson(t.chatToJson(thread, "T", { includeReasoning: true }));
    expect(withReasoning.messages[1]).toMatchObject({ reasoning: "step one\nstep two", thinkMs: 1200 });
  });

  it("rejects files that are not chat exports", () => {
    expect(() => t.parseChatJson("nope")).toThrow(/valid JSON/);
    expect(() => t.parseChatJson('{"format":"other"}')).toThrow(/Cursor Bridge chat/);
    expect(() => t.parseChatJson('{"format":"cursor-bridge-chat","version":2,"messages":[]}')).toThrow(/version/);
    expect(() =>
      t.parseChatJson('{"format":"cursor-bridge-chat","version":1,"messages":[{"role":"system","content":"x"}]}'),
    ).toThrow(/Invalid message #1/);
    expect(() => t.parseChatJson('{"format":"cursor-bridge-chat","version":1,"messages":[]}')).toThrow(/no messages/);
  });
});

describe("chat Markdown import", () => {
  it("reads what the Markdown export writes", () => {
    const parsed = t.parseChatMarkdown(t.chatToMarkdown(thread, "My chat"));
    expect(parsed.title).toBe("My chat");
    expect(parsed.messages).toEqual([
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
    ]);
  });

  it("includes the reasoning trace only when asked", () => {
    const plain = t.chatToMarkdown(thread, "T");
    expect(plain).not.toContain("step one");
    const withReasoning = t.chatToMarkdown(thread, "T", { includeReasoning: true });
    expect(withReasoning).toContain("> **Thought process**");
    expect(withReasoning).toContain("> step one\n> step two");
    expect(withReasoning).toContain("## Agent");
  });

  it("does not split on section-looking lines inside code fences", () => {
    const md = "# T\n\n## You\n\n```\n## Agent\n```\n\n## Agent\n\nreply\n";
    const parsed = t.parseChatMarkdown(md);
    expect(parsed.messages).toEqual([
      { role: "user", content: "```\n## Agent\n```" },
      { role: "assistant", content: "reply" },
    ]);
  });

  it("accepts ## User and ## Assistant headings", () => {
    const md = "## User\n\nhello\n\n## Assistant\n\nhi\n\n## user:\n\nmore\n";
    expect(t.parseChatMarkdown(md).messages).toEqual([
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
      { role: "user", content: "more" },
    ]);
  });

  it("rejects text without sections", () => {
    expect(() => t.parseChatMarkdown("just text")).toThrow(/sections/);
  });
});

describe("file helpers", () => {
  it("picks the reader from the extension or content and builds safe file names", () => {
    expect(t.parseChatFile("x.md", "## You\n\nhi").messages).toHaveLength(1);
    expect(t.parseChatFile("x.txt", t.chatToJson(thread, "T")).title).toBe("T");
    expect(t.exportFileName("a b/c", "json")).toBe("a_b_c.json");
    expect(t.exportFileName("", "md")).toBe("chat.md");
  });
});
