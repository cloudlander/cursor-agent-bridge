import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import type { BridgeConfig } from "./config.js";
import { resolveDeployTargets } from "./plugins/deploy.js";

/** Owner marker written next to every deployed built-in skill (non-editable in the Tools view). */
export const BUILTIN_SKILL_OWNER = "bridge-builtin";

const OWNER_MARKER = ".cursor-api-proxy-owner";

function bridgePackageRoot(): string {
  const fromEnv = process.env.CURSOR_API_PROXY_ROOT?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  return path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    "..",
  );
}

/** Built-in skills shipped with this package (`skills/<name>/SKILL.md`). */
export function listBuiltinSkills(): string[] {
  const root = path.join(bridgePackageRoot(), "skills");
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((ent) => ent.isDirectory())
    .filter((ent) => fs.existsSync(path.join(root, ent.name, "SKILL.md")))
    .map((ent) => ent.name)
    .sort();
}

function readOwner(dir: string): string | undefined {
  try {
    return fs.readFileSync(path.join(dir, OWNER_MARKER), "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Deploy every built-in skill into the deploy targets (runtime dir, config
 * dirs and ~/.cursor) so Cursor and Claude runs see it. The shipped SKILL.md
 * always overwrites the deployed copy; only directories owned by this bridge
 * are ever touched. Stale built-in skills that no longer ship are removed.
 * Returns the names of the deployed skills.
 */
export function deployBuiltinSkills(config: BridgeConfig): string[] {
  const shipped = listBuiltinSkills();
  if (shipped.length === 0) return [];
  const sourceRoot = path.join(bridgePackageRoot(), "skills");

  for (const target of resolveDeployTargets(config)) {
    const skillsDir = path.join(target, "skills");
    for (const name of shipped) {
      const from = path.join(sourceRoot, name, "SKILL.md");
      const to = path.join(skillsDir, name, "SKILL.md");
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(from, to);
      fs.writeFileSync(path.join(skillsDir, name, OWNER_MARKER), `${BUILTIN_SKILL_OWNER}\n`, "utf8");
    }
    // Remove stale built-in skills that are no longer shipped. Never touch
    // directories we do not own (user skills, plugin skills, external skills).
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(skillsDir, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const ent of entries) {
      if (shipped.includes(ent.name)) continue;
      const dir = path.join(skillsDir, ent.name);
      if (readOwner(dir) !== BUILTIN_SKILL_OWNER) continue;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  return shipped;
}
