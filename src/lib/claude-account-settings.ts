/**
 * Edit a registered Claude Code account from the dashboard. The sign-in method
 * is fixed. A credential change is verified against a temporary copy of the
 * account before anything is written, so runs never see unverified credentials.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { findDuplicateClaudeAccountError } from "./account-registry.js";
import {
  PROFILE_FIXED_ENV,
  claudeFormKeys,
  claudeProfileOptions,
  readClaudeFormValues,
  redactSecrets,
  verifyClaudeAccount,
  type ClaudeOnboardDeps,
} from "./claude-account-onboarding.js";
import {
  CLAUDE_HOME_DIR,
  claudeAccountFingerprint,
  isSecretEnvKey,
  maskSecretValue,
  missingClaudeProfileEnv,
  readClaudeAccount,
  readClaudeSecrets,
  writeClaudeAccount,
  type ClaudeAccountRecord,
  type ClaudeAuthProfile,
} from "./claude-account-store.js";
import type { BridgeConfig } from "./config.js";
import { configDirsForAccountUsage } from "./cursor-account-snapshot.js";
import { ApiError } from "./plugins/store.js";

export type ClaudeAccountSettings = {
  name: string;
  configDir: string;
  label: string;
  profile: ClaudeAuthProfile;
  /** Non-credential form values, verbatim. */
  values: Record<string, string>;
  /** Credential form values that are set, masked. */
  masked: Record<string, string>;
  verifiedAt?: string;
};

export type ClaudeSettingsInput = {
  configDir?: unknown;
  label?: unknown;
  profile?: unknown;
  secrets?: unknown;
  clear?: unknown;
};

export type ClaudeSettingsDeps = Pick<ClaudeOnboardDeps, "verify">;

const saving = new Set<string>();

function resolveClaudeAccount(
  config: BridgeConfig,
  configDir: unknown,
): { dir: string; record: ClaudeAccountRecord } {
  const raw = typeof configDir === "string" ? configDir.trim() : "";
  if (!raw) throw new ApiError(400, "configDir is required");
  const dir = path.resolve(raw);
  const known = configDirsForAccountUsage(config.configDirs).map((d) => path.resolve(d));
  const record = known.includes(dir) ? readClaudeAccount(dir) : undefined;
  if (!record) throw new ApiError(404, "Unknown Claude Code account");
  return { dir, record };
}

export function getClaudeAccountSettings(
  config: BridgeConfig,
  configDir: unknown,
): ClaudeAccountSettings {
  const { dir, record } = resolveClaudeAccount(config, configDir);
  const secrets = readClaudeSecrets(dir);
  const values: Record<string, string> = {};
  const masked: Record<string, string> = {};
  for (const key of claudeFormKeys(record.profile)) {
    const value = secrets[key];
    if (!value) continue;
    if (isSecretEnvKey(key)) masked[key] = maskSecretValue(key, value);
    else values[key] = value;
  }
  return {
    name: path.basename(dir),
    configDir: dir,
    label: record.label,
    profile: record.profile,
    values,
    masked,
    ...(record.verifiedAt ? { verifiedAt: record.verifiedAt } : {}),
  };
}

/**
 * Blank credential = keep, blank other value = remove, `clear` removes a
 * credential. Changing any sign-in variable (not just the advanced ones or the
 * display name) sends one test message first; a failure changes nothing.
 */
export async function updateClaudeAccountSettings(
  config: BridgeConfig,
  input: ClaudeSettingsInput,
  deps: ClaudeSettingsDeps = { verify: verifyClaudeAccount },
): Promise<{ settings: ClaudeAccountSettings; verified: boolean }> {
  const { dir, record } = resolveClaudeAccount(config, input.configDir);
  const profile = record.profile;
  if (input.profile !== undefined && input.profile !== profile) {
    throw new ApiError(400, "The sign-in method cannot be changed; add a new account instead");
  }
  const submitted = readClaudeFormValues(profile, input.secrets ?? {});
  const clear = input.clear ?? [];
  if (!Array.isArray(clear) || clear.some((k) => typeof k !== "string")) {
    throw new ApiError(400, "clear must be a list of setting names");
  }
  const allowed = new Set(claudeFormKeys(profile));
  for (const key of clear as string[]) {
    if (!allowed.has(key)) {
      throw new ApiError(400, `${key} is not a setting for this sign-in method`);
    }
  }

  const current = readClaudeSecrets(dir);
  const next: Record<string, string> = { ...current };
  for (const [key, value] of Object.entries(submitted)) {
    if (value) next[key] = value;
    else if (!isSecretEnvKey(key)) delete next[key];
  }
  for (const key of clear as string[]) delete next[key];
  Object.assign(next, PROFILE_FIXED_ENV[profile] ?? {});
  const missing = missingClaudeProfileEnv(profile, next);
  if (missing) throw new ApiError(400, `${missing} is required`);

  const label =
    typeof input.label === "string" && input.label.trim()
      ? input.label.trim().slice(0, 80)
      : record.label;
  const option = claudeProfileOptions().find((p) => p.id === profile)!;
  const signInKeys = [...option.required, ...option.optional];
  const verify = signInKeys.some((key) => (current[key] ?? "") !== (next[key] ?? ""));
  const fingerprint = claudeAccountFingerprint(profile, next);

  if (saving.has(dir)) {
    throw new ApiError(409, "Settings for this account are already being saved");
  }
  saving.add(dir);
  try {
    if (verify) {
      const dup = findDuplicateClaudeAccountError(config, dir, fingerprint);
      if (dup) throw new ApiError(409, dup);
      const staged = fs.mkdtempSync(path.join(os.tmpdir(), "claude-settings-"));
      try {
        const home = path.join(dir, CLAUDE_HOME_DIR);
        if (fs.existsSync(home)) {
          fs.cpSync(home, path.join(staged, CLAUDE_HOME_DIR), { recursive: true });
        }
        writeClaudeAccount(staged, { ...record, label, fingerprint }, next);
        const result = await deps.verify(config, staged);
        if (!result.ok) {
          throw new ApiError(
            400,
            redactSecrets(
              redactSecrets(`Verification failed, nothing was saved: ${result.error}`, next),
              current,
            ),
          );
        }
      } finally {
        fs.rmSync(staged, { recursive: true, force: true });
      }
    }
    writeClaudeAccount(
      dir,
      {
        ...record,
        label,
        fingerprint,
        ...(verify ? { verifiedAt: new Date().toISOString() } : {}),
      },
      next,
    );
  } finally {
    saving.delete(dir);
  }
  return { settings: getClaudeAccountSettings(config, dir), verified: verify };
}
