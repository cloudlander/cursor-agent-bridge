/**
 * Add a Claude Code account from the dashboard: validate the form, install the
 * pinned runtime, verify the credentials with one short prompt, then register
 * the account. A failed attempt removes the account folder and keeps the
 * runtime. The session is polled, like the Cursor login session.
 */

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  accountNameAvailabilityError,
  findDuplicateClaudeAccountError,
  registerAccountInBridge,
  resolveAccountsDir,
  sanitizeAccountName,
} from "./account-registry.js";
import { runAgentSync } from "./agent-runner.js";
import {
  CLAUDE_ADVANCED_ENV,
  CLAUDE_PROFILE_ENV,
  claudeAccountFingerprint,
  isClaudeAuthProfile,
  isSecretEnvKey,
  missingClaudeProfileEnv,
  writeClaudeAccount,
  type ClaudeAccountRecord,
  type ClaudeAuthProfile,
} from "./claude-account-store.js";
import type { BridgeConfig } from "./config.js";
import { ApiError } from "./plugins/store.js";
import {
  installClaudeRuntime,
  resolveClaudeRuntime,
  type ClaudeRuntimeStatus,
} from "./runtimes/claude-runtime.js";

export type ClaudeProfileOption = {
  id: ClaudeAuthProfile;
  label: string;
  hint: string;
  /** Variables the user fills in. Fixed switches such as CLAUDE_CODE_USE_BEDROCK are not listed. */
  required: string[];
  optional: string[];
};

/** Switch variables the bridge sets itself for a profile. */
export const PROFILE_FIXED_ENV: Partial<Record<ClaudeAuthProfile, Record<string, string>>> = {
  bedrock: { CLAUDE_CODE_USE_BEDROCK: "1" },
  vertex: { CLAUDE_CODE_USE_VERTEX: "1" },
};

const PROFILE_TEXT: Record<ClaudeAuthProfile, { label: string; hint: string }> = {
  direct: { label: "Anthropic API key", hint: "A key from console.anthropic.com." },
  subscription: {
    label: "Claude subscription token",
    hint: "Run `claude setup-token` on a machine signed in to Claude and paste the token.",
  },
  gateway: {
    label: "API gateway",
    hint: "An Anthropic-compatible gateway with its own base URL and token.",
  },
  bedrock: { label: "Amazon Bedrock", hint: "Claude through AWS Bedrock." },
  vertex: { label: "Google Vertex AI", hint: "Claude through Google Cloud Vertex AI." },
};

/**
 * Advanced variables the form may set. `CLAUDE_CODE_EXECUTABLE` is left out:
 * it runs an arbitrary binary, and the dashboard is unauthenticated. Set it by
 * hand in secrets.env.
 */
export const CLAUDE_FORM_ADVANCED_ENV: readonly string[] = CLAUDE_ADVANCED_ENV.filter(
  (key) => key !== "CLAUDE_CODE_EXECUTABLE",
);

const MAX_VALUE_CHARS = 8_192;
const VERIFY_PROMPT = "Reply with exactly the word OK.";
const AUTH_FAILURE =
  /invalid api key|authentication|unauthori[sz]ed|forbidden|credential|expired|not authorized|access denied/i;

export function claudeProfileOptions(): ClaudeProfileOption[] {
  return (Object.keys(CLAUDE_PROFILE_ENV) as ClaudeAuthProfile[]).map((id) => {
    const fixed = Object.keys(PROFILE_FIXED_ENV[id] ?? {});
    const spec = CLAUDE_PROFILE_ENV[id];
    return {
      id,
      ...PROFILE_TEXT[id],
      required: spec.required.filter((key) => !fixed.includes(key)),
      optional: spec.optional.filter((key) => !fixed.includes(key)),
    };
  });
}

export function claudeOnboardingOptions(): {
  profiles: ClaudeProfileOption[];
  advanced: string[];
  secretKeys: string[];
  runtime: Pick<ClaudeRuntimeStatus, "installed" | "version">;
  suggestedName: string;
} {
  const runtime = resolveClaudeRuntime();
  const profiles = claudeProfileOptions();
  const everyKey = new Set<string>([
    ...profiles.flatMap((p) => [...p.required, ...p.optional]),
    ...CLAUDE_FORM_ADVANCED_ENV,
  ]);
  return {
    profiles,
    advanced: [...CLAUDE_FORM_ADVANCED_ENV],
    secretKeys: [...everyKey].filter(isSecretEnvKey),
    runtime: { installed: runtime.installed, version: runtime.version },
    suggestedName: `claude-${Date.now().toString().slice(-4)}`,
  };
}

export type ClaudeOnboardStep = "install" | "verify" | "register";
export type ClaudeOnboardStatus = "running" | "success" | "failed";

export type ClaudeOnboardSession = {
  sessionId: string;
  status: ClaudeOnboardStatus;
  step: ClaudeOnboardStep;
  accountName: string;
  configDir: string;
  label: string;
  profile: ClaudeAuthProfile;
  /** Whether this attempt had to download the runtime. */
  runtimeInstalled: boolean;
  /** Tail of the runtime install output. */
  log: string[];
  error?: string;
  startedAt: string;
  finishedAt?: string;
};

export type ClaudeOnboardInput = {
  name?: unknown;
  label?: unknown;
  profile?: unknown;
  secrets?: unknown;
};

export type ClaudeOnboardDeps = {
  installRuntime: (onProgress: (line: string) => void) => Promise<ClaudeRuntimeStatus>;
  verify: (
    config: BridgeConfig,
    accountDir: string,
  ) => Promise<{ ok: true } | { ok: false; error: string }>;
};

const MAX_LOG_LINES = 60;
const FINISHED_TTL_MS = 30 * 60_000;

const sessions = new Map<string, ClaudeOnboardSession>();

function prune(): void {
  const cutoff = Date.now() - FINISHED_TTL_MS;
  for (const [id, s] of sessions) {
    if (s.finishedAt && Date.parse(s.finishedAt) < cutoff) sessions.delete(id);
  }
}

function activeSession(): ClaudeOnboardSession | undefined {
  for (const s of sessions.values()) if (s.status === "running") return s;
  return undefined;
}

export function getClaudeOnboardSession(
  sessionId: string | undefined,
): ClaudeOnboardSession | undefined {
  prune();
  return sessionId ? sessions.get(sessionId) : activeSession();
}

/** Mask every credential value so a failure message never leaks one. */
export function redactSecrets(text: string, secrets: Record<string, string>): string {
  let out = text;
  for (const [key, value] of Object.entries(secrets)) {
    if (!isSecretEnvKey(key) || value.length < 6) continue;
    out = out.split(value).join("••••");
  }
  return out;
}

type ValidatedInput = {
  name: string;
  label: string;
  profile: ClaudeAuthProfile;
  secrets: Record<string, string>;
};

/** Variables the form may set for `profile`, fixed switches excluded. */
export function claudeFormKeys(profile: ClaudeAuthProfile): string[] {
  const option = claudeProfileOptions().find((p) => p.id === profile)!;
  return [...option.required, ...option.optional, ...CLAUDE_FORM_ADVANCED_ENV];
}

/** Trimmed form values for `profile`; blank values are kept as "". */
export function readClaudeFormValues(
  profile: ClaudeAuthProfile,
  raw: unknown,
): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ApiError(400, "secrets must be an object");
  }
  const allowed = new Set(claudeFormKeys(profile));
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!allowed.has(key)) {
      throw new ApiError(400, `${key} is not a setting for this sign-in method`);
    }
    if (typeof value !== "string") {
      throw new ApiError(400, `${key} must be a string`);
    }
    const trimmed = value.trim();
    if (trimmed.length > MAX_VALUE_CHARS) {
      throw new ApiError(400, `${key} is too long`);
    }
    out[key] = trimmed;
  }
  return out;
}

function validateInput(config: BridgeConfig, input: ClaudeOnboardInput): ValidatedInput {
  if (!isClaudeAuthProfile(input.profile)) {
    throw new ApiError(400, "Pick a sign-in method");
  }
  const profile = input.profile;
  const secrets: Record<string, string> = {};
  for (const [key, value] of Object.entries(readClaudeFormValues(profile, input.secrets))) {
    if (value) secrets[key] = value;
  }
  Object.assign(secrets, PROFILE_FIXED_ENV[profile] ?? {});
  const missing = missingClaudeProfileEnv(profile, secrets);
  if (missing) throw new ApiError(400, `${missing} is required`);

  const label =
    typeof input.label === "string" && input.label.trim()
      ? input.label.trim().slice(0, 80)
      : PROFILE_TEXT[profile].label;

  const requested = typeof input.name === "string" ? input.name : "";
  const name = sanitizeAccountName(requested) ?? `claude-${Date.now().toString().slice(-4)}`;
  const nameError = accountNameAvailabilityError(name);
  if (nameError) throw new ApiError(409, nameError);

  const dup = findDuplicateClaudeAccountError(
    config,
    path.join(resolveAccountsDir(), name),
    claudeAccountFingerprint(profile, secrets),
  );
  if (dup) throw new ApiError(409, dup);

  return { name, label, profile, secrets };
}

export async function verifyClaudeAccount(
  config: BridgeConfig,
  accountDir: string,
  timeoutMs = 120_000,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "claude-verify-"));
  try {
    const result = await runAgentSync(
      config,
      workspace,
      true,
      ["--print", "--workspace", workspace],
      undefined,
      VERIFY_PROMPT,
      accountDir,
      AbortSignal.timeout(timeoutMs),
    );
    const reply = result.stdout.trim();
    const detail = `${reply}\n${result.stderr}`;
    if (result.code === 0 && reply && !AUTH_FAILURE.test(reply)) return { ok: true };
    const line =
      detail
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => AUTH_FAILURE.test(l)) ??
      detail
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find(Boolean) ??
      `Claude Code exited with code ${result.code}`;
    return { ok: false, error: line.slice(0, 400) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
}

const defaultDeps: ClaudeOnboardDeps = {
  installRuntime: (onProgress) => installClaudeRuntime({ onProgress }),
  verify: verifyClaudeAccount,
};

async function runOnboarding(
  config: BridgeConfig,
  session: ClaudeOnboardSession,
  input: ValidatedInput,
  deps: ClaudeOnboardDeps,
): Promise<void> {
  const fail = (error: string) => {
    fs.rmSync(session.configDir, { recursive: true, force: true });
    session.status = "failed";
    session.error = redactSecrets(error, input.secrets);
    session.finishedAt = new Date().toISOString();
  };
  try {
    session.step = "install";
    session.runtimeInstalled = !resolveClaudeRuntime().installed;
    const runtime = await deps.installRuntime((line) => {
      session.log.push(line.slice(0, 300));
      if (session.log.length > MAX_LOG_LINES) session.log.shift();
    });

    session.step = "verify";
    const record: ClaudeAccountRecord = {
      provider: "claude",
      label: input.label,
      profile: input.profile,
      fingerprint: claudeAccountFingerprint(input.profile, input.secrets),
      runtimeVersion: runtime.version,
    };
    writeClaudeAccount(session.configDir, record, input.secrets);
    const verified = await deps.verify(config, session.configDir);
    if (!verified.ok) return fail(verified.error);

    session.step = "register";
    writeClaudeAccount(
      session.configDir,
      { ...record, verifiedAt: new Date().toISOString() },
      input.secrets,
    );
    const registered = registerAccountInBridge(config, session.configDir);
    if (!registered.ok) return fail(registered.error);

    session.status = "success";
    session.finishedAt = new Date().toISOString();
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
}

/** Validate and start onboarding; the work continues in the background. */
export function startClaudeOnboarding(
  config: BridgeConfig,
  input: ClaudeOnboardInput,
  deps: ClaudeOnboardDeps = defaultDeps,
): { session: ClaudeOnboardSession; done: Promise<void> } {
  prune();
  if (activeSession()) {
    throw new ApiError(409, "Another Claude Code account is being added; wait for it to finish");
  }
  const valid = validateInput(config, input);
  const session: ClaudeOnboardSession = {
    sessionId: randomUUID(),
    status: "running",
    step: "install",
    accountName: valid.name,
    configDir: path.join(resolveAccountsDir(), valid.name),
    label: valid.label,
    profile: valid.profile,
    runtimeInstalled: false,
    log: [],
    startedAt: new Date().toISOString(),
  };
  sessions.set(session.sessionId, session);
  const done = runOnboarding(config, session, valid, deps);
  return { session, done };
}

/** @internal Vitest-only */
export function resetClaudeOnboardingForTests(): void {
  sessions.clear();
}
