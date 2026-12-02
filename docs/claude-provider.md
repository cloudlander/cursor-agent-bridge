# Claude Code provider

The bridge can run **Claude Code** as a second agent next to the Cursor CLI. Both are driven over ACP (Agent Client Protocol). Claude Code goes through the ACP adapter `@agentclientprotocol/claude-agent-acp`. The adapter's `@anthropic-ai/claude-agent-sdk` dependency ships the native `claude` binary, so the bridge does not need a separate `@anthropic-ai/claude-code` install.

This page records how the adapter behaves (checked against adapter **0.114.0**, bundled Claude Code **2.1.333**) and how the bridge maps onto it.

## Runtime

| Item | Value |
|------|-------|
| npm package | `@agentclientprotocol/claude-agent-acp` (the `@zed-industries/claude-code-acp` and `@zed-industries/claude-agent-acp` packages are deprecated renames) |
| Pinned version | `CLAUDE_ACP_VERSION` in `src/lib/runtimes/claude-runtime.ts` |
| Install location | `~/.cursor-api-proxy/runtimes/claude/<version>/` (override the root with `CURSOR_BRIDGE_CLAUDE_RUNTIME_DIR`) |
| Install command | `npm install @agentclientprotocol/claude-agent-acp@<version>` in a staging dir, then renamed into place. No `-g`, no sudo |
| Size on disk | about 430 MB (the native `claude` binary is about 400 MB) |
| Launch | `node <runtime>/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js` with the bridge's own Node (the adapter needs Node 22+) |
| CLI override | `CLAUDE_CODE_EXECUTABLE` in the account's `secrets.env` points the adapter at another `claude` binary. It must be 2.1.328 or newer, because the adapter sends MCP servers and settings over stdin |

A failed account verification keeps the installed runtime.

## ACP behavior

**`initialize`**
- With credentials in the environment, `authMethods` is `[]`. The bridge skips `authenticate`. The adapter's only login methods are interactive terminal flows (`claude /login`, `auth login --console`), which a server cannot run.
- `agentCapabilities.mcpCapabilities` is `{ http: true, sse: true, acp: true }`. Stdio servers are accepted as well.
- The adapter sends `auth/status_update` notifications, for example `{ state: "authenticated", accounts: [{ label: "Anthropic API key" }] }`.

**`session/new`**
- There is **no `models` field**. Models come as a `configOptions` select with `id: "model"`, `category: "model"`. Its values (`default`, `opus`, `sonnet`, `haiku`, …) are what `session/set_config_option` takes. `acpSessionModelState()` turns that select into the same catalog Cursor sends, so model matching is shared.
- Other selects: `effort` (`default|low|medium|high|xhigh|max`), `fast` (`off|on`), `ultracode` (`off|on`), and `mode`.
- `modes.availableModes`: `default` (Manual), `acceptEdits`, `plan`, `auto`, `bypassPermissions`. The adapter starts in **`auto`**, so the bridge always sets the mode explicitly with `session/set_mode`.
- Each requested MCP server reports its status as an `agent_message_chunk` with `_meta.claudeCode.kind: "mcpServerStatus"`. A server that fails to start therefore shows up as text in the reply.

**Errors**
- A bad credential produces the text chunk `Invalid API key · Fix external API key`. `session/prompt` then fails with JSON-RPC `-32000 Authentication required`.

## Mode mapping

| Bridge mode | Claude permission mode | Notes |
|-------------|------------------------|-------|
| `agent` | `default` | Claude asks for every change. `CURSOR_BRIDGE_FORCE` auto-approves the request, as it does for Cursor |
| `plan` | `plan` | |
| `ask` | — | Not supported. Web chat returns `400 unsupported_mode`, and the Chat page hides the option for Claude accounts |

## Accounts

A Claude account is a directory under `~/.cursor-api-proxy/accounts/<name>/`, the same key Cursor accounts use:

```text
account.json    { "provider": "claude", "label", "profile", "fingerprint", "verifiedAt" }
secrets.env     KEY=VALUE credentials, mode 0600
claude-home/    template copied into each run's private CLAUDE_CONFIG_DIR
```

Only accounts with `verifiedAt` set join the account list. Profiles and their required variables:

| Profile | Required | Optional |
|---------|----------|----------|
| `direct` | `ANTHROPIC_API_KEY` | `ANTHROPIC_BASE_URL` |
| `subscription` | `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`) | |
| `gateway` | `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN` | `ANTHROPIC_CUSTOM_HEADERS` |
| `bedrock` | `CLAUDE_CODE_USE_BEDROCK=1`, `AWS_REGION` | AWS credentials or `AWS_BEARER_TOKEN_BEDROCK` |
| `vertex` | `CLAUDE_CODE_USE_VERTEX=1`, `CLOUD_ML_REGION`, `ANTHROPIC_VERTEX_PROJECT_ID` | `GOOGLE_APPLICATION_CREDENTIALS` |

Any profile can also set `HTTPS_PROXY`, `ANTHROPIC_MODEL`, `MAX_THINKING_TOKENS` and the other variables in `CLAUDE_ADVANCED_ENV`. The ACP child inherits only the bridge's spawn allowlist (`PATH`, `HOME`, temp dirs). Proxies and credentials therefore have to be in `secrets.env`.

Each run gets a fresh temporary `CLAUDE_CONFIG_DIR`, seeded from `claude-home/` and deleted when the run ends. Session transcripts and `.claude.json` never reach the account directory.

### Adding an account from the dashboard

**Agent accounts → Add Claude Code** (or **Use Claude Code instead** on the sign-in gate) opens a form: sign-in method, the variables for that method, optional advanced settings, a display name and the account folder name. Submitting runs three steps, shown in a progress dialog that you can close and reopen while it runs:

1. **Install runtime**: installs the pinned adapter once (skipped when already installed).
2. **Verify credentials**: sends one short test message to Claude. A failure removes the account folder, keeps the runtime and shows the first auth error line with credential values masked.
3. **Add account**: writes `verifiedAt` and registers the account in the pool.

API (unauthenticated like the rest of the dashboard; the body carries credentials and is never logged):

| Method | Path | Purpose |
|--------|------|---------|
| `GET` | `/api/claude-account/options` | Profiles, form fields, secret keys, runtime install state |
| `POST` | `/api/claude-account` | `{ "profile", "secrets": { KEY: value }, "label?", "name?" }` → `202` with a session |
| `GET` | `/api/claude-account/status?session=<id>` | Session step, status, install log tail and error. Without `session`, the running one |

Only one add runs at a time (`409` otherwise). `CLAUDE_CODE_EXECUTABLE` is not accepted by the form because it runs an arbitrary binary; set it by hand in `secrets.env`. Remove an account with **Remove** on its card.

### Creating an account by hand

```bash
node -e 'import("./dist/lib/runtimes/claude-runtime.js").then(m => m.installClaudeRuntime()).then(s => console.log(s))'
mkdir -p ~/.cursor-api-proxy/accounts/claude-work/claude-home
cd ~/.cursor-api-proxy/accounts/claude-work
printf 'ANTHROPIC_API_KEY=%s\n' "$KEY" > secrets.env && chmod 600 secrets.env
printf '{"provider":"claude","label":"Claude (work)","profile":"direct","verifiedAt":"%s"}\n' "$(date -u +%FT%TZ)" > account.json
```

Restart the bridge, or add any account from the dashboard so the pool is rescanned. The account then appears in the Chat page account switcher, marked `✳ … (Claude Code)`.

## Routing

- `/v1/*` rotates **Cursor accounts only** (`getNextAccountConfigDir("cursor")`). Model-based routing to Claude is planned.
- Web chat runs the account picked in the switcher. `GET /api/agent/models?configDir=<claude account>` returns the Claude catalog with `provider: "claude"` and `modes: ["agent", "plan"]`.
