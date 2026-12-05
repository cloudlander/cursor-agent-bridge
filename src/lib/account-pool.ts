import * as path from "node:path";
import { getAccountConcurrencyLimit } from "./account-concurrency.js";
import { isAccountDisabled } from "./account-disabled.js";
import { providerIdForConfigDir } from "./providers/registry.js";
import type { AgentProviderId } from "./providers/types.js";

type AccountStatus = {
  configDir: string;
  activeRequests: number;
  lastUsed: number;
  rateLimitUntil: number;
  totalRequests: number;
  totalSuccess: number;
  totalErrors: number;
  totalRateLimits: number;
  totalLatencyMs: number;
};

type SlotWaiter = {
  grant: () => void;
  onPosition?: (position: number) => void;
};

export type AccountStat = {
  configDir: string;
  activeRequests: number;
  totalRequests: number;
  totalSuccess: number;
  totalErrors: number;
  totalRateLimits: number;
  totalLatencyMs: number;
  isRateLimited: boolean;
  rateLimitUntil: number;
  /** Max concurrent requests; 0 = unlimited. */
  concurrencyLimit: number;
  /** Web chat requests waiting for a free slot. */
  queued: number;
};

export class AccountPool {
  private accounts: AccountStatus[];
  private waiters = new Map<AccountStatus, SlotWaiter[]>();

  constructor(configDirs: string[], previous?: AccountPool) {
    const carried = new Map(
      (previous?.accounts ?? []).map((a) => [path.resolve(a.configDir), a]),
    );
    this.accounts = configDirs.map((dir) => {
      const prior = carried.get(path.resolve(dir));
      if (prior) return { ...prior, configDir: dir };
      return {
        configDir: dir,
        activeRequests: 0,
        lastUsed: 0,
        rateLimitUntil: 0,
        totalRequests: 0,
        totalSuccess: 0,
        totalErrors: 0,
        totalRateLimits: 0,
        totalLatencyMs: 0,
      };
    });
    if (previous) {
      for (const [oldAccount, queue] of previous.waiters) {
        const next = this.find(oldAccount.configDir);
        if (next) {
          this.waiters.set(next, [...(this.waiters.get(next) ?? []), ...queue]);
        } else {
          for (const w of queue) w.grant();
        }
      }
      previous.waiters.clear();
      for (const account of this.accounts) this.drain(account);
    }
  }

  private find(configDir: string): AccountStatus | undefined {
    const exact = this.accounts.find((a) => a.configDir === configDir);
    if (exact) return exact;
    const resolved = path.resolve(configDir);
    return this.accounts.find((a) => path.resolve(a.configDir) === resolved);
  }

  private isFull(account: AccountStatus): boolean {
    const limit = getAccountConcurrencyLimit(account.configDir);
    return limit > 0 && account.activeRequests >= limit;
  }

  private enabledOf(provider: AgentProviderId): AccountStatus[] {
    return this.accounts.filter(
      (a) =>
        !isAccountDisabled(a.configDir) &&
        providerIdForConfigDir(a.configDir) === provider,
    );
  }

  /**
   * Get the least busy account using a combination of active requests and round-robin.
   * Ignores accounts that are currently rate limited or at their concurrency
   * limit. Only accounts of `provider` qualify: a Cursor model id must never
   * land on a Claude account.
   */
  public getNextConfigDir(provider: AgentProviderId = "cursor"): string | undefined {
    const enabled = this.enabledOf(provider).filter((a) => !this.isFull(a));
    if (enabled.length === 0) {
      return undefined;
    }

    const now = Date.now();

    // Filter out rate-limited accounts (unless they are all rate-limited, then just use the one that recovers soonest)
    const availableAccounts = enabled.filter((a) => a.rateLimitUntil < now);

    let targetAccounts = availableAccounts;
    if (availableAccounts.length === 0) {
      // If all are rate limited, sort by who recovers first
      targetAccounts = [...enabled].sort(
        (a, b) => a.rateLimitUntil - b.rateLimitUntil,
      );
    }

    // Sort by active requests (ascending), then by last used (ascending for round-robin effect)
    const sorted = [...targetAccounts].sort((a, b) => {
      if (a.activeRequests !== b.activeRequests) {
        return a.activeRequests - b.activeRequests;
      }
      return a.lastUsed - b.lastUsed;
    });

    const selected = sorted[0];
    selected.lastUsed = now;
    return selected.configDir;
  }

  /** True when `provider` has enabled accounts and every one is at its limit. */
  public isProviderBusy(provider: AgentProviderId = "cursor"): boolean {
    const enabled = this.enabledOf(provider);
    return enabled.length > 0 && enabled.every((a) => this.isFull(a));
  }

  public isAccountFull(configDir?: string): boolean {
    if (!configDir) return false;
    const account = this.find(configDir);
    return !!account && this.isFull(account);
  }

  /**
   * Wait until `configDir` has a free slot, then take it (counts as
   * reportRequestStart). Resolves false when `signal` aborts first.
   */
  public acquireSlot(
    configDir: string | undefined,
    signal?: AbortSignal,
    onPosition?: (position: number) => void,
  ): Promise<boolean> {
    const account = configDir ? this.find(configDir) : undefined;
    if (!account) {
      this.reportRequestStart(configDir);
      return Promise.resolve(true);
    }
    const queue = this.waiters.get(account) ?? [];
    if (queue.length === 0 && !this.isFull(account)) {
      this.start(account);
      return Promise.resolve(true);
    }
    if (signal?.aborted) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const onAbort = () => {
        const q = this.waiters.get(account);
        const i = q ? q.indexOf(waiter) : -1;
        if (q && i >= 0) {
          q.splice(i, 1);
          this.notifyPositions(account);
        }
        resolve(false);
      };
      const waiter: SlotWaiter = {
        grant: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve(true);
        },
        onPosition,
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      queue.push(waiter);
      this.waiters.set(account, queue);
      onPosition?.(queue.length);
    });
  }

  /** Hand free slots to queued web requests (e.g. after a limit is raised). */
  public drainQueues(): void {
    for (const account of this.accounts) this.drain(account);
  }

  private drain(account: AccountStatus): void {
    const queue = this.waiters.get(account);
    if (!queue || queue.length === 0) return;
    let granted = false;
    while (queue.length > 0 && !this.isFull(account)) {
      const waiter = queue.shift()!;
      this.start(account);
      waiter.grant();
      granted = true;
    }
    if (queue.length === 0) this.waiters.delete(account);
    else if (granted) this.notifyPositions(account);
  }

  private notifyPositions(account: AccountStatus): void {
    const queue = this.waiters.get(account) ?? [];
    queue.forEach((w, i) => w.onPosition?.(i + 1));
    if (queue.length === 0) this.waiters.delete(account);
  }

  private start(account: AccountStatus): void {
    account.activeRequests++;
    account.totalRequests++;
  }

  public reportRequestStart(configDir?: string): void {
    if (!configDir) return;
    const account = this.find(configDir);
    if (account) this.start(account);
  }

  public reportRequestSuccess(configDir?: string, latencyMs = 0): void {
    if (!configDir) return;
    const account = this.find(configDir);
    if (account) {
      account.totalSuccess++;
      account.totalLatencyMs += latencyMs;
    }
  }

  public reportRequestError(configDir?: string, latencyMs = 0): void {
    if (!configDir) return;
    const account = this.find(configDir);
    if (account) {
      account.totalErrors++;
      account.totalLatencyMs += latencyMs;
    }
  }

  public reportRequestEnd(configDir?: string): void {
    if (!configDir) return;
    const account = this.find(configDir);
    if (account && account.activeRequests > 0) {
      account.activeRequests--;
    }
    if (account) this.drain(account);
  }

  public reportRateLimit(configDir?: string, penaltyMs: number = 60000): void {
    if (!configDir) return;
    const account = this.find(configDir);
    if (account) {
      account.rateLimitUntil = Date.now() + penaltyMs;
      account.totalRateLimits++;
    }
  }

  public getStats(): AccountStat[] {
    const now = Date.now();
    return this.accounts.map((a) => ({
      configDir: a.configDir,
      activeRequests: a.activeRequests,
      totalRequests: a.totalRequests,
      totalSuccess: a.totalSuccess,
      totalErrors: a.totalErrors,
      totalRateLimits: a.totalRateLimits,
      totalLatencyMs: a.totalLatencyMs,
      isRateLimited: a.rateLimitUntil > now,
      rateLimitUntil: a.rateLimitUntil,
      concurrencyLimit: getAccountConcurrencyLimit(a.configDir),
      queued: this.waiters.get(a)?.length ?? 0,
    }));
  }

  /** Enabled account dirs of `provider`, in pool order. */
  public getConfigDirs(provider: AgentProviderId): string[] {
    return this.enabledOf(provider).map((a) => a.configDir);
  }

  public getConfigDirsCount(): number {
    return this.accounts.length;
  }
}

// Global instance to be initialized at server start
let globalPool: AccountPool | null = null;

/** Rebuilding keeps in-flight counts, stats and queued web requests per account. */
export function initAccountPool(configDirs: string[]) {
  globalPool = new AccountPool(configDirs, globalPool ?? undefined);
}

export function getNextAccountConfigDir(
  provider: AgentProviderId = "cursor",
): string | undefined {
  if (!globalPool) return undefined;
  return globalPool.getNextConfigDir(provider);
}

/** Every enabled account of `provider` is at its concurrency limit. */
export function isProviderBusy(provider: AgentProviderId = "cursor"): boolean {
  return globalPool?.isProviderBusy(provider) ?? false;
}

export function isAccountFull(configDir?: string): boolean {
  return globalPool?.isAccountFull(configDir) ?? false;
}

/**
 * Take a slot on `configDir`, queueing (FIFO per account) while it is full.
 * Resolves false if `signal` aborts while queued. Replaces reportRequestStart.
 */
export function acquireAccountSlot(
  configDir: string | undefined,
  signal?: AbortSignal,
  onPosition?: (position: number) => void,
): Promise<boolean> {
  if (!globalPool) return Promise.resolve(true);
  return globalPool.acquireSlot(configDir, signal, onPosition);
}

export function drainAccountQueues(): void {
  globalPool?.drainQueues();
}

export function listAccountConfigDirs(provider: AgentProviderId): string[] {
  return globalPool?.getConfigDirs(provider) ?? [];
}

export function reportRequestStart(configDir?: string): void {
  if (globalPool) {
    globalPool.reportRequestStart(configDir);
  }
}

export function reportRequestEnd(configDir?: string): void {
  if (globalPool) {
    globalPool.reportRequestEnd(configDir);
  }
}

export function reportRateLimit(configDir?: string, penaltyMs?: number): void {
  if (globalPool) {
    globalPool.reportRateLimit(configDir, penaltyMs);
  }
}

export function reportRequestSuccess(
  configDir?: string,
  latencyMs?: number,
): void {
  if (globalPool) {
    globalPool.reportRequestSuccess(configDir, latencyMs);
  }
}

export function reportRequestError(
  configDir?: string,
  latencyMs?: number,
): void {
  if (globalPool) {
    globalPool.reportRequestError(configDir, latencyMs);
  }
}

export function getAccountStats(): AccountStat[] {
  return globalPool?.getStats() ?? [];
}
