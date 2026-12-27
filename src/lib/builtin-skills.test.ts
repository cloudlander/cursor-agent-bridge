import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { BridgeConfig } from "./config.js";
import {
  BUILTIN_SKILL_OWNER,
  deployBuiltinSkills,
  listBuiltinSkills,
} from "./builtin-skills.js";

let tmpRoot: string;
let home: string;
let repoRoot: string;
let savedEnv: NodeJS.ProcessEnv;

function makeConfig(): BridgeConfig {
  return {
    sessionsLogPath: path.join(tmpRoot, "sessions.log"),
    configDirs: [],
  } as unknown as BridgeConfig;
}

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "builtin-skills-"));
  home = path.join(tmpRoot, "home");
  repoRoot = path.join(tmpRoot, "repo");
  fs.mkdirSync(path.join(repoRoot, "skills", "upstream-sync"), { recursive: true });
  fs.writeFileSync(
    path.join(repoRoot, "skills", "upstream-sync", "SKILL.md"),
    "---\nname: upstream-sync\ndescription: test skill\n---\n\n# Test skill\n",
  );
  fs.mkdirSync(home, { recursive: true });
  savedEnv = { ...process.env };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.CURSOR_API_PROXY_ROOT = repoRoot;
});

afterEach(() => {
  process.env = savedEnv;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("builtin-skills deploy", () => {
  it("deploys the shipped skill into the cursor skills dir with a owner marker", () => {
    const deployed = deployBuiltinSkills(makeConfig());
    expect(deployed).toEqual(["upstream-sync"]);

    const target = path.join(home, ".cursor", "skills", "upstream-sync");
    expect(fs.readFileSync(path.join(target, "SKILL.md"), "utf8")).toContain("# Test skill");
    expect(fs.readFileSync(path.join(target, ".cursor-api-proxy-owner"), "utf8").trim()).toBe(
      BUILTIN_SKILL_OWNER,
    );
  });

  it("also deploys into the runtime dir used to seed chat sandboxes", () => {
    deployBuiltinSkills(makeConfig());
    const runtime = path.join(tmpRoot, "plugins", "runtime", "skills", "upstream-sync", "SKILL.md");
    expect(fs.existsSync(runtime)).toBe(true);
  });

  it("overwrites the deployed SKILL.md with the shipped version", () => {
    const config = makeConfig();
    deployBuiltinSkills(config);
    const deployed = path.join(home, ".cursor", "skills", "upstream-sync", "SKILL.md");
    fs.writeFileSync(deployed, "stale", "utf8");
    deployBuiltinSkills(config);
    expect(fs.readFileSync(deployed, "utf8")).toContain("# Test skill");
  });

  it("removes stale built-in skills that no longer ship, but never user skills", () => {
    const config = makeConfig();
    deployBuiltinSkills(config);

    // Stale built-in (owned by this bridge, not shipped) → removed.
    const stale = path.join(home, ".cursor", "skills", "old-builtin");
    fs.mkdirSync(stale, { recursive: true });
    fs.writeFileSync(path.join(stale, "SKILL.md"), "old", "utf8");
    fs.writeFileSync(path.join(stale, ".cursor-api-proxy-owner"), `${BUILTIN_SKILL_OWNER}\n`, "utf8");

    // User skill (owned by the user) → left alone.
    const user = path.join(home, ".cursor", "skills", "my-custom");
    fs.mkdirSync(user, { recursive: true });
    fs.writeFileSync(path.join(user, "SKILL.md"), "mine", "utf8");
    fs.writeFileSync(path.join(user, ".cursor-api-proxy-owner"), "bridge-user\n", "utf8");

    deployBuiltinSkills(config);

    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(path.join(user, "SKILL.md"))).toBe(true);
  });

  it("lists only skills that ship with a SKILL.md", () => {
    const skillsRoot = path.join(repoRoot, "skills");
    fs.mkdirSync(path.join(skillsRoot, "no-skill-file"), { recursive: true });
    expect(listBuiltinSkills()).toEqual(["upstream-sync"]);
  });
});
