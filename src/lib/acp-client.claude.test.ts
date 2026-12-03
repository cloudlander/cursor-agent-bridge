import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { runAcpSync } from "./acp-client.js";
import { acpSessionModelState } from "./acp-model.js";

/** session/new as claude-agent-acp 0.114.0 returns it: no `models`, a model select. */
const CLAUDE_SESSION = {
  sessionId: "s-1",
  modes: {
    currentModeId: "auto",
    availableModes: [
      { id: "default", name: "Manual" },
      { id: "plan", name: "Plan" },
      { id: "auto", name: "Auto" },
    ],
  },
  configOptions: [
    {
      id: "model",
      category: "model",
      type: "select",
      currentValue: "default",
      options: [
        { value: "default", name: "Default (recommended)" },
        { value: "opus", name: "Opus 5.5" },
        { value: "sonnet", name: "Sonnet 5.5" },
      ],
    },
    {
      id: "effort",
      category: "thought_level",
      type: "select",
      currentValue: "default",
      options: [{ value: "default" }, { value: "low" }, { value: "high" }],
    },
    {
      id: "fast",
      category: "speed",
      type: "select",
      currentValue: "off",
      options: [{ value: "off" }, { value: "on" }],
    },
  ],
};

const FAKE_AGENT = `
const fs = require("node:fs");
const readline = require("node:readline");
const record = process.env.RECORD_FILE;
const session = ${JSON.stringify(CLAUDE_SESSION)};
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  fs.appendFileSync(record, JSON.stringify({ method: msg.method, params: msg.params }) + "\\n");
  switch (msg.method) {
    case "initialize": return send({ id: msg.id, result: { protocolVersion: 1, authMethods: [] } });
    case "session/new": return send({ id: msg.id, result: session });
    case "session/set_config_option": return send({ id: msg.id, result: { configOptions: session.configOptions } });
    case "session/set_mode": return send({ id: msg.id, result: {} });
    case "session/prompt":
      send({ method: "session/update", params: { sessionId: "s-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi from claude" } } } });
      return send({ id: msg.id, result: { stopReason: "end_turn" } });
    default: return send({ id: msg.id, error: { code: -32601, message: "unknown " + msg.method } });
  }
});
`;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("acpSessionModelState", () => {
  it("builds the catalog from the model select", () => {
    expect(acpSessionModelState(CLAUDE_SESSION)?.models).toEqual({
      currentModelId: "default",
      availableModels: [
        { modelId: "default", name: "Default (recommended)" },
        { modelId: "opus", name: "Opus 5.5" },
        { modelId: "sonnet", name: "Sonnet 5.5" },
      ],
    });
  });

  it("keeps a Cursor `models` catalog untouched", () => {
    const cursor = {
      models: { currentModelId: "a", availableModels: [{ modelId: "a", name: "A" }] },
      configOptions: CLAUDE_SESSION.configOptions,
    };
    expect(acpSessionModelState(cursor)).toBe(cursor);
  });
});

describe("runAcpSync against a Claude-shaped agent", () => {
  it("skips authenticate, sets model options and the session mode", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fake-claude-acp-"));
    dirs.push(dir);
    const script = path.join(dir, "agent.cjs");
    const record = path.join(dir, "record.jsonl");
    fs.writeFileSync(script, FAKE_AGENT);

    const out = await runAcpSync(process.execPath, [script], "hello", {
      cwd: dir,
      timeoutMs: 20_000,
      env: { RECORD_FILE: record },
      model: "sonnet-high-fast",
      strictModel: true,
      skipAuthenticate: true,
      sessionModeId: "default",
    });

    expect(out).toMatchObject({ code: 0, stdout: "hi from claude" });
    const calls = fs
      .readFileSync(record, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method: string; params: Record<string, unknown> });
    expect(calls.map((c) => c.method)).toEqual([
      "initialize",
      "session/new",
      "session/set_config_option",
      "session/set_config_option",
      "session/set_config_option",
      "session/set_mode",
      "session/prompt",
    ]);
    expect(calls.slice(2, 5).map((c) => [c.params.configId, c.params.value])).toEqual([
      ["model", "sonnet"],
      ["effort", "high"],
      ["fast", "on"],
    ]);
    expect(calls[5]!.params).toEqual({ sessionId: "s-1", modeId: "default" });
  });
});
