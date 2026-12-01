import * as fs from "node:fs";
import * as path from "node:path";

function storePath(): string {
  const home = process.env.HOME ?? process.env.USERPROFILE ?? "";
  return path.join(home, ".cursor-api-proxy", "disabled-accounts.json");
}

let cache: { file: string; mtimeMs: number; dirs: Set<string> } | undefined;

function loadDisabled(): Set<string> {
  const file = storePath();
  let mtimeMs = -1;
  try {
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch {
    cache = { file, mtimeMs, dirs: new Set() };
    return cache.dirs;
  }
  if (cache && cache.file === file && cache.mtimeMs === mtimeMs) {
    return cache.dirs;
  }
  const dirs = new Set<string>();
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf-8")) as unknown;
    if (Array.isArray(raw)) {
      for (const d of raw) {
        if (typeof d === "string" && d.trim()) dirs.add(path.resolve(d));
      }
    }
  } catch {
    /* unreadable store: treat as nothing disabled */
  }
  cache = { file, mtimeMs, dirs };
  return dirs;
}

/** Disabled accounts stay configured but are skipped by the pool and web chat. */
export function isAccountDisabled(configDir?: string): boolean {
  if (!configDir) return false;
  return loadDisabled().has(path.resolve(configDir));
}

export function setAccountDisabled(configDir: string, disabled: boolean): void {
  const resolved = path.resolve(configDir);
  const dirs = new Set(loadDisabled());
  if (disabled) dirs.add(resolved);
  else dirs.delete(resolved);
  const file = storePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify([...dirs].sort(), null, 2) + "\n", "utf-8");
  cache = undefined;
}
