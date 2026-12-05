import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  getAccountConcurrencyLimit,
  setAccountConcurrencyLimit,
} from "./account-concurrency.js";

describe("account concurrency limits", () => {
  let home: string;
  let prevHome: string | undefined;

  beforeEach(() => {
    prevHome = process.env.HOME;
    home = fs.mkdtempSync(path.join(os.tmpdir(), "acct-conc-"));
    process.env.HOME = home;
  });

  afterEach(() => {
    process.env.HOME = prevHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("defaults to unlimited", () => {
    expect(getAccountConcurrencyLimit("/a")).toBe(0);
    expect(getAccountConcurrencyLimit(undefined)).toBe(0);
  });

  it("persists a limit keyed by resolved dir and clears it with 0", () => {
    setAccountConcurrencyLimit("/a/../b", 2);
    expect(getAccountConcurrencyLimit("/b")).toBe(2);
    const file = path.join(home, ".cursor-api-proxy", "account-concurrency.json");
    expect(JSON.parse(fs.readFileSync(file, "utf-8"))).toEqual({ "/b": 2 });
    setAccountConcurrencyLimit("/b", 0);
    expect(getAccountConcurrencyLimit("/b")).toBe(0);
    expect(JSON.parse(fs.readFileSync(file, "utf-8"))).toEqual({});
  });

  it("rejects negative or fractional limits", () => {
    expect(() => setAccountConcurrencyLimit("/a", -1)).toThrow();
    expect(() => setAccountConcurrencyLimit("/a", 1.5)).toThrow();
  });

  it("ignores invalid entries in the store", () => {
    const dir = path.join(home, ".cursor-api-proxy");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "account-concurrency.json"),
      JSON.stringify({ "/a": 3, "/b": -1, "/c": "2", "/d": 0.5 }),
    );
    expect(getAccountConcurrencyLimit("/a")).toBe(3);
    expect(getAccountConcurrencyLimit("/b")).toBe(0);
    expect(getAccountConcurrencyLimit("/c")).toBe(0);
    expect(getAccountConcurrencyLimit("/d")).toBe(0);
  });
});
