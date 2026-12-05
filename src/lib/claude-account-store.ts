/**
 * Claude Code accounts live beside Cursor accounts under
 * `~/.cursor-api-proxy/accounts/<name>/`, keyed by the same config dir path:
 *
 * - `account.json`  `{ provider: "claude", label, profile, fingerprint, verifiedAt }`
 * - `secrets.env`   KEY=VALUE credentials (mode 0600); never returned unmasked
 * - `claude-home/`  template copied into each run's private `CLAUDE_CONFIG_DIR`
 *
 * A Cursor account dir has `cli-config.json` and no `account.json`.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export const CLAUDE_ACCOUNT_FILE = "account.json";
export const CLAUDE_SECRETS_FILE = "secrets.env";
export const CLAUDE_HOME_DIR = "claude-home";

export type ClaudeAuthProfile =
  | "direct"
  | "subscription"
  | "gateway"
  | "bedrock"
  | "vertex";

export type ClaudeAccountRecord = {
  provider: "claude";
  label: string;
  profile: ClaudeAuthProfile;
  fingerprint?: string;
  verifiedAt?: string;
  runtimeVersion?: string;
};

export const CLAUDE_PROFILE_ENV: Record<
  ClaudeAuthProfile,
  { required: readonly string[]; optional: readonly string[] }
> = {
  direct: { required: ["ANTHROPIC_API_KEY"], optional: ["ANTHROPIC_BASE_URL"] },
  subscription: { required: ["CLAUDE_CODE_OAUTH_TOKEN"], optional: [] },
  gateway: {
    required: ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN"],
    optional: ["ANTHROPIC_CUSTOM_HEADERS"],
  },
  bedrock: {
    required: ["CLAUDE_CODE_USE_BEDROCK", "AWS_REGION"],
    optional: [
      "AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY",
      "AWS_SESSION_TOKEN",
      "AWS_PROFILE",
      "AWS_BEARER_TOKEN_BEDROCK",
      "ANTHROPIC_BEDROCK_BASE_URL",
    ],
  },
  vertex: {
    required: [
      "CLAUDE_CODE_USE_VERTEX",
      "CLOUD_ML_REGION",
      "ANTHROPIC_VERTEX_PROJECT_ID",
    ],
    optional: ["GOOGLE_APPLICATION_CREDENTIALS", "ANTHROPIC_VERTEX_BASE_URL"],
  },
};

/** Optional variables any profile may set (shown folded in the account form). */
export const CLAUDE_ADVANCED_ENV = [
  "ANTHROPIC_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
  "NODE_EXTRA_CA_CERTS",
  "API_TIMEOUT_MS",
  "MAX_THINKING_TOKENS",
  "CLAUDE_CODE_MAX_OUTPUT_TOKENS",
  "ENABLE_TOOL_SEARCH",
  "DISABLE_TELEMETRY",
  "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
  "CLAUDE_CODE_EXECUTABLE",
] as const;

const PROFILES = new Set<string>(Object.keys(CLAUDE_PROFILE_ENV));
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SECRET_KEY = /KEY|TOKEN|SECRET|PASSWORD|HEADERS|CREDENTIALS/i;

export function isClaudeAuthProfile(value: unknown): value is ClaudeAuthProfile {
  return typeof value === "string" && PROFILES.has(value);
}

export function readClaudeAccount(
  configDir: string,
): ClaudeAccountRecord | undefined {
  try {
    const raw = JSON.parse(
      fs.readFileSync(path.join(configDir, CLAUDE_ACCOUNT_FILE), "utf-8"),
    ) as Partial<ClaudeAccountRecord>;
    if (raw?.provider !== "claude") return undefined;
    return {
      provider: "claude",
      label:
        typeof raw.label === "string" && raw.label.trim()
          ? raw.label.trim()
          : path.basename(configDir),
      profile: isClaudeAuthProfile(raw.profile) ? raw.profile : "direct",
      ...(typeof raw.fingerprint === "string" ? { fingerprint: raw.fingerprint } : {}),
      ...(typeof raw.verifiedAt === "string" ? { verifiedAt: raw.verifiedAt } : {}),
      ...(typeof raw.runtimeVersion === "string"
        ? { runtimeVersion: raw.runtimeVersion }
        : {}),
    };
  } catch {
    return undefined;
  }
}

export function isClaudeAccountDir(configDir: string): boolean {
  return readClaudeAccount(configDir) !== undefined;
}

/** Only verified Claude accounts join the pool (a failed onboarding leaves none). */
export function isVerifiedClaudeAccountDir(configDir: string): boolean {
  return Boolean(readClaudeAccount(configDir)?.verifiedAt);
}

function unquote(value: string): string {
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'")))
  ) {
    const inner = value.slice(1, -1);
    return value.startsWith('"')
      ? inner.replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\")
      : inner;
  }
  return value;
}

export function parseSecretsEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const body = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eq = body.indexOf("=");
    if (eq <= 0) continue;
    const key = body.slice(0, eq).trim();
    if (!ENV_KEY.test(key)) continue;
    out[key] = unquote(body.slice(eq + 1).trim());
  }
  return out;
}

export function formatSecretsEnv(vars: Record<string, string>): string {
  const lines = Object.entries(vars)
    .filter(([key, value]) => ENV_KEY.test(key) && value !== "")
    .map(([key, value]) =>
      /[\s"'#\\]/.test(value)
        ? `${key}="${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`
        : `${key}=${value}`,
    );
  return lines.length ? `${lines.join("\n")}\n` : "";
}

export function readClaudeSecrets(configDir: string): Record<string, string> {
  try {
    return parseSecretsEnv(
      fs.readFileSync(path.join(configDir, CLAUDE_SECRETS_FILE), "utf-8"),
    );
  } catch {
    return {};
  }
}

export function isSecretEnvKey(key: string): boolean {
  return SECRET_KEY.test(key);
}

export function maskSecretValue(key: string, value: string): string {
  if (!isSecretEnvKey(key)) return value;
  if (value.length <= 12) return "••••";
  return `${value.slice(0, 4)}…${value.slice(-4)}`;
}

/** Secrets with credential values masked: the only form the API may return. */
export function maskedClaudeSecrets(configDir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(readClaudeSecrets(configDir))) {
    out[key] = maskSecretValue(key, value);
  }
  return out;
}

/** Missing required variable for `profile`, if any. */
export function missingClaudeProfileEnv(
  profile: ClaudeAuthProfile,
  secrets: Record<string, string>,
): string | undefined {
  return CLAUDE_PROFILE_ENV[profile].required.find(
    (key) => !secrets[key]?.trim(),
  );
}

/**
 * Stable id for one credential at one endpoint, for duplicate detection.
 * Hashes the full credential; only the 12-char digest is stored.
 */
export function claudeAccountFingerprint(
  profile: ClaudeAuthProfile,
  secrets: Record<string, string>,
): string {
  const parts = [
    profile,
    secrets.ANTHROPIC_BASE_URL ??
      secrets.ANTHROPIC_BEDROCK_BASE_URL ??
      secrets.ANTHROPIC_VERTEX_BASE_URL ??
      "",
    secrets.ANTHROPIC_API_KEY ??
      secrets.CLAUDE_CODE_OAUTH_TOKEN ??
      secrets.ANTHROPIC_AUTH_TOKEN ??
      secrets.AWS_BEARER_TOKEN_BEDROCK ??
      secrets.AWS_ACCESS_KEY_ID ??
      secrets.AWS_PROFILE ??
      secrets.ANTHROPIC_VERTEX_PROJECT_ID ??
      "",
    secrets.AWS_REGION ?? secrets.CLOUD_ML_REGION ?? "",
  ];
  return createHash("sha256").update(parts.join("\n")).digest("hex").slice(0, 12);
}

export function writeClaudeAccount(
  configDir: string,
  record: ClaudeAccountRecord,
  secrets: Record<string, string>,
): void {
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(configDir, CLAUDE_HOME_DIR), { recursive: true, mode: 0o700 });
  const secretsPath = path.join(configDir, CLAUDE_SECRETS_FILE);
  fs.writeFileSync(secretsPath, formatSecretsEnv(secrets), { mode: 0o600 });
  fs.chmodSync(secretsPath, 0o600);
  fs.writeFileSync(
    path.join(configDir, CLAUDE_ACCOUNT_FILE),
    `${JSON.stringify(record, null, 2)}\n`,
    { mode: 0o600 },
  );
}
