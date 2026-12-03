import * as fs from "node:fs";
import * as path from "node:path";
import { debuglog } from "node:util";

import type { AcpMcpServer } from "./acp-connection.js";
import type { BridgeConfig } from "./config.js";
import { mcpServersForAcp } from "./mcp-acp-bridge.js";
import { listSharedSkillDirs, parseFrontmatter } from "./tools-manager.js";

const debugContext = debuglog("cursor-api-proxy:config");

/** Keeps a huge AGENTS.md or rule set from filling the context window. */
const MAX_CONTEXT_BYTES = 128 * 1024;

/** Tools a chat-only run must not use: it may read and answer, not change files or run commands. */
const CHAT_ONLY_DENY = ["Bash", "Edit", "MultiEdit", "Write", "NotebookEdit"];

function readText(file: string): string | undefined {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() && !stat.isSymbolicLink()) return undefined;
    return fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

/** Body of a rule file without its `---` frontmatter. */
function ruleBody(content: string): string {
  const m = content.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/);
  return (m ? content.slice(m[0].length) : content).trim();
}

/** `alwaysApply` Cursor rules in `.cursor/rules/`; Claude has no equivalent file. */
function alwaysApplyRules(workspaceDir: string): Array<{ name: string; body: string }> {
  const dir = path.join(workspaceDir, ".cursor", "rules");
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => /\.(mdc|md)$/.test(n)).sort();
  } catch {
    return [];
  }
  const rules: Array<{ name: string; body: string }> = [];
  for (const name of names) {
    const content = readText(path.join(dir, name));
    if (!content) continue;
    const fm = parseFrontmatter(content);
    if (fm?.alwaysApply?.trim().toLowerCase() !== "true") continue;
    const body = ruleBody(content);
    if (body) rules.push({ name, body });
  }
  return rules;
}

/**
 * Claude reads `CLAUDE.md`, not AGENTS.md. The run's private config dir
 * carries the workspace instructions, so the user's workspace stays clean.
 */
export function buildClaudeMemory(workspaceDir: string): string | undefined {
  const sections: string[] = [];
  const agents = readText(path.join(workspaceDir, "AGENTS.md"))?.trim();
  if (agents) sections.push(`## AGENTS.md\n\n${agents}`);
  for (const rule of alwaysApplyRules(workspaceDir)) {
    sections.push(`## Cursor rule: ${rule.name}\n\n${rule.body}`);
  }
  if (!sections.length) return undefined;
  let text = [
    `# Workspace instructions`,
    `These come from ${workspaceDir}. Follow them as project instructions.`,
    ...sections,
  ].join("\n\n");
  if (Buffer.byteLength(text) > MAX_CONTEXT_BYTES) {
    text = `${Buffer.from(text).subarray(0, MAX_CONTEXT_BYTES).toString("utf8")}\n\n[truncated]`;
  }
  return `${text}\n`;
}

function linkSkills(runConfigDir: string): void {
  const skills = listSharedSkillDirs();
  if (!skills.length) return;
  const root = path.join(runConfigDir, "skills");
  fs.mkdirSync(root, { recursive: true });
  for (const { name, dir } of skills) {
    const dest = path.join(root, name);
    fs.rmSync(dest, { recursive: true, force: true });
    fs.symlinkSync(dir, dest, "dir");
  }
}

function denyChatOnlyTools(runConfigDir: string): void {
  const file = path.join(runConfigDir, "settings.json");
  let settings: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) settings = parsed;
  } catch {
    /* no template settings */
  }
  const permissions =
    settings.permissions && typeof settings.permissions === "object"
      ? (settings.permissions as Record<string, unknown>)
      : {};
  const deny = Array.isArray(permissions.deny) ? (permissions.deny as unknown[]) : [];
  settings.permissions = {
    ...permissions,
    deny: [...new Set([...deny.map(String), ...CHAT_ONLY_DENY])],
  };
  fs.writeFileSync(file, JSON.stringify(settings, null, 2), { mode: 0o600 });
}

/**
 * Give one Claude Code run what a Cursor run gets from its own config:
 * workspace instructions, Skills, chat-only limits, and the enabled MCP
 * servers. Files go into the run's private `CLAUDE_CONFIG_DIR`, deleted with
 * the run. Never throws: a context problem must not fail the request.
 */
export function materializeClaudeContext(opts: {
  config: BridgeConfig;
  workspaceDir: string;
  runConfigDir: string;
  effectiveChatOnly: boolean;
}): { mcpServers: AcpMcpServer[] } {
  const { config, workspaceDir, runConfigDir, effectiveChatOnly } = opts;
  try {
    const memory = buildClaudeMemory(workspaceDir);
    if (memory) {
      const file = path.join(runConfigDir, "CLAUDE.md");
      const existing = readText(file);
      fs.writeFileSync(file, existing ? `${existing.trimEnd()}\n\n${memory}` : memory, {
        mode: 0o600,
      });
    }
  } catch (error) {
    debugContext("claude context: memory: %s", String(error));
  }
  try {
    linkSkills(runConfigDir);
  } catch (error) {
    debugContext("claude context: skills: %s", String(error));
  }
  if (effectiveChatOnly) {
    try {
      denyChatOnlyTools(runConfigDir);
    } catch (error) {
      debugContext("claude context: chat-only: %s", String(error));
    }
  }
  let mcpServers: AcpMcpServer[] = [];
  try {
    mcpServers = mcpServersForAcp(config, workspaceDir);
  } catch (error) {
    debugContext("claude context: mcp: %s", String(error));
  }
  return { mcpServers };
}
