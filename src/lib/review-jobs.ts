import { randomUUID } from "node:crypto";

import { appendWebThreadReview } from "./chat-store.js";
import type { BridgeConfig } from "./config.js";
import { ReviewError, runReview, type ReviewRun, type RunReviewInput } from "./review-runner.js";

/** Finished jobs stay listed this long so a reloaded page can still pick up the result. */
const JOB_RETENTION_MS = 10 * 60_000;

export type ReviewJobStatus = "running" | "done" | "failed" | "cancelled";

/** Where a finished review is stored; omitted for reviews that are only returned. */
export type ReviewJobTarget = {
  threadId: string;
  /** `ts` of the reviewed assistant message; the reply text is matched as well. */
  messageTs?: number;
};

export type ReviewJob = {
  id: string;
  workspaceId: string;
  threadId?: string;
  messageTs?: number;
  status: ReviewJobStatus;
  startedAt: number;
  endedAt?: number;
  /** The review, kept only when it was not stored on a message. */
  run?: ReviewRun;
  /** True once the review is saved on the message. */
  stored?: boolean;
  error?: { code: string; message: string };
};

type JobEntry = { job: ReviewJob; abort: AbortController };

const jobs = new Map<string, JobEntry>();
/** Jobs that passed no start gate yet, keyed by message, so a double click joins the first request. */
const starting = new Map<string, Promise<ReviewJob>>();

function targetKey(target: ReviewJobTarget): string {
  return `${target.threadId}\n${target.messageTs ?? ""}`;
}

function prune(now = Date.now()): void {
  for (const [id, { job }] of jobs) {
    if (job.endedAt !== undefined && now - job.endedAt > JOB_RETENTION_MS) jobs.delete(id);
  }
}

function sameMessage(job: ReviewJob, target?: ReviewJobTarget): boolean {
  return !!target && job.threadId === target.threadId && job.messageTs === target.messageTs;
}

/**
 * Start a review in the background. Resolves once the reviewer is running, or rejects with the
 * `ReviewError` that stopped it from starting (not configured, unavailable, workspace busy).
 * The run is not tied to any HTTP connection: closing the page does not stop it.
 * One message has at most one running job; asking again returns the running one.
 */
export function startReviewJob(
  config: BridgeConfig,
  input: Omit<RunReviewInput, "signal" | "onStarted">,
  target?: ReviewJobTarget,
  deps: { runReview?: typeof runReview } = {},
): Promise<ReviewJob> {
  prune();
  if (!target) return launch(config, input, undefined, deps);
  for (const { job } of jobs.values()) {
    if (job.status === "running" && sameMessage(job, target)) return Promise.resolve(job);
  }
  const key = targetKey(target);
  const pending = starting.get(key);
  if (pending) return pending;
  const started = launch(config, input, target, deps);
  starting.set(key, started);
  const clear = () => {
    if (starting.get(key) === started) starting.delete(key);
  };
  started.then(clear, clear);
  return started;
}

function launch(
  config: BridgeConfig,
  input: Omit<RunReviewInput, "signal" | "onStarted">,
  target: ReviewJobTarget | undefined,
  deps: { runReview?: typeof runReview },
): Promise<ReviewJob> {
  const run = deps.runReview ?? runReview;
  const abort = new AbortController();
  const job: ReviewJob = {
    id: randomUUID(),
    workspaceId: input.workspaceId,
    ...(target ? { threadId: target.threadId } : {}),
    ...(target?.messageTs !== undefined ? { messageTs: target.messageTs } : {}),
    status: "running",
    startedAt: Date.now(),
  };

  return new Promise<ReviewJob>((resolve, reject) => {
    let started = false;
    const finish = (patch: Partial<ReviewJob>) => {
      if (job.status !== "running") return;
      Object.assign(job, patch, { endedAt: Date.now() });
    };

    run(config, {
      ...input,
      signal: abort.signal,
      onStarted: () => {
        started = true;
        jobs.set(job.id, { job, abort });
        resolve(job);
      },
    }).then(
      async (result) => {
        if (job.status !== "running") return;
        let stored = false;
        if (target) {
          try {
            stored = await appendWebThreadReview(
              config,
              target.threadId,
              input.workspaceId,
              { ts: target.messageTs, content: input.reply },
              result,
            );
          } catch {
            stored = false;
          }
        }
        // Without a stored copy (no target, or the reply is gone) the result stays on the job.
        finish({ status: "done", stored, ...(stored ? {} : { run: result }) });
      },
      (error: unknown) => {
        const err =
          error instanceof ReviewError
            ? { code: error.code, message: error.message }
            : { code: "review_failed", message: error instanceof Error ? error.message : "Review failed" };
        if (!started) {
          reject(error);
          return;
        }
        finish(job.status === "running" && abort.signal.aborted ? { status: "cancelled" } : { status: "failed", error: err });
      },
    );
  });
}

export function listReviewJobs(filter: { threadId?: string } = {}): ReviewJob[] {
  prune();
  return [...jobs.values()]
    .map((e) => e.job)
    .filter((j) => !filter.threadId || j.threadId === filter.threadId)
    .sort((a, b) => a.startedAt - b.startedAt);
}

/** Stops a running job. Returns false when the job is unknown or already finished. */
export function cancelReviewJob(id: string): boolean {
  const entry = jobs.get(id);
  if (!entry || entry.job.status !== "running") return false;
  entry.job.status = "cancelled";
  entry.job.endedAt = Date.now();
  entry.abort.abort();
  return true;
}

export function resetReviewJobsForTest(): void {
  for (const { abort } of jobs.values()) abort.abort();
  jobs.clear();
}
