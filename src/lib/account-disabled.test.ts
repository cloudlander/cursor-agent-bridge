import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { allowedAccountConfigDirs } from "./account-config-dir.js";
import { isAccountDisabled, setAccountDisabled } from "./account-disabled.js";
import { AccountPool } from "./account-pool.js";
import { testBridgeConfig } from "./test-bridge-config.js";

describe("disabled accounts", () => {
  let home: string;
  let prevHome: string | undefined;

  beforeEach(() => {
    prevHome = process.env.HOME;
    home = fs.mkdtempSync(path.join(os.tmpdir(), "disabled-accts-"));
    process.env.HOME = home;
  });

  afterEach(() => {
    process.env.HOME = prevHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("persists the disabled flag and clears it", () => {
    expect(isAccountDisabled("/a")).toBe(false);
    setAccountDisabled("/a", true);
    expect(isAccountDisabled("/a")).toBe(true);
    setAccountDisabled("/a", false);
    expect(isAccountDisabled("/a")).toBe(false);
  });

  it("skips disabled accounts in the pool", () => {
    const pool = new AccountPool(["/a", "/b"]);
    setAccountDisabled("/a", true);
    expect(pool.getNextConfigDir()).toBe("/b");
    expect(pool.getNextConfigDir()).toBe("/b");
    setAccountDisabled("/b", true);
    expect(pool.getNextConfigDir()).toBeUndefined();
    setAccountDisabled("/a", false);
    expect(pool.getNextConfigDir()).toBe("/a");
  });

  it("excludes disabled accounts from web chat selection", () => {
    const config = { ...testBridgeConfig(), configDirs: ["/a", "/b"] };
    setAccountDisabled("/a", true);
    expect(allowedAccountConfigDirs(config)).toEqual([path.resolve("/b")]);
  });
});
