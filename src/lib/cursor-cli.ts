import { tmpdir } from "node:os";

import { run } from "./process.js";
import { createRunConfigDir } from "./run-config-dir.js";

export type CursorCliModel = { id: string; name: string };

/**
 * `agent --list-models` failed: the CLI did not start, exited non-zero or
 * printed no model catalog. The message is safe to show clients;
 * `diagnostics` (the binary's path and the CLI's output) is for server logs
 * only.
 */
export class CursorCliModelsError extends Error {
  constructor(readonly diagnostics: string) {
    super("The Cursor CLI could not list models. See server logs for details.");
    this.name = "CursorCliModelsError";
  }
}

/** Strip CSI / OSC ANSI sequences so colored CLI output still parses. */
export function stripAnsi(text: string): string {
  return text
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, "");
}

export function parseCursorCliModels(output: string): CursorCliModel[] {
  const lines = stripAnsi(output)
    .split(/\r?\n/g)
    .map((l) => l.trim());
  const models: CursorCliModel[] = [];

  for (const line of lines) {
    const match = line.match(/^([A-Za-z0-9][A-Za-z0-9._:/-]*)\s+-\s+(.*)$/);
    if (!match) continue;
    const id = match[1];
    const rawName = match[2];
    const name = rawName.replace(/\s*\([^)]*\)\s*$/g, "").trim();
    models.push({ id, name: name || id });
  }

  const byId = new Map<string, CursorCliModel>();
  for (const m of models) byId.set(m.id, m);
  return [...byId.values()];
}

export async function listCursorCliModels(args: {
  agentBin: string;
  timeoutMs: number;
  /** When set, lists models visible to this Cursor configuration directory. */
  configDir?: string;
}): Promise<CursorCliModel[]> {
  // Parent shells (Cursor agent, CI) often set FORCE_COLOR=1; that paints
  // `--list-models` with ANSI and used to yield an empty OpenAI model list.
  const envOverrides: Record<string, string> = {
    NO_COLOR: "1",
    FORCE_COLOR: "0",
    TERM: "dumb",
  };
  const runConfig = args.configDir ? createRunConfigDir(args.configDir) : undefined;
  if (runConfig) envOverrides.CURSOR_CONFIG_DIR = runConfig.dir;
  const bin = JSON.stringify(args.agentBin);
  let list;
  try {
    list = await run(args.agentBin, ["--list-models"], {
      cwd: tmpdir(),
      timeoutMs: args.timeoutMs,
      envOverrides,
      configDir: args.configDir,
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new CursorCliModelsError(
      `Cursor CLI check failed for ${bin}: --list-models could not run (${reason}). Set CURSOR_AGENT_BIN to the Cursor cursor-agent executable.`,
    );
  } finally {
    runConfig?.dispose();
  }

  if (list.code !== 0) {
    throw new CursorCliModelsError(
      `Cursor CLI check failed for ${bin}: --list-models exited ${list.code}: ${
        list.stderr.trim() || "no diagnostic output"
      }. Set CURSOR_AGENT_BIN to the Cursor cursor-agent executable.`,
    );
  }

  const models = parseCursorCliModels(list.stdout);
  if (models.length === 0) {
    const sample = stripAnsi(`${list.stdout}\n${list.stderr}`).trim().slice(0, 240);
    throw new CursorCliModelsError(
      `${bin} did not return a Cursor model catalog and may be another vendor's "agent" binary.${
        sample ? ` Output: ${sample}` : ""
      } Set CURSOR_AGENT_BIN to the Cursor cursor-agent executable.`,
    );
  }
  return models;
}
