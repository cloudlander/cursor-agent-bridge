import * as fs from "node:fs";
import * as path from "node:path";

function storePath(): string {
  const home = process.env.HOME ?? process.env.USERPROFILE ?? "";
  return path.join(home, ".cursor-api-proxy", "account-concurrency.json");
}

let cache: { file: string; mtimeMs: number; limits: Map<string, number> } | undefined;

function loadLimits(): Map<string, number> {
  const file = storePath();
  let mtimeMs = -1;
  try {
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch {
    cache = { file, mtimeMs, limits: new Map() };
    return cache.limits;
  }
  if (cache && cache.file === file && cache.mtimeMs === mtimeMs) {
    return cache.limits;
  }
  const limits = new Map<string, number>();
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf-8")) as unknown;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      for (const [dir, n] of Object.entries(raw as Record<string, unknown>)) {
        if (dir.trim() && Number.isInteger(n) && (n as number) > 0) {
          limits.set(path.resolve(dir), n as number);
        }
      }
    }
  } catch {
    /* unreadable store: treat every account as unlimited */
  }
  cache = { file, mtimeMs, limits };
  return limits;
}

/** Max concurrent API/web requests on an account; 0 means unlimited. */
export function getAccountConcurrencyLimit(configDir?: string): number {
  if (!configDir) return 0;
  return loadLimits().get(path.resolve(configDir)) ?? 0;
}

export function setAccountConcurrencyLimit(configDir: string, limit: number): void {
  if (!Number.isInteger(limit) || limit < 0) {
    throw new Error("limit must be a non-negative integer");
  }
  const resolved = path.resolve(configDir);
  const limits = new Map(loadLimits());
  if (limit > 0) limits.set(resolved, limit);
  else limits.delete(resolved);
  const file = storePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const out = Object.fromEntries([...limits].sort(([a], [b]) => a.localeCompare(b)));
  fs.writeFileSync(file, JSON.stringify(out, null, 2) + "\n", "utf-8");
  cache = undefined;
}
