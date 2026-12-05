import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { setAccountConcurrencyLimit } from "./account-concurrency.js";
import {
  AccountPool,
  acquireAccountSlot,
  getAccountStats,
  initAccountPool,
  isProviderBusy,
  getNextAccountConfigDir,
  reportRequestStart,
  reportRequestEnd,
  reportRateLimit,
} from "./account-pool.js";

describe("AccountPool", () => {
  it("should return undefined if no config dirs provided", () => {
    const pool = new AccountPool([]);
    expect(pool.getNextConfigDir()).toBeUndefined();
    expect(pool.getConfigDirsCount()).toBe(0);
  });

  it("should return the only config dir if one is provided", () => {
    const pool = new AccountPool(["/dir1"]);
    expect(pool.getNextConfigDir()).toBe("/dir1");
    expect(pool.getNextConfigDir()).toBe("/dir1");
    expect(pool.getConfigDirsCount()).toBe(1);
  });

  it("should round-robin through multiple config dirs", () => {
    const pool = new AccountPool(["/dir1", "/dir2", "/dir3"]);
    expect(pool.getNextConfigDir()).toBe("/dir1");
    expect(pool.getNextConfigDir()).toBe("/dir2");
    expect(pool.getNextConfigDir()).toBe("/dir3");
    expect(pool.getNextConfigDir()).toBe("/dir1");
    expect(pool.getConfigDirsCount()).toBe(3);
  });
});

describe("AccountPool Active Requests & Rate Limits", () => {
  describe("Global AccountPool", () => {
    it("should select the least busy account", () => {
      const pool = new AccountPool(["/dir1", "/dir2", "/dir3"]);

      // Simulate requests starting on dir1 and dir2
      pool.reportRequestStart("/dir1");
      pool.reportRequestStart("/dir2");

      // dir3 should be selected since it has 0 active requests
      expect(pool.getNextConfigDir()).toBe("/dir3");

      // Now dir3 also has a request
      pool.reportRequestStart("/dir3");

      // End request on dir1
      pool.reportRequestEnd("/dir1");

      // Now dir1 should be selected because it has 0 requests again
      expect(pool.getNextConfigDir()).toBe("/dir1");
    });

    it("should skip rate-limited accounts", () => {
      const pool = new AccountPool(["/dir1", "/dir2"]);

      // Rate limit dir1 for 60 seconds
      pool.reportRateLimit("/dir1", 60000);

      // It should select dir2
      expect(pool.getNextConfigDir()).toBe("/dir2");
      expect(pool.getNextConfigDir()).toBe("/dir2");
    });

    it("should fallback to sorting by recovery time if all accounts are rate-limited", () => {
      const pool = new AccountPool(["/dir1", "/dir2"]);

      // Rate limit both, but dir2 recovers sooner
      pool.reportRateLimit("/dir1", 60000);
      pool.reportRateLimit("/dir2", 30000);

      // Should select dir2 because its penalty is shorter
      expect(pool.getNextConfigDir()).toBe("/dir2");
    });
  });

  describe("Global AccountPool", () => {
    beforeEach(() => {
      initAccountPool([]);
    });

    it("should initialize and use global pool", () => {
      initAccountPool(["/global1", "/global2"]);
      expect(getNextAccountConfigDir()).toBe("/global1");
      expect(getNextAccountConfigDir()).toBe("/global2");
      expect(getNextAccountConfigDir()).toBe("/global1");
    });

    it("should handle empty global pool", () => {
      initAccountPool([]);
      expect(getNextAccountConfigDir()).toBeUndefined();
    });
  });
});

describe("AccountPool edge cases", () => {
  it("reportRequestEnd does not allow activeRequests to go below zero", () => {
    const pool = new AccountPool(["/dir1"]);
    // No request started — end should be a no-op
    pool.reportRequestEnd("/dir1");
    pool.reportRequestEnd("/dir1");
    // Still returns the dir (doesn't crash or corrupt state)
    expect(pool.getNextConfigDir()).toBe("/dir1");
  });

  it("activeRequests increments and decrements correctly", () => {
    const pool = new AccountPool(["/dir1", "/dir2"]);
    pool.reportRequestStart("/dir1");
    pool.reportRequestStart("/dir1");
    // dir2 has 0 requests, dir1 has 2 — should pick dir2
    expect(pool.getNextConfigDir()).toBe("/dir2");
    pool.reportRequestEnd("/dir1");
    pool.reportRequestEnd("/dir1");
    // Now both have 0 active — round-robin picks dir1 (lastUsed oldest)
    expect(pool.getNextConfigDir()).toBe("/dir1");
  });

  it("ignores reportRequestStart for unknown configDir", () => {
    const pool = new AccountPool(["/dir1"]);
    // Should not throw or corrupt pool
    pool.reportRequestStart("/nonexistent");
    expect(pool.getNextConfigDir()).toBe("/dir1");
  });

  it("ignores reportRequestEnd for unknown configDir", () => {
    const pool = new AccountPool(["/dir1"]);
    pool.reportRequestEnd("/nonexistent");
    expect(pool.getNextConfigDir()).toBe("/dir1");
  });

  it("ignores reportRateLimit for unknown configDir", () => {
    const pool = new AccountPool(["/dir1"]);
    pool.reportRateLimit("/nonexistent", 60000);
    expect(pool.getNextConfigDir()).toBe("/dir1");
  });

  it("rate limit expires and account becomes available again", async () => {
    const pool = new AccountPool(["/dir1", "/dir2"]);
    // Rate limit dir1 for 50ms
    pool.reportRateLimit("/dir1", 50);
    // Immediately — dir2 should be selected
    expect(pool.getNextConfigDir()).toBe("/dir2");
    // Wait for expiry
    await new Promise((r) => setTimeout(r, 100));
    // Now dir1 should be available again (has lower lastUsed, same activeRequests)
    expect(pool.getNextConfigDir()).toBe("/dir1");
  });

  it("selects by lastUsed when activeRequests are equal (round-robin effect)", () => {
    const pool = new AccountPool(["/a", "/b", "/c"]);
    const r1 = pool.getNextConfigDir(); // /a gets lastUsed = now
    const r2 = pool.getNextConfigDir(); // /b gets lastUsed = now
    const r3 = pool.getNextConfigDir(); // /c gets lastUsed = now
    const r4 = pool.getNextConfigDir(); // back to /a (oldest lastUsed)
    expect(r1).toBe("/a");
    expect(r2).toBe("/b");
    expect(r3).toBe("/c");
    expect(r4).toBe("/a");
  });

  it("getConfigDirsCount returns correct count", () => {
    expect(new AccountPool([]).getConfigDirsCount()).toBe(0);
    expect(new AccountPool(["/x"]).getConfigDirsCount()).toBe(1);
    expect(new AccountPool(["/x", "/y", "/z"]).getConfigDirsCount()).toBe(3);
  });

  it("getStats reflects success, error, and latency totals", () => {
    const pool = new AccountPool(["/dir1"]);
    pool.reportRequestStart("/dir1");
    pool.reportRequestSuccess("/dir1", 100);
    pool.reportRequestEnd("/dir1");
    pool.reportRequestStart("/dir1");
    pool.reportRequestError("/dir1", 50);
    pool.reportRequestEnd("/dir1");
    const stats = pool.getStats();
    expect(stats[0].totalSuccess).toBe(1);
    expect(stats[0].totalErrors).toBe(1);
    expect(stats[0].totalLatencyMs).toBe(150);
  });
});

describe("Global account pool functions", () => {
  afterEach(() => {
    initAccountPool([]);
  });

  it("global reportRequestStart/End are no-ops before initAccountPool", () => {
    // Functions should not throw even when global pool is uninitialized
    // (calling them before initAccountPool means globalPool is null after reset)
    expect(() => reportRequestStart("/dir1")).not.toThrow();
    expect(() => reportRequestEnd("/dir1")).not.toThrow();
    expect(() => reportRateLimit("/dir1", 1000)).not.toThrow();
  });

  it("global pool functions work after init", () => {
    initAccountPool(["/g1", "/g2"]);
    reportRequestStart("/g1");
    // g2 should be preferred since g1 has an active request
    expect(getNextAccountConfigDir()).toBe("/g2");
    reportRequestEnd("/g1");
    // Now g1 is free again and has older lastUsed
    expect(getNextAccountConfigDir()).toBe("/g1");
  });

  it("reinitializing pool drops removed accounts", () => {
    initAccountPool(["/old1", "/old2"]);
    expect(getNextAccountConfigDir()).toBe("/old1");
    // Re-init with new dirs
    initAccountPool(["/new1"]);
    expect(getNextAccountConfigDir()).toBe("/new1");
    expect(getNextAccountConfigDir()).toBe("/new1");
  });
});

describe("Account concurrency limits", () => {
  let home: string;
  let prevHome: string | undefined;

  beforeEach(() => {
    prevHome = process.env.HOME;
    home = fs.mkdtempSync(path.join(os.tmpdir(), "pool-conc-"));
    process.env.HOME = home;
  });

  afterEach(() => {
    initAccountPool([]);
    process.env.HOME = prevHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("skips accounts at their limit and reports busy when all are full", () => {
    setAccountConcurrencyLimit("/c1", 1);
    setAccountConcurrencyLimit("/c2", 2);
    const pool = new AccountPool(["/c1", "/c2"]);
    pool.reportRequestStart("/c1");
    expect(pool.getNextConfigDir()).toBe("/c2");
    pool.reportRequestStart("/c2");
    expect(pool.getNextConfigDir()).toBe("/c2");
    pool.reportRequestStart("/c2");
    expect(pool.getNextConfigDir()).toBeUndefined();
    expect(pool.isProviderBusy()).toBe(true);
    pool.reportRequestEnd("/c1");
    expect(pool.isProviderBusy()).toBe(false);
    expect(pool.getNextConfigDir()).toBe("/c1");
  });

  it("treats a missing or 0 limit as unlimited", () => {
    setAccountConcurrencyLimit("/u1", 0);
    const pool = new AccountPool(["/u1"]);
    for (let i = 0; i < 5; i++) pool.reportRequestStart("/u1");
    expect(pool.getNextConfigDir()).toBe("/u1");
    expect(pool.isAccountFull("/u1")).toBe(false);
  });

  it("is not busy when the pool has no accounts", () => {
    const pool = new AccountPool([]);
    expect(pool.isProviderBusy()).toBe(false);
  });

  it("queues web requests FIFO and hands over the slot on release", async () => {
    setAccountConcurrencyLimit("/q1", 1);
    const pool = new AccountPool(["/q1"]);
    expect(await pool.acquireSlot("/q1")).toBe(true);
    const order: string[] = [];
    const positions: number[] = [];
    const a = pool.acquireSlot("/q1", undefined, (p) => positions.push(p)).then((ok) => {
      order.push(`a:${ok}`);
    });
    const b = pool.acquireSlot("/q1").then((ok) => order.push(`b:${ok}`));
    expect(pool.getStats()[0]).toMatchObject({ activeRequests: 1, queued: 2, concurrencyLimit: 1 });
    expect(positions).toEqual([1]);

    pool.reportRequestEnd("/q1");
    await a;
    expect(order).toEqual(["a:true"]);
    expect(pool.getStats()[0]).toMatchObject({ activeRequests: 1, queued: 1 });

    pool.reportRequestEnd("/q1");
    await b;
    expect(order).toEqual(["a:true", "b:true"]);
    expect(pool.getStats()[0]).toMatchObject({ activeRequests: 1, queued: 0 });
  });

  it("removes an aborted waiter and updates positions", async () => {
    setAccountConcurrencyLimit("/q2", 1);
    const pool = new AccountPool(["/q2"]);
    await pool.acquireSlot("/q2");
    const ac = new AbortController();
    const first = pool.acquireSlot("/q2", ac.signal);
    const positions: number[] = [];
    const second = pool.acquireSlot("/q2", undefined, (p) => positions.push(p));
    expect(positions).toEqual([2]);
    ac.abort();
    expect(await first).toBe(false);
    expect(positions).toEqual([2, 1]);
    expect(pool.getStats()[0].queued).toBe(1);
    pool.reportRequestEnd("/q2");
    expect(await second).toBe(true);
    expect(pool.getStats()[0].activeRequests).toBe(1);
  });

  it("returns false at once when the signal is already aborted", async () => {
    setAccountConcurrencyLimit("/q3", 1);
    const pool = new AccountPool(["/q3"]);
    await pool.acquireSlot("/q3");
    const ac = new AbortController();
    ac.abort();
    expect(await pool.acquireSlot("/q3", ac.signal)).toBe(false);
    expect(pool.getStats()[0].queued).toBe(0);
  });

  it("never exceeds the limit with many concurrent acquires", async () => {
    setAccountConcurrencyLimit("/q4", 2);
    const pool = new AccountPool(["/q4"]);
    const results = Array.from({ length: 6 }, () => pool.acquireSlot("/q4"));
    await Promise.resolve();
    expect(pool.getStats()[0]).toMatchObject({ activeRequests: 2, queued: 4 });
    for (let i = 0; i < 4; i++) {
      pool.reportRequestEnd("/q4");
      expect(pool.getStats()[0].activeRequests).toBe(2);
    }
    expect(await Promise.all(results)).toEqual(Array(6).fill(true));
  });

  it("grants queued requests when the limit is raised", async () => {
    setAccountConcurrencyLimit("/q5", 1);
    const pool = new AccountPool(["/q5"]);
    await pool.acquireSlot("/q5");
    const waiting = pool.acquireSlot("/q5");
    setAccountConcurrencyLimit("/q5", 2);
    pool.drainQueues();
    expect(await waiting).toBe(true);
    expect(pool.getStats()[0].activeRequests).toBe(2);
  });

  it("keeps counts and queued requests when the global pool is rebuilt", async () => {
    setAccountConcurrencyLimit("/r1", 1);
    initAccountPool(["/r1"]);
    expect(await acquireAccountSlot("/r1")).toBe(true);
    const waiting = acquireAccountSlot("/r1");
    initAccountPool(["/r1", "/r2"]);
    expect(getAccountStats()[0]).toMatchObject({ activeRequests: 1, queued: 1 });
    expect(isProviderBusy()).toBe(false);
    reportRequestEnd("/r1");
    expect(await waiting).toBe(true);
  });

  it("releases queued requests of a removed account", async () => {
    setAccountConcurrencyLimit("/r3", 1);
    initAccountPool(["/r3"]);
    await acquireAccountSlot("/r3");
    const waiting = acquireAccountSlot("/r3");
    initAccountPool(["/r4"]);
    expect(await waiting).toBe(true);
  });
});
