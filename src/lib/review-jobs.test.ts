import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { readChatStore, syncWebThreadFromChatRequest } from "./chat-store.js";
import type { BridgeConfig } from "./config.js";
import { cancelReviewJob, listReviewJobs, resetReviewJobsForTest, startReviewJob } from "./review-jobs.js";
import { ReviewError, type ReviewRun, type runReview } from "./review-runner.js";

const tmpDirs: string[] = [];

afterEach(() => {
  resetReviewJobsForTest();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function testConfig(): BridgeConfig {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "review-jobs-"));
  tmpDirs.push(dir);
  return {
    workspace: dir,
    sessionsLogPath: path.join(dir, "sessions.log"),
    chatOnlyWorkspace: true,
  } as unknown as BridgeConfig;
}

const RUN: ReviewRun = {
  reviewer: {
    account: "a",
    provider: "cursor",
    model: "m",
    mode: "ask",
    workspaceAccess: "none",
    promptSource: "builtin",
  },
  ts: 1,
  review: { scores: {}, overall: 8, verdict: "adopt", issues: [] },
};

type Gate = { promise: Promise<void>; open: () => void };
function gate(): Gate {
  let open!: () => void;
  const promise = new Promise<void>((r) => (open = r));
  return { promise, open };
}

/** A fake `runReview` that signals it started, then waits for the gate. */
function fakeRun(g: Gate, result: ReviewRun | Error = RUN): typeof runReview {
  return async (_config, input) => {
    input.onStarted?.();
    await Promise.race([
      g.promise,
      new Promise<void>((_, reject) => input.signal?.addEventListener("abort", () => reject(new Error("aborted")))),
    ]);
    if (result instanceof Error) throw result;
    return result;
  };
}

const flush = () => new Promise((r) => setTimeout(r, 20));

describe("review jobs", () => {
  it("runs in the background, stores the result on the reply and lists it", async () => {
    const config = testConfig();
    await syncWebThreadFromChatRequest(config, "t1", {
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: "hello" },
      ],
    });
    const g = gate();
    const job = await startReviewJob(
      config,
      { workspaceId: "default", userRequest: "hi", reply: "hello" },
      { threadId: "t1" },
      { runReview: fakeRun(g) },
    );
    expect(job.status).toBe("running");
    expect(listReviewJobs({ threadId: "t1" })).toHaveLength(1);

    g.open();
    await flush();
    expect(job.status).toBe("done");
    expect(job.stored).toBe(true);
    expect(job.run).toBeUndefined();
    const msg = (await readChatStore(config)).threads
      .find((t) => t.id === "t1")
      ?.messages.find((m) => m.role === "assistant");
    expect(msg?.reviews?.[0]?.review?.overall).toBe(8);
  });

  it("keeps the result on the job when it has no thread, or the reply is gone", async () => {
    const config = testConfig();
    const g = gate();
    g.open();
    const loose = await startReviewJob(config, { workspaceId: "default", userRequest: "", reply: "x" }, undefined, {
      runReview: fakeRun(g),
    });
    const gone = await startReviewJob(
      config,
      { workspaceId: "default", userRequest: "", reply: "x" },
      { threadId: "missing" },
      { runReview: fakeRun(g) },
    );
    await flush();
    expect(loose.run?.review?.overall).toBe(8);
    expect(gone.status).toBe("done");
    expect(gone.stored).toBe(false);
    expect(gone.run).toBeDefined();
  });

  it("rejects when the reviewer cannot start and leaves no job", async () => {
    const config = testConfig();
    const failing: typeof runReview = async () => {
      throw new ReviewError("reviewer_not_configured", "none", 409);
    };
    await expect(
      startReviewJob(config, { workspaceId: "default", userRequest: "", reply: "x" }, { threadId: "t" }, { runReview: failing }),
    ).rejects.toMatchObject({ code: "reviewer_not_configured" });
    expect(listReviewJobs()).toHaveLength(0);
  });

  it("returns the running job for the same message and cancels it", async () => {
    const config = testConfig();
    const g = gate();
    const input = { workspaceId: "default", userRequest: "", reply: "x" };
    const target = { threadId: "t", messageTs: 5 };
    const [a, b] = await Promise.all([
      startReviewJob(config, input, target, { runReview: fakeRun(g) }),
      startReviewJob(config, input, target, { runReview: fakeRun(g) }),
    ]);
    expect(b.id).toBe(a.id);
    expect(listReviewJobs()).toHaveLength(1);

    expect(cancelReviewJob(a.id)).toBe(true);
    await flush();
    expect(a.status).toBe("cancelled");
    expect(cancelReviewJob(a.id)).toBe(false);
  });

  it("records a failure after the reviewer started", async () => {
    const config = testConfig();
    const g = gate();
    g.open();
    const job = await startReviewJob(
      config,
      { workspaceId: "default", userRequest: "", reply: "x" },
      undefined,
      { runReview: fakeRun(g, new ReviewError("review_failed", "boom", 502)) },
    );
    await flush();
    expect(job.status).toBe("failed");
    expect(job.error).toEqual({ code: "review_failed", message: "boom" });
  });
});
