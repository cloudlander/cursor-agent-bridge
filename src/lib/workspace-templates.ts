import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type * as http from "node:http";

import type { BridgeConfig } from "./config.js";
import { BodyTooLargeError, json, readBodyLimited } from "./http.js";

const TEMPLATE_ID_RE = /^tpl_[0-9a-f]{16}$/;
const NAME_MAX = 64;
export const TEMPLATE_MAX_BYTES = 1024 * 1024;

export type WorkspaceTemplate = {
  id: string;
  name: string;
  /** AGENTS.md content written into workspaces created from this template. */
  content: string;
  createdAt: number;
  updatedAt: number;
};

export type WorkspaceTemplateSummary = Omit<WorkspaceTemplate, "content"> & { bytes: number };

type TemplatesFile = { version: 1; templates: WorkspaceTemplate[] };

export function workspaceTemplatesPath(config: BridgeConfig): string {
  return path.join(path.dirname(config.sessionsLogPath), "workspace-templates.json");
}

function normalizeName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/[\u0000-\u001F\u007F\u0080-\u009F]/g, "").trim();
  if (!cleaned || cleaned.length > NAME_MAX) return null;
  return cleaned;
}

function checkContent(raw: unknown): string {
  if (typeof raw !== "string") throw new Error("content must be a string");
  if (Buffer.byteLength(raw, "utf8") > TEMPLATE_MAX_BYTES) {
    throw new Error("Template is too large (limit 1 MB)");
  }
  return raw;
}

function isTemplate(value: unknown): value is WorkspaceTemplate {
  if (!value || typeof value !== "object") return false;
  const row = value as WorkspaceTemplate;
  return (
    typeof row.id === "string" &&
    TEMPLATE_ID_RE.test(row.id) &&
    typeof row.name === "string" &&
    !!row.name.trim() &&
    row.name.length <= NAME_MAX &&
    typeof row.content === "string"
  );
}

// Serializes read-modify-write cycles on the templates file.
let tail: Promise<unknown> = Promise.resolve();
function locked<T>(operation: () => T): Promise<T> {
  const run = tail.then(operation, operation);
  tail = run.catch(() => undefined);
  return run;
}

function readSync(config: BridgeConfig): WorkspaceTemplate[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(workspaceTemplatesPath(config), "utf8")) as Partial<TemplatesFile>;
    return Array.isArray(parsed.templates) ? parsed.templates.filter(isTemplate) : [];
  } catch {
    return [];
  }
}

function writeSync(config: BridgeConfig, templates: WorkspaceTemplate[]): void {
  const filePath = workspaceTemplatesPath(config);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const payload: TemplatesFile = { version: 1, templates };
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), "utf8");
  fs.renameSync(tmp, filePath);
}

function assertUniqueName(templates: WorkspaceTemplate[], name: string, exceptId?: string): void {
  const lower = name.toLowerCase();
  if (templates.some((row) => row.id !== exceptId && row.name.toLowerCase() === lower)) {
    throw new Error(`A template named "${name}" already exists`);
  }
}

function summarize(row: WorkspaceTemplate): WorkspaceTemplateSummary {
  const { content, ...rest } = row;
  return { ...rest, bytes: Buffer.byteLength(content, "utf8") };
}

export async function listWorkspaceTemplates(config: BridgeConfig): Promise<WorkspaceTemplateSummary[]> {
  return locked(() =>
    readSync(config)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(summarize),
  );
}

export async function getWorkspaceTemplate(config: BridgeConfig, id: string): Promise<WorkspaceTemplate> {
  return locked(() => {
    const row = readSync(config).find((t) => t.id === id);
    if (!row) throw new Error("Template not found");
    return row;
  });
}

export async function createWorkspaceTemplate(
  config: BridgeConfig,
  input: { name?: unknown; content?: unknown },
): Promise<WorkspaceTemplate> {
  const name = normalizeName(input.name);
  if (!name) throw new Error("Template name must be 1–64 characters");
  const content = checkContent(input.content ?? "");
  return locked(() => {
    const templates = readSync(config);
    assertUniqueName(templates, name);
    const now = Date.now();
    const row: WorkspaceTemplate = {
      id: `tpl_${crypto.randomBytes(8).toString("hex")}`,
      name,
      content,
      createdAt: now,
      updatedAt: now,
    };
    templates.push(row);
    writeSync(config, templates);
    return row;
  });
}

export async function updateWorkspaceTemplate(
  config: BridgeConfig,
  id: string,
  input: { name?: unknown; content?: unknown },
): Promise<WorkspaceTemplate> {
  const name = input.name === undefined ? undefined : normalizeName(input.name);
  if (name === null) throw new Error("Template name must be 1–64 characters");
  const content = input.content === undefined ? undefined : checkContent(input.content);
  return locked(() => {
    const templates = readSync(config);
    const row = templates.find((t) => t.id === id);
    if (!row) throw new Error("Template not found");
    if (name !== undefined) {
      assertUniqueName(templates, name, id);
      row.name = name;
    }
    if (content !== undefined) row.content = content;
    row.updatedAt = Date.now();
    writeSync(config, templates);
    return row;
  });
}

export async function deleteWorkspaceTemplate(config: BridgeConfig, id: string): Promise<void> {
  return locked(() => {
    const templates = readSync(config);
    if (!templates.some((t) => t.id === id)) throw new Error("Template not found");
    writeSync(config, templates.filter((t) => t.id !== id));
  });
}

const TEMPLATES_PREFIX = "/api/workspace-templates";

export function workspaceTemplatesApiMatches(req: http.IncomingMessage): boolean {
  const pathname = (req.url ?? "").split("?")[0] ?? "";
  if (pathname !== TEMPLATES_PREFIX && !pathname.startsWith(`${TEMPLATES_PREFIX}/`)) return false;
  return ["GET", "POST", "PUT", "DELETE"].includes(req.method ?? "");
}

export async function handleWorkspaceTemplatesApi(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  config: BridgeConfig,
): Promise<void> {
  const pathname = (req.url ?? "").split("?")[0] ?? "";
  const fail = (error: unknown) => {
    const message = error instanceof Error ? error.message : "Invalid request";
    const status = message === "Template not found" ? 404 : 400;
    json(res, status, { error: { message, code: status === 404 ? "not_found" : "invalid_request" } });
  };
  const readJson = async (): Promise<Record<string, unknown> | null> => {
    try {
      const parsed = JSON.parse(await readBodyLimited(req, TEMPLATE_MAX_BYTES * 2)) as unknown;
      if (parsed && typeof parsed === "object") return parsed as Record<string, unknown>;
      throw new Error("bad body");
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        json(res, 413, { error: { message: "Template is too large (limit 1 MB)", code: "payload_too_large" } });
      } else {
        json(res, 400, { error: { message: "Invalid JSON", code: "invalid_json" } });
      }
      return null;
    }
  };

  try {
    if (pathname === TEMPLATES_PREFIX) {
      if (req.method === "GET") {
        json(res, 200, { templates: await listWorkspaceTemplates(config) });
        return;
      }
      if (req.method === "POST") {
        const body = await readJson();
        if (!body) return;
        json(res, 200, { template: await createWorkspaceTemplate(config, body) });
        return;
      }
      json(res, 404, { error: { message: "Not found", code: "not_found" } });
      return;
    }

    let id: string;
    try {
      id = decodeURIComponent(pathname.slice(TEMPLATES_PREFIX.length + 1));
    } catch {
      id = "";
    }
    if (!TEMPLATE_ID_RE.test(id)) {
      json(res, 404, { error: { message: "Template not found", code: "not_found" } });
      return;
    }
    if (req.method === "GET") {
      json(res, 200, { template: await getWorkspaceTemplate(config, id) });
    } else if (req.method === "PUT") {
      const body = await readJson();
      if (!body) return;
      json(res, 200, { template: await updateWorkspaceTemplate(config, id, body) });
    } else if (req.method === "DELETE") {
      await deleteWorkspaceTemplate(config, id);
      json(res, 200, { ok: true });
    } else {
      json(res, 404, { error: { message: "Not found", code: "not_found" } });
    }
  } catch (error) {
    fail(error);
  }
}
