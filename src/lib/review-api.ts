import type * as http from "node:http";

import type { BridgeConfig } from "./config.js";
import { BodyTooLargeError, json, readBodyLimited } from "./http.js";
import { cancelReviewJob, listReviewJobs, startReviewJob } from "./review-jobs.js";
import { generateReviewPrompt } from "./review-prompt-generate.js";
import { ReviewError } from "./review-runner.js";
import { DEFAULT_WORKSPACE_ID, getWorkspace } from "./workspaces.js";

const BODY_MAX_CHARS = 600_000;
const JOB_PATH = /^\/api\/agent\/reviews\/([^/]+)$/;
const GENERATE_PATH = /^\/api\/workspaces\/([^/]+)\/review-prompt\/generate$/;

function pathOf(req: http.IncomingMessage): string {
  return (req.url ?? "").split("?")[0] ?? "";
}

export function reviewRunApiMatches(req: http.IncomingMessage): boolean {
  const pathname = pathOf(req);
  if (pathname === "/api/agent/review") return req.method === "POST";
  if (GENERATE_PATH.test(pathname)) return req.method === "POST";
  if (pathname === "/api/agent/reviews") return req.method === "GET";
  return req.method === "DELETE" && JOB_PATH.test(pathname);
}

function fail(res: http.ServerResponse, status: number, code: string, message: string): void {
  json(res, status, { error: { message, code } });
}

/**
 * `POST /api/agent/review` `{ workspaceId?, userRequest?, reply, threadId?, messageTs? }` starts a review in
 * the background and answers `202 { jobId, job }` once the reviewer is running. With `threadId` the result is
 * saved on that reply; otherwise it stays on the job (`GET /api/agent/reviews`). Closing the connection does
 * not stop it; `DELETE /api/agent/reviews/:id` does.
 */
async function startReview(req: http.IncomingMessage, res: http.ServerResponse, config: BridgeConfig): Promise<void> {
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(await readBodyLimited(req, BODY_MAX_CHARS));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    body = parsed as Record<string, unknown>;
  } catch (error) {
    if (error instanceof BodyTooLargeError) {
      return fail(res, 413, "payload_too_large", "Review payload too large");
    }
    return fail(res, 400, "invalid_json", "Invalid JSON");
  }

  const text = (v: unknown) => (typeof v === "string" ? v : "");
  const workspaceId = text(body.workspaceId).trim() || DEFAULT_WORKSPACE_ID;
  const reply = text(body.reply);
  if (!reply.trim()) return fail(res, 400, "invalid_request", "reply required");
  const threadId = text(body.threadId).trim();
  const messageTs = typeof body.messageTs === "number" && Number.isFinite(body.messageTs) ? body.messageTs : undefined;

  try {
    if (!(await getWorkspace(config, workspaceId))) {
      return fail(res, 404, "invalid_workspace", "Workspace not found");
    }
    const job = await startReviewJob(
      config,
      { workspaceId, userRequest: text(body.userRequest), reply },
      threadId ? { threadId, messageTs } : undefined,
    );
    json(res, 202, { jobId: job.id, job });
  } catch (error) {
    if (error instanceof ReviewError) return fail(res, error.status, error.code, error.message);
    const message = error instanceof Error ? error.message : "Review failed";
    fail(res, 500, "review_failed", message);
  }
}

/**
 * `POST /api/workspaces/:id/review-prompt/generate` answers a draft built from the workspace's AGENTS.md by its
 * reviewer. Nothing is stored; the client writes the draft with `PUT .../review-prompt` once the user accepts it.
 * Closing the connection stops the run.
 */
async function generatePrompt(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  config: BridgeConfig,
  rawId: string,
): Promise<void> {
  let id = "";
  try {
    id = decodeURIComponent(rawId);
  } catch {
    /* an undecodable id matches no workspace */
  }
  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) controller.abort();
  });
  try {
    if (!id || !(await getWorkspace(config, id))) return fail(res, 404, "invalid_workspace", "Workspace not found");
    json(res, 200, await generateReviewPrompt(config, id, { signal: controller.signal }));
  } catch (error) {
    if (res.writableEnded || res.destroyed) return;
    if (error instanceof ReviewError) return fail(res, error.status, error.code, error.message);
    fail(res, 500, "review_failed", error instanceof Error ? error.message : "Generation failed");
  }
}

export async function handleReviewRunApi(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  config: BridgeConfig,
): Promise<void> {
  const pathname = pathOf(req);
  const generate = GENERATE_PATH.exec(pathname);
  if (generate) return generatePrompt(req, res, config, generate[1]!);
  if (req.method === "POST") return startReview(req, res, config);
  if (req.method === "GET") {
    const threadId = new URL(req.url ?? "/", "http://localhost").searchParams.get("threadId") ?? undefined;
    return json(res, 200, { jobs: listReviewJobs({ threadId: threadId || undefined }) });
  }
  let id = "";
  try {
    id = decodeURIComponent(JOB_PATH.exec(pathname)?.[1] ?? "");
  } catch {
    /* an undecodable id matches no job */
  }
  if (!cancelReviewJob(id)) return fail(res, 404, "not_found", "No running review with that id");
  json(res, 200, { ok: true });
}
