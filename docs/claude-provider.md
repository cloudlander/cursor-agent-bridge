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
- Each requested MCP server reports its status as an `agent_message_chunk` with `_meta.claudeCode.kind: "mcpServerStatus"`. The bridge drops these chunks from the reply (`isAcpServerStatusChunk`) and logs them under `NODE_DEBUG=cursor-api-proxy:acp`, so a server that fails to start does not pollute the answer.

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

`ENABLE_TOOL_SEARCH=false` makes Claude Code load every enabled MCP tool definition up front instead of deferring them behind `ToolSearch`. Set it for an `ANTHROPIC_BASE_URL` backend that does not expand `tool_reference` results; otherwise the model sees an empty `ToolSearch` result and keeps retrying. The cost is a larger prompt on every turn.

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
| `GET` | `/api/claude-account/settings?configDir=<dir>` | `{ name, configDir, label, profile, values, masked, verifiedAt }`: form variables, credentials only masked |
| `PUT` | `/api/claude-account/settings` | `{ "configDir", "label?", "secrets?": { KEY: value }, "clear?": [KEY] }` → `{ settings, verified }` |

Only one add runs at a time (`409` otherwise). `CLAUDE_CODE_EXECUTABLE` is not accepted by the form because it runs an arbitrary binary; set it by hand in `secrets.env`. Remove an account with **Remove** on its card.

### Editing an account

**Settings** on a Claude Code account row opens the add form in edit mode. The sign-in method and the account folder cannot be changed; add a new account for a different method (`profile` in the `PUT` body must match, else `400`). Credential fields start blank and show the masked saved value: blank keeps it, **Clear saved value** (`clear`) removes an optional one. A blank non-credential field removes that variable. Variables the form does not show, such as `CLAUDE_CODE_EXECUTABLE`, are kept.

Changing any sign-in variable (for example the key, token, base URL or custom headers) first runs the duplicate-credential check (`409`) and sends one test message using a temporary copy of the account. If the test fails, nothing is written and the error comes back with credentials masked (`400`). On success the files are written, along with a new `fingerprint` and `verifiedAt`. A change to only the display name or the advanced variables is saved without a test message. One save per account runs at a time (`409`). `secrets.env` is read at every launch, so changes apply to the next run without a restart; runs already in progress keep the old values.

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

- **Web chat** runs the account picked in the switcher. `GET /api/agent/models?configDir=<account>` returns `provider`, the model list, and `capabilities: { modes, options }`. For Claude, `modes` is `["agent", "plan"]` and `options` are the `effort` and `fast` selects the session reported (the `default` entry is dropped). The Chat page builds the mode list and one select per option from this response, so nothing about Claude is hard-coded in the UI.
- **Effort and fast ride on the model id.** The Chat page stores `sonnet-high-fast` as the thread model; the ACP layer splits the suffixes and applies them as `session/set_config_option` (same decision Cursor model ids use). `resolveClaudeModel` keeps the suffixed id instead of falling back. Effort/fast selects are shown for the account, not per model, so a model without effort (for example Haiku) fails at run time with the adapter's message.
- **A chat can switch provider between turns.** Every turn resends the whole history, so the context carries over; switching to the other provider resets the model to that account's default and reloads its model list. While a turn is running the thread is pinned: the switcher disables accounts of the other provider, and `POST /api/agent/chat` answers `409 provider_locked` if a stale client tries anyway. Each assistant message records the `Provider/model:mode` it ran with (`runInfo`, for example `Cursor/default:agent`, `Claude/sonnet-high:plan`) and shows it dimly in the message action row, left of Copy; the Chat page sends the label as `runInfo` in the `/api/agent/chat` body and the server falls back to the resolved values.
- **`/v1/*`** rotates Cursor accounts unless the model id starts with `claude/`. `claude/sonnet`, `claude/opus-high`, `claude/default` run on a Claude account (`getNextAccountConfigDir("claude")`); `reasoning_effort` becomes the effort suffix. Anthropic-style names such as `claude-opus-4-6` still mean the Cursor model. An id the Claude catalog lacks returns `400 model_not_found` (no silent fallback), `x-cursor-mode: ask` returns `400 unsupported_mode`, and a missing Claude account returns `400 no_claude_account`. `GET /v1/models` lists `claude/<id>` rows (owned by `anthropic`) after the Cursor rows when a Claude account exists. All four `/v1` handlers (chat completions, responses, completions, Anthropic messages) share this routing (`v1-model-route.ts`).

## Context loaded into a Claude run

Claude reads none of Cursor's config, so a real run (not the model-catalog probe) gets the context through its private `CLAUDE_CONFIG_DIR` and `session/new` (`claude-run-context.ts`, `mcp-acp-bridge.ts`). Nothing is written into the user's workspace.

| What | How |
|------|-----|
| Workspace `AGENTS.md` and `alwaysApply` rules in `.cursor/rules/*.mdc` | Written into the run's `CLAUDE.md` (the account template's `CLAUDE.md` stays first). Capped at 128 KB |
| Skills | Each folder in `~/.cursor/skills` (user and plugin skills; not Cursor's built-in `skills-cursor`) is symlinked into the run's `skills/` |
| MCP servers | Every server from `mcp.json` that the Tools view has not disabled, converted to ACP (`stdio`, `http`, `sse`; `${env:NAME}` and `${workspaceFolder}` are expanded) and passed in `session/new`. The client-tool bridge server is added after them |
| Chat-only runs | The run's `settings.json` gets `permissions.deny` for `Bash`, `Edit`, `MultiEdit`, `Write`, `NotebookEdit` |

MCP OAuth is separate from Cursor's: a server that needs sign-in must be signed in for the Claude account from **Plugins → OAuth login → Claude Code** (`claude mcp login`, run in a pseudo-terminal by `claude-mcp.ts`). Tokens are stored under `mcpOAuth` in the account's `claude-home/.credentials.json`, and a run (or check) copies back the entries it refreshed when it ends, because Claude rotates refresh tokens. The Tools page shows the selected account's status: Claude accounts are checked with `claude mcp list` on a private config dir whose `.claude.json` lists the same servers a run passes to `session/new`. On macOS Claude keeps these tokens in the Keychain instead, so the file copy does not apply there.

Limits: Claude's other permission modes (`acceptEdits`, `bypassPermissions`) are not exposed, because `agent` with `CURSOR_BRIDGE_FORCE` already approves every request.
