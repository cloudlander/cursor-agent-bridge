import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  claudeMcpServersConfig,
  prepareClaudeMcpDir,
  stripTerminalEscapes,
} from "./claude-mcp.js";
import { extractMcpLoginUrl, isMcpLoginUrlComplete } from "./plugins/mcp-login.js";
import { createClaudeRunConfigDir } from "./run-config-dir.js";

const dirs: string[] = [];
function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-mcp-test-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("stripTerminalEscapes", () => {
  it("leaves the URL a pty prints inside an OSC 8 hyperlink", () => {
    const url = "https://auth.example.com/authorize?client_id=a&state=s";
    const raw = [
      'Starting authentication for "x"…\r\n',
      "Visit this URL to authorize:\r\n",
      `  \u001b]8;;${url}\u0007${url}\u001b]8;;\u0007\r\n`,
      "\u001b[?25hOr paste the redirect URL here: ",
    ].join("");
    expect(extractMcpLoginUrl(stripTerminalEscapes(raw))).toBe(url);
  });
});

describe("long pty authorize URL split across chunks", () => {
  const url = `https://auth.example.com/authorize?client_id=a&scope=${"read%3Ame+".repeat(300)}&state=s`;
  const frame = (u: string) => `  \u001b]8;;${u}\u0007${u}\u001b]8;;\u0007\r\n`;
  const full = `Visit this URL to authorize:\r\n${frame(url)}Waiting for authorization…\r\n`;

  it("reports the URL incomplete while it ends the buffer, complete once more output follows", () => {
    // First chunk ends inside the visible copy of the URL (after the OSC 8 target).
    const cut = full.indexOf("\u0007") + 1 + 40;
    const first = stripTerminalEscapes(full.slice(0, cut));
    expect(extractMcpLoginUrl(first)).not.toBe(url);
    expect(isMcpLoginUrlComplete(first)).toBe(false);

    const all = stripTerminalEscapes(full);
    expect(extractMcpLoginUrl(all)).toBe(url);
    expect(isMcpLoginUrlComplete(all)).toBe(true);
  });
});

describe("claudeMcpServersConfig", () => {
  it("maps ACP servers to the shape the ACP adapter gives Claude", () => {
    expect(
      claudeMcpServersConfig([
        { type: "http", name: "h", url: "https://h/mcp", headers: [{ name: "A", value: "b" }] },
        { type: "sse", name: "s", url: "https://s/sse" },
        { type: "stdio", name: "c", command: "node", args: ["x.js"], env: [{ name: "K", value: "v" }] },
      ]),
    ).toEqual({
      h: { type: "http", url: "https://h/mcp", headers: { A: "b" } },
      s: { type: "sse", url: "https://s/sse" },
      c: { type: "stdio", command: "node", args: ["x.js"], env: { K: "v" } },
    });
  });
});

describe("Claude run config dir", () => {
  function newAccount(): { account: string; template: string } {
    const account = tmp();
    const template = path.join(account, "claude-home");
    fs.mkdirSync(template);
    return { account, template };
  }

  it("lists the servers in .claude.json and keeps the template's credentials", () => {
    const { account, template } = newAccount();
    fs.writeFileSync(
      path.join(template, ".credentials.json"),
      JSON.stringify({ mcpOAuth: { "s|1": { accessToken: "old" } } }),
    );
    const run = prepareClaudeMcpDir(account, [{ type: "http", name: "s", url: "https://s/mcp" }]);
    const claudeJson = JSON.parse(fs.readFileSync(path.join(run.dir, ".claude.json"), "utf8"));
    expect(claudeJson.mcpServers).toEqual({ s: { type: "http", url: "https://s/mcp" } });
    expect(fs.existsSync(path.join(run.dir, ".credentials.json"))).toBe(true);
    run.dispose();
    expect(fs.existsSync(run.dir)).toBe(false);
  });

  it("saves MCP OAuth entries a run created or refreshed back to the template", () => {
    const { template } = newAccount();
    fs.writeFileSync(
      path.join(template, ".credentials.json"),
      JSON.stringify({
        other: 1,
        mcpOAuth: { "kept|1": { accessToken: "k" }, "old|2": { accessToken: "old" } },
      }),
    );
    const run = createClaudeRunConfigDir(template);
    fs.writeFileSync(
      path.join(run.dir, ".credentials.json"),
      JSON.stringify({
        mcpOAuth: { "kept|1": { accessToken: "k" }, "old|2": { accessToken: "new" }, "fresh|3": { accessToken: "f" } },
      }),
    );
    run.dispose();
    const saved = JSON.parse(fs.readFileSync(path.join(template, ".credentials.json"), "utf8"));
    expect(saved.other).toBe(1);
    expect(saved.mcpOAuth).toEqual({
      "kept|1": { accessToken: "k" },
      "old|2": { accessToken: "new" },
      "fresh|3": { accessToken: "f" },
    });
  });

  it("does not write the template when a run changed no MCP OAuth entry", () => {
    const { template } = newAccount();
    const run = createClaudeRunConfigDir(template);
    run.dispose();
    expect(fs.existsSync(path.join(template, ".credentials.json"))).toBe(false);
  });
});
