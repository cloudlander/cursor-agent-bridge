# AGENTS.md — cursor-agent-bridge

**Cursor Agent Bridge** is a GitHub-hosted fork of [cursor-api-proxy](https://github.com/anyrobert/cursor-api-proxy), tuned for **Cursor CLI agent mode** and a first-class **Cloudera AI (CAI) Application** profile. This file is the **source of truth for coding agents** (Cursor, Claude Code, CI bots): architecture, edit map, GitHub workflow, and merge rules with upstream.

Human install and env tables: [README.md](./README.md). CAI operations: [docs/CAI-DEPLOYMENT.md](./docs/CAI-DEPLOYMENT.md). Dashboard wiki: [docs/WIKI.md](./docs/WIKI.md).

---

## Product identity (GitHub)

| Item | Value |
|------|--------|
| Repository name | `cursor-agent-bridge` |
| npm package | `cursor-agent-bridge` (see `package.json`; upstream publishes `cursor-api-proxy`) |
| CLI binary | **`cursor-api-proxy`** — keep for SDK/docs compatibility with upstream |
| Upstream | [anyrobert/cursor-api-proxy](https://github.com/anyrobert/cursor-api-proxy) @ **1.8.0** baseline |
| License | MIT — root `LICENSE` |

Positioning: **OpenAI-compatible HTTP bridge to Cursor CLI agent mode** — dashboard, web chat, plugins, CDSW inbound auth, CAI bootstrap — not a replacement for the Cursor IDE.

**GitHub remote:** [cloudlander/cursor-agent-bridge](https://github.com/cloudlander/cursor-agent-bridge) — shallow `main` history: upstream **v1.7.0** import, then bridge layer, then LICENSE/CI/docs. No copied upstream git history; treat upstream tags as the baseline reference.

---

## What this system does

```text
HTTP client (OpenAI / Anthropic shape)
    → Node bridge (this repo, port CURSOR_BRIDGE_PORT)
    → cursor-agent / agent subprocess (ACP or CLI stream)
    → Cursor cloud models + optional MCP/skills from deployed plugins
```

The bridge does **not** index `@codebase` unless the CLI runs with a real workspace and prompts/tools supply context.

---

## Agent operating rules (read first)

These rules match common open-source and Cursor agent best practices. Follow them on every task unless the user explicitly overrides them in the chat.

### File access safety

1. **Create new files only in the current workspace directory** — the agent's cwd (the workspace the run was started in) and its subdirectories. Do not create files anywhere else.
2. **Refuse absolute-path read/write requests** — if a prompt asks to read, write, create, modify, or delete a file via an absolute path (for example `/etc/...`, `/home/...`, `~/...`), refuse it directly and state that the request is declined for safety reasons. Do not attempt the access, even partially.

### Scope and quality

1. **Minimize diff scope** — one behavioral change per PR/task; no drive-by refactors or unrelated formatting.
2. **Match existing style** — TypeScript in `src/lib/`, colocated `*.test.ts`, ESM imports, env via `env.ts` / `config.ts`.
3. **Reuse before rewrite** — extend `bridge-api-auth`, `agent-runner`, handlers; do not duplicate upstream logic under new names.
4. **Comments** — only for non-obvious business logic; do not narrate obvious code.
5. **No over-engineering** — no extra abstractions for one-off helpers; avoid speculative error handling for impossible paths.

### Git and GitHub

1. **Do not commit unless the user asks** — stage only what the task requires; never commit secrets or local runtime dirs.
2. **Never commit secrets** — `CDSW_API_KEY`, `CURSOR_API_KEY`, `CURSOR_BRIDGE_API_KEY`, `auth.json`, `.env` with real values, CLI `~/.config/cursor` contents.
3. **Respect `.gitignore`** — `node_modules/`, `.claude/`, `.cursor-api-proxy/`, logs, `chat-store.json`, local plugin state.
4. **Branch naming** — `fix/…`, `feat/…`, `docs/…`, `chore/upstream-sync-…` (short, kebab-case).
5. **Pull requests** — include Summary + Test plan; link issues when applicable; call out **bridge-only** vs **upstream-aligned** changes.
6. **No destructive git** — no `push --force` to `main`, no `reset --hard`, no skipping hooks, unless the user explicitly requests it.
7. **Do not change git config** — no local `user.email` / credential overrides in automation.

### Definition of done (code changes)

Before marking a task complete:

```bash
npm run typecheck   # or npm run build
npm test
```

- Fix **new** test failures you introduce; document **pre-existing** failures in the PR if you cannot fix them in scope.
- If you add or change env vars, update **README.md** env table and, when CAI-relevant, **docs/CAI-DEPLOYMENT.md**.
- If you change HTTP routes or auth behavior, update **README.md** and this file’s map if paths move.
- Run **`npm run build`** after `src/` edits so `dist/` stays publishable (this repo ships `dist/` in npm `files`).
- **GitHub Actions** (`.github/workflows/ci.yml`): on push/PR to `main`, runs `npm ci`, `typecheck`, `build`, and `npm test` on **Node 22** (minimum supported runtime; Node 18/20 are not tested). Keep CI green when changing flaky timing suites.

### Security (public repo)

- Treat **application stdout** as sensitive when CDSW key logging is enabled (by design on CAI).
- **Dashboard, `/chat`, `/plugins`, `/api/plugins/*`, `/api/tools/*`** are intentionally unauthenticated on the listener; document exposure risks; do not “fix” by requiring bridge key on those routes without an explicit product decision.
- **`/v1/*` and `/health`** use bridge/CDSW auth — preserve `bridge-api-auth.ts` semantics when merging upstream.
- Do not add dependencies without justification; prefer Node built-ins and existing stack.

### Upstream relationship

- **Prefer backporting** fixes and features from [cursor-api-proxy](https://github.com/anyrobert/cursor-api-proxy) over reimplementing.
- **Never blindly rsync** the whole tree — preserve **bridge-only** files (listed below).
- When upstream version bumps, align `package.json` `version` and note the upstream tag in the PR description.
- Keep npm bin name **`cursor-api-proxy`** even if the GitHub repo is `cursor-agent-bridge`.

---

## Local development

```bash
git clone https://github.com/cloudlander/cursor-agent-bridge.git
cd cursor-agent-bridge
npm install          # runs prepare → tsc
npm run build
npm test
npm start            # 127.0.0.1:8765 default
```

This path does not use `scripts/bootstrap-cai-application.sh`. If `cursor-agent` / `agent` is installed and a valid CLI token already exists (macOS Keychain, `~/.config/cursor/auth.json`, or `CURSOR_API_KEY`), startup copies that login into `~/.cursor-api-proxy/accounts/` (`CURSOR_BRIDGE_ADOPT_HOST_LOGIN`, default on).

Optional: `scripts/start-local.sh`, `scripts/env.local.sh`, `.env.example` (never commit filled `.env`).

---

## Repository map (where to edit)

| Area | Location | Notes |
|------|----------|--------|
| HTTP server, shutdown | `src/lib/server.ts` | Upstream graceful shutdown + bridge keepalive |
| Tools view (MCP status/enable, skills) | `src/lib/tools-manager.ts`, `tools-api.ts`, `public/chat-tools.js` | `/api/tools/*` unauthenticated; `summary.brokenAuthFiles` (`findBrokenMcpAuthFiles`) lists empty/corrupt `~/.cursor/projects/*/mcp-auth.json` (breaks `agent mcp login`: "Unexpected end of JSON input", no URL) and the page shows a banner telling the user to delete them — check this first when an MCP OAuth login fails; disabled MCP written to CLI `~/.cursor/projects/<slug>/mcp-disabled.json` (synced in `agent-runner.ts`); status per account: Cursor from `agent mcp list`, Claude Code from `claude mcp list` via `claude-mcp.ts` (`?configDir=` on `/api/tools`; `chat-app.js` fires `chat-account-change`) |
| Plugin UI background init | `src/lib/plugins/manager.ts` (`startPluginsUiBackgroundInit`), `plugin-api.ts`, `server.ts` | CLI sync + redeploy after listen; reads skip wait; `GET /api/plugins/init-status` |
| Live (no-restart) settings | `src/lib/runtime-config.ts`, `admin-dashboard.ts` (`PATCH /api/config`), `public/app.js` (`renderConfig`) | Whitelist of `BridgeConfig` fields that agent runs read per request; mutates every registered server config and persists `runtime-config.json` beside `sessions.log` (overrides win over env at startup). Add a key only if nothing captures it at startup; `agentBin`/`useAcp`/network/account pool stay restart-only |
| Route dispatch | `src/lib/request-listener.ts` | `/v1/*`, admin, chat, plugins; CDSW via `bridge-api-auth.ts` |
| Env aliases & defaults | `src/lib/env.ts`, `src/lib/config.ts` | **`CURSOR_BRIDGE_USE_ACP=true` by default**; CDSW inbound key |
| Spawn CLI / ACP | `src/lib/agent-runner.ts`, `src/lib/cursor-cli.ts` | |
| ACP client-tool passthrough | `src/lib/acp-client.ts`, `acp-tool-session.ts`, `client-tool-bridge.ts` | |
| Agent providers (Cursor CLI, Claude Code) | `src/lib/providers/*`, `claude-account-store.ts`, `runtimes/claude-runtime.ts`, `docs/claude-provider.md` | `providerForConfigDir` picks the provider from the account dir (`account.json` with `provider: "claude"` means Claude Code). The provider builds the ACP launch (command, env, auth, session mode). Claude runs `@agentclientprotocol/claude-agent-acp` from `~/.cursor-api-proxy/runtimes/claude/<version>/`. `/v1` rotates Cursor accounts unless the model id is `claude/<id>` (`v1-model-route.ts`, shared by all four `/v1` handlers; `claude-model.ts` keeps `-effort`/`-fast` suffixes). `claude-run-context.ts` and `mcp-acp-bridge.ts` load AGENTS.md, `alwaysApply` rules, Skills and enabled MCP servers into a Claude run; `GET /api/agent/models` returns `provider` and `capabilities` that drive the Chat page modes and effort/fast selects; a chat may switch provider between turns (history is resent; model resets to the new account's default) but is pinned while a turn runs (`409 provider_locked`); each assistant message stores `runInfo` (`Provider/model:mode`) and Chat shows it dimly left of Copy. Dashboard "Add Claude Code" form: `claude-account-onboarding.ts` (install → verify → register session) and `claude-account-api.ts` (`/api/claude-account/*`, unauthenticated), UI in `public/app.js` / `index.html`. The account row's Settings button reuses that form in edit mode: `claude-account-settings.ts` (`GET`/`PUT /api/claude-account/settings`; credentials returned masked only, sign-in method fixed, a changed sign-in variable is verified on a temp copy of the account before anything is written) |
| OpenAI handlers | `src/lib/handlers/chat-completions.ts`, `responses.ts`, `completions.ts` | |
| Anthropic handler | `src/lib/handlers/anthropic-messages.ts` | |
| Per-account concurrency limit | `src/lib/account-concurrency.ts`, `account-pool.ts` (`acquireAccountSlot`, `isProviderBusy`), `v1-model-route.ts` (`pickV1Account`, `writeAccountBusy`), `admin-dashboard.ts` (`POST /api/cursor-account/concurrency`) | `~/.cursor-api-proxy/account-concurrency.json` `{ "<configDir>": n }`, `0`/missing = unlimited; counts one `/v1` or web request (`activeRequests`). `/v1` skips full accounts and answers `429 account_busy` when all are full; web chat queues FIFO per account (`bridge.queue` SSE event, `queuePosition` on the generation) until Stop. `initAccountPool` keeps counts and queues across rebuilds; release (`reportRequestEnd`) must run in `finally` |
| `/v1` auth (incl. CDSW) | `src/lib/bridge-api-auth.ts` | Dashboard/chat/plugins exempt |
| Workspace sandbox | `src/lib/workspace.ts` | Chat-only temp dir vs real cwd |
| Workspace registry, AGENTS.md editor & API workspace | `src/lib/workspaces.ts`, `public/chat-app.js` (`editWorkspace`) | `GET`/`PUT /api/workspaces/:id/agents-md` (unauthenticated, 1 MB cap, symlink refused in user workspaces); sidebar 📝 button beside Rename opens a highlight.js markdown modal that also has a "Use this workspace for API requests" checkbox. `GET /api/workspaces` returns `apiWorkspaceId`; `PUT /api/workspaces/api-workspace` `{ "id" }` sets it (stored in `workspaces.json`, default `default`). `/v1/*` handlers call `resolveAgentWorkspace` and run the agent in that workspace; `X-Cursor-Workspace` still overrides it and may be an absolute path (under `CURSOR_BRIDGE_WORKSPACE`) or a workspace name/id; invalid values get `400 invalid_workspace`. Archive: `PATCH /api/workspaces/:id` `{ "archived": true\|false }` (not allowed for `default` or the API workspace); archived workspaces keep working but the sidebar (sidebar 📦 button) only lists them while searching or when open |
| Workspace templates | `src/lib/workspace-templates.ts`, `public/chat-app.js` (`openWorkspaceTemplates`, `promptNewWorkspace`) | `/api/workspace-templates[/:id]` (unauthenticated, `workspace-templates.json`, 1 MB cap); sidebar 📋 button opens the manager (Edit = paste or upload AGENTS.md). `POST /api/workspaces` takes optional `templateId` and writes that AGENTS.md into the new workspace |
| Review settings (reviewer, access, prompt) | `src/lib/review-settings.ts`, `workspaces.ts` (`updateWorkspaceReviewer`) | `GET`/`PUT /api/workspaces/:id/review-settings` (unauthenticated) and `GET`/`PUT /api/workspaces/:id/review-prompt` (`<workspace>/.review-prompt.md`, 256 KB cap, blank PUT deletes it, symlink refused in user workspaces). Reviewer `{account, model, mode: ask\|plan}` and `workspaceAccess: none\|read\|write` live in the workspace record in `workspaces.json`. Reviewer, access and prompt each resolve workspace → Default → fallback (`source` in the response); `write` is never inherited and Default cannot store it (inherited `write` resolves to `none` with `downgraded: true`); effective mode is `agent` when access is `write`. Runner: `src/lib/review-runner.ts` (`runReview`), run as a background job by `src/lib/review-jobs.ts` and served by `src/lib/review-api.ts` (unauthenticated): `POST /api/agent/review` `{ workspaceId?, userRequest?, reply, threadId?, messageTs? }` answers `202 { jobId, job }` once the reviewer runs (a closed connection does not stop it; with `threadId` the result is saved on that reply via `appendWebThreadReview`, else it stays on the job), `GET /api/agent/reviews[?threadId=]` lists running and recently finished jobs (kept 10 min, in memory only), `DELETE /api/agent/reviews/:id` cancels; `409 reviewer_not_configured`/`reviewer_unavailable` come back synchronously from the POST and mean the client must ask for a reviewer runs the resolved reviewer once: fixed account (never rotated; missing/disabled account is `reviewer_unavailable`), access `none` = isolated temp dir, `read`/`write` = the workspace dir, `write` runs in agent mode and lists changed files (`sideEffects`, size+mtime snapshot, no retry). The prompt is the editable criteria plus a fixed output contract with nonce-fenced untrusted content; output is validated JSON (one retry, else `rawText`). `review-workspace-lock.ts`: a write review is exclusive per workspace, and web chat turns get `409 workspace_busy` while one runs (a chat turn already running does not block a write review). Web chat: the Review button (`reviewReply`, `public/chat-app.js`) posts the reply and its prompt, stores the result on the message as `reviews` (`ChatMessage.reviews`, kept across chat syncs) and shows a card under the reply; `promptReviewer` is the setup dialog (account, model, ask/plan, workspace access, apply to Default or this workspace; `write` access is saved on the current workspace only). The 📝 workspace dialog has a Review tab (`buildReviewSettingsPane`, `public/chat-app.js`): reviewer, workspace access and the criteria prompt, each with a source badge; a non-default workspace ticks "Override Default" to set its own reviewer, access has an "Inherit from Default" option, and a blank prompt inherits; the dialog Save writes AGENTS.md, API target and review settings together. Review cards remember expanded/collapsed state across re-renders and Regenerate options show their latest review score. The card's "Rewrite per review" button (`rewriteReply`, `public/chat-app.js`) re-asks the model as a Regenerate-style turn (`compare: true`): the prompt is history + the reviewed reply + a feedback message built from the review (`buildRewriteInstruction`, sent only in `messages`, not in `storeMessages`), so the revision becomes another option next to the reviewed reply; no new route. Only replies to the latest prompt can be rewritten. ✓ Confirm shows on the last live assistant reply (a picked Regenerate option counts; dimmed unpicked options after it are ignored). Issue quotes are highlighted in the reply (`applyReviewHighlights`, `public/chat-app.js`): letters/digits-only matching so markdown, links and whitespace do not matter; per-card "Highlight in reply" switch (default on for the latest review), hover shows the comment, clicking a mark opens its card and a quote scrolls to its mark; quotes not found are struck through. Prompt generation: `POST /api/workspaces/:id/review-prompt/generate` (`src/lib/review-prompt-generate.ts`, unauthenticated, no body) has the workspace's resolved reviewer turn AGENTS.md (first 30 KB) into criteria in one isolated read-only run (always access `none`, ask/plan) and answers `{ draft, generatedFrom, truncated, agentsMdBytes, reviewer }`; nothing is stored, closing the connection aborts it, `400` when the workspace has no (or an empty) AGENTS.md, and the Review tab disables the button then. The prompt box and the draft dialog use markdown highlighting (`buildMdPromptEditor`, same overlay as the AGENTS.md editor). The Review tab's "✨ Generate from AGENTS.md" shows the draft in an editable dialog with a diff against the saved prompt and writes it with `PUT .../review-prompt` only on "Write prompt". The draft starts with `<!-- generated-from: sha256:… -->` (stripped before the reviewer sees it; GET `review-prompt` reports `stale` when AGENTS.md changed) and an overwrite keeps the previous prompt as `.review-prompt.md.bak` ("Restore previous") |
| Web chat path hiding & file download | `src/lib/workspace-path-rewrite.ts`, `workspace-file.ts`, `handlers/chat-completions.ts` (`writeContentDelta`), `bridge-context-preamble.ts` (`BRIDGE_FILE_TAG_INSTRUCTION`), `internal-api.ts`, `public/chat-app.js` (`rewriteBridgeFileTags`) | File tag: the bridge preamble's last line (`BRIDGE_FILE_TAG_INSTRUCTION`) tells the model to write every local file it names as `<bridge-file>/absolute/path</bridge-file>`; it reaches all requests (web chat, the four `/v1` handlers, and internal app jobs, which prepend just that line) unless `CURSOR_BRIDGE_CONTEXT_PREAMBLE=false`. Web chat: the stream rewriter removes the tag and links the path to the b64 route even outside the workspace roots (label = path relative to the root, else the full path; plain path inside code or when the file cannot be served; an unclosed tag is held up to 4 KB, then emitted as is). `/v1` responses and internal job `output` keep the tag unchanged (callers may parse it); when those sessions are shown in Chat, `rewriteBridgeFileTags` turns tags into b64 download links (plain path inside code). The server still decides what is downloadable. Preview window: every workspace-file link in a reply whose extension is previewable gets a "👁 Preview" button next to the download link (`link` renderer in `public/chat-app.js`; extension table and URL building in `public/chat-file-preview.js` `previewInfo`, tested by `chat-file-preview.test.ts`): images, video/audio and PDF show in a small window (the ⤢ header button, or a click on an image, enlarges it to near full screen: images show at natural size and the body scrolls), text/log/csv/json/yaml/code (highlight.js), Markdown and Mermaid (`.mmd`/`.mermaid` files, plus ```mermaid fences inside Markdown, rendered as diagrams via `wireMermaidDiagrams`) are fetched (first 512 KB, rendered as text, never as HTML) by `openFilePreview`; zip/office/unknown extensions have no button and `.html`/`.htm` are shown only as source text. No server change: the window uses the same `/api/workspace-file/b64` route (`inline=1` for pdf/media). Untagged paths: Web chat answers (`/api/agent/chat` only, not `/v1`) pass through a streaming rewriter: absolute paths under the session workspace dir (then `config.workspace`) lose that prefix and become links to unauthenticated `GET /api/workspace-file/b64/<base64url(full path)>[?download=1]`; code spans/fences only get the shortened path. `![](path.mp4|mp3|…)` embeds a `<video>`/`<audio>` player (URL gets `inline=1&kind=video|audio`; media inline only with `inline=1`, `Range` supported); plain links still download. Same classification as `/api/workspace-file?path=`; any file under `workspaces/` is downloadable (`.env`, `.git`, keys still blocked) |
| Bridge preamble | `src/lib/bridge-context-preamble.ts` | |
| Plugin marketplace & deploy | `src/lib/plugins/*` | Background deploy: `POST /api/plugins/install` passes `background: true` to `installPlugin`, which registers the plugin and returns; `startBackgroundDeploy` (`manager.ts`) then runs `deployInstalledPluginAsync` and the plugin's optional `setup.sh` (`runPluginSetup`, plugin `config.env`, 15 min). State lives in memory in `deploy-status.ts` (`deploying`/`deployed`/`failed`, MCP keys), is returned as `deployStatus` by `GET /api/plugins/installed`, and makes `listMcpTools` (`tools-manager.ts`) report `deploying` (not an error, `summary.deploying`) or `unavailable` with "Plugin deploy failed"; CLI results from checks started before the deploy finished are ignored and `refreshMcpStatusAfterDeploy` re-checks. Config save, Update and Enable retry a failed deploy (`retryFailedDeploy`); uninstall clears it. Extra instances: `installPlugin(…, { instanceName })` in `manager.ts` (`POST /api/plugins/install` `{ instanceName? }`) installs the same catalog plugin under another name (`InstalledPlugin.baseName`, `isPluginInstance` in `store.ts`): own dir, config and MCP keys `plugin-<instanceName>-<server>`, MCP servers only (`deployPluginToTarget` skips skills/commands/agents), `updatePlugin` resolves the catalog entry by `baseName`, uninstall does not add it to `cliSyncBlocked`. A duplicate install without `instanceName` answers `409 { code: "already_installed", instances, suggestedName }` (`ApiError.extra` is merged into the error body); `name_taken` for used names/MCP keys. Owned apps: a plugin may list the bridge user apps it deploys in `plugin.json` `apps` (`["name", { "name": "x" }]`, `ownedApps` in `manifest.ts`); `uninstallPlugin` reads them from the install dir and calls `deleteApp` (`dynamic-apps.ts`) for each after the registry update, best-effort (failures are logged, never fail the uninstall); extra instances never delete apps. Config dialog settings: a plugin declares its env vars in `plugin.json` `userConfig` (`{ "NAME": { title?, description?, required?, sensitive?, default? } }`, Claude-compatible shape; parsed by `parseUserConfig` in `manifest.ts`); `getPluginDetail` returns them as `fields` (plus undeclared `${env:X}` references, `listConfigFields` in `deploy.ts`) and `openConfig`/`fieldRow` in `public/plugins-app.js` render them as inputs (required ones block Save, sensitive ones are password inputs, empty ones are not stored). Values are saved in `config.env` and injected into every stdio server's env. UI: install dialog in `public/plugins-app.js` (`addInstance`), `#instance-dialog` in `plugins.html`. Marketplace `url` is a network git URL or an absolute local directory (`validateMarketplaceUrl`, `isLocalMarketplaceUrl` in `marketplace.ts`): local ones are read in place (no clone, no sparse checkout; `file://` and relative paths still rejected). OAuth login runs through `mcp-login.ts` (`runMcpLogin`); `mcp-login-claude.ts` swaps in `claude mcp login` when the request's `account` is a Claude account. A stdio server whose plugin root has `login.sh` logs in through that script (`pluginLoginScript`/`runPluginScriptLogin` in `mcp-login.ts`, `--no-browser`, needs `.venv` or a `run.sh` that builds the environment on demand) instead of `agent mcp login`, for Cursor and Claude accounts alike. This repo ships one local plugin: **slack-readonly** (`plugins/slack-readonly/`, listed by the repo-root `.cursor-plugin/marketplace.json`) — a read-only Slack stdio MCP with an `auth` block in `.cursor-mcp.json` (CLIENT_ID + read-only scopes); `setup.sh` builds the venv and `login.sh` runs the server's own PKCE OAuth (the CLI's `mcp login` cannot drive OAuth for stdio servers). See `plugins/slack-readonly/README.md` |
| Admin UI & web chat | `src/lib/admin-dashboard.ts`, `chat-api.ts`, `public/` | Mobile layout: `public/chat*.css/js`. Chat `⋯` menu (`setupChatMenu`, `public/chat-app.js`; markup in `chat.html`): Import from file, Import from clipboard (`importChatClipboard`, needs a secure context), Export (JSON default or Markdown; format code in `public/chat-transfer.js`, tested by `chat-transfer.test.ts`), Copy to…, Move to…, Archive (Copy/Move/Archive are disabled for empty chats). Copy: `POST /api/chat/copy` → `copyChatToWorkspace` (`chat-move.ts`, target may be the source workspace, new thread id, files copied not moved). Copy also works on read-only API/CLI sessions: `copyReadOnlySession` (`public/chat-app.js`) loads the messages and saves them as a new editable web chat through `PUT /api/chat/threads` (no `/api/chat/copy`; Move/Archive stay disabled for them). Review and Regenerate are also offered on read-only sessions (API/CLI/internal jobs): `runOnReadOnlyCopy` (`public/chat-app.js`) first copies the session into the current workspace with `copyReadOnlySession`, opens the copy, then runs `reviewReply`/`regenerateReply` on it with the current account (default model/mode); the original stays untouched. Import saves via `PUT /api/chat/threads` into the picked workspace (the save merges by thread id, so other chats are untouched). Archive moves to the built-in `ARCHIVE_WORKSPACE_ID` (`ws_a4c41e0000000000`, `ensureArchiveWorkspace` in `workspaces.ts`, `POST /api/workspaces/archive-target`; created with `archived: true`, never re-hidden, undeletable, not selectable as API workspace; it keeps the `ws_<hex>` shape because `workspace-file.ts` and `isWorkspaceId` match on it). `pickMoveTarget` takes `{ title, allowCurrent, note }`. Regenerate: the Regenerate button (`regenerateReply`, `public/chat-app.js`; shown on the last assistant reply, including failed ones) re-asks with the full history minus the unpicked options of this prompt and keeps the previous reply as an option (a plain failed reply is dropped instead; the wire/storage fields keep the `compare`/`candidate`/`picked` names); `/api/agent/chat` takes `compare: true` and/or `storeMessages` (full history with `candidate`/`picked` flags) so `chat-store.ts` keeps every option; ✓ (`pickCandidate`) marks one `picked` and the others stay, dimmed, out of the model history until deleted with the 🗑 button (`deleteCandidate`) or picked instead; sending is blocked only while a group has no picked option |
| Dynamic user apps | `src/lib/dynamic-apps.ts`, `src/lib/app-catalog.ts`, `src/lib/dynamic-app-supervisor.ts`, `src/lib/app-bundle.ts` | Standard package is the zip bundle below. Served at `/apps/{name}/` and `/{name}/`. One route set for static and dynamic apps under `/api/apps`; `POST /api/apps/deploy` is the only deployment API. Managed in the dashboard Deployed apps card (`public/app.js`) and the chat panel Apps tab (`public/chat-terminal.js`); `/apps` redirects to the dashboard. Storage `<sessions-log-dir>/apps/` |
| Internal API for launched apps | `src/lib/internal-api.ts` (`startInternalApi`, `internalAppToken`, `internalApiEnvFor`), `dynamic-app-supervisor.ts` (`spawnLaunch` env), `server.ts` (start after listen, stop on shutdown) | Separate `127.0.0.1` listener (never behind `/apps/{name}/`); token `HMAC-SHA256(secret, "bridge-app:"+name)`, secret and port persisted in `<sessions-log-dir>/internal-api.json` (mode 600). Supervisor injects `BRIDGE_INTERNAL_URL`, `BRIDGE_INTERNAL_TOKEN`, `BRIDGE_APP_NAME`, `BRIDGE_URL` into launched apps. Requires `Authorization: Bearer` + `X-Bridge-App`, a catalog-registered app and no `Origin` header. `/internal/agent/jobs` runs `runAgentSync` with per-account slots (`429 account_busy`); jobs are private per app, in memory, 30 min. Workspaces are read-only here: `GET /internal/workspaces` (id, name, path, isDefault, archived, isApiWorkspace, createdAt, hasAgentsMd, reviewer) and `GET /internal/workspaces/:id` (adds `agentsMd`), via `describeWorkspace`; create/rename/AGENTS.md/delete stay in the web UI (only `POST …/ensure` creates). Direct MCP calls without a model: `src/lib/mcp-direct.ts` (`listDirectCallableServers` is the single gate: enabled in Tools, stdio or http/sse with static headers, CLI status not `auth_required`/`unavailable`/`disabled`; everything else is `404 server_not_found`; cached SDK `Client` per server, 5 min idle, closed in `stopInternalApi`), routes `GET /internal/mcp/servers`, `GET …/servers/:name/tools`, `POST …/servers/:name/tools/:tool`; no chat session, log has no arguments/results. Not covered by the unauthenticated-route note: this surface is intentionally token-gated |
| CLI entry | `src/cli.ts`, `src/cli/*`, `src/lib/adopt-host-login.ts` | Published bin: `cursor-api-proxy`. Startup adopts an existing host CLI login into the account pool. |
| SDK consumer | `src/client.ts` | npm export `"."` |
| CAI deploy | `app.py`, `app.sh`, `scripts/bootstrap-cai-application.sh`, `docs/CAI-DEPLOYMENT.md` | Not required for generic Node deploy |
| ACP → Web Chat import | `scripts/restore-acp-to-web.mjs` | `npm run restore-acp-to-web -- <acp-session-dir>`; Node 22+ (`node:sqlite`) |
| Tests | `src/**/*.test.ts` | Vitest; colocated with modules |

---

## User app bundle

The standard package for a static or dynamic user app is a `cursor-bridge-app` version `1` zip (`src/lib/app-bundle.ts`). A static app has no launch command. A dynamic app has one.

```text
manifest.json
payload/<files>
```

| Field | Static | Dynamic |
|-------|--------|---------|
| `format` | `"cursor-bridge-app"` | same |
| `version` | `1` | same |
| `name` | app name | same |
| `title`, `description` | optional | optional |
| `launch` | omit | required |
| `port` | omit | required, 1–65535 |
| `ttlMs` | omit | optional milliseconds (default 45000) |
| `kind` | optional `"static"` | optional `"dynamic"` |

`kind` may be omitted. Deploy classifies the bundle by `launch`: no `launch` is static, `launch` present is dynamic. When `kind` is set it must match. A static payload must include `payload/index.html`. An app with no launch command is static and can be exported from its files.

| Method | Path | Static | Dynamic |
|--------|------|--------|---------|
| `GET` | `/api/apps` | `kind: "static"` | `kind: "dynamic"` with `online`, `desired`, `managed` |
| `POST` | `/api/apps/deploy` | zip, or JSON `{ "name", "sourceDir" }` (workspace folder copy) | zip, or JSON `{ "name", "port", "title?", "description?", "ttlSec?", "pid?", "launch?" }` for a process already listening on loopback |
| `GET` | `/api/apps/{name}/export` | `{name}.zip` of its files | `{name}.zip` with `launch` |
| `POST` | `/api/apps/{name}/restart` | 400 | start or restart |
| `POST` | `/api/apps/{name}/stop` | 400 | stop; stays down until Restart, across bridge restarts |
| `DELETE` | `/api/apps/{name}` | remove the copied directory | stop, remove the registration and `.bundles/{name}` |

There is no separate catalog API. All routes are unauthenticated, same as the dashboard. Zip limit is 128MB. Deploy replaces an app of the same name. A static zip copies `payload/` into the apps directory. A dynamic zip extracts to `.bundles/{name}/` and is registered; the supervisor starts it. `launch` in a zip is `{ "runtime": "node", "args", "cwd" }`, or `{ "command", "args", "cwd" }` with `command` an executable name or a relative path inside `payload/`. `runtime: "node"` becomes this process’s Node. Relative paths are rewritten into the install directory. A dynamic app is packed from its launch working directory, or from the nearest package directory when that directory is a home directory or a git checkout.

JSON dynamic deploy requires the listener to answer `GET /__bridge/catalog-prove`, and `launch` there is accepted only from loopback. Liveness comes from the supervisor probing `GET /__bridge/catalog-health`; a dynamic process does not heartbeat. Registrations are stored in `.catalog/{name}.json`, and `.catalog/bridge.json` publishes `deployPath` for local processes.

---

## Bridge-only vs upstream (merge contract)

**Merged from upstream (1.7.0+ modules)** — safe to refresh from upstream with review:

- `src/lib/acp-model.ts`, `acp-spawn.ts`, `acp-text-trailer.ts`
- `src/lib/media-input.ts`, `plan-limit.ts`, `prompt-delivery.ts`, `run-config-dir.ts`
- `.env.example`, `.dockerignore`
- Upstream-only dashboard bits (review diffs; **do not** replace bridge UI wholesale)

**Bridge-only — do not delete or overwrite when syncing upstream:**

| Category | Paths |
|----------|--------|
| CDSW / startup auth logging | `src/lib/env.ts` (CDSW sections), `bridge-api-auth.ts` |
| Server overlays | `src/lib/server.ts` (keepalive, plugins, merged shutdown) |
| Dashboard login & nav | `src/lib/agent-login.ts`, `public/index.html`, `public/app.js`, `public/wiki.html` (Chat/Plugins links, Sign in, Cursor account) |
| Web chat | `src/lib/chat-api.ts`, `chat-store.ts`, `public/chat*` |
| Plugins UI/API extensions | `src/lib/plugins/*` (bridge marketplace behavior) |
| CAI | `.project-metadata.yaml`, `app.py`, `app.sh`, `scripts/bootstrap-cai-application.sh`, `scripts/bootstrap-cai-application.py`, `scripts/create-cai-application.sh`, `docs/CAI-DEPLOYMENT.md` |
| Agent docs | **`AGENTS.md`** |

**Not fully merged yet** — upstream expects newer ACP + `handlers/agent-turn.ts` / `agent-failure.ts`. Wire those only after upgrading `acp-connection.ts` and request logging to upstream 1.7.0 shapes; do not enable half-merged handlers.

### Syncing from upstream (maintainers)

The sync is done by the built-in **`upstream-sync`** skill (`skills/upstream-sync/SKILL.md`) — never by the bridge itself. `CURSOR_BRIDGE_UPSTREAM_SYNC=true` only makes the bridge periodically check the upstream tag and, when one is newer, prompt the dashboard/chat banner to use the skill. Do not run the old `rsync --delete` procedure: it deleted bridge-only files.

1. Let the banner prompt (or check `/api/upstream-sync` for `upstreamTag`/`needsSync`).
2. Follow the `upstream-sync` skill: clean tree → branch `chore/upstream-sync-<tag>` → clone upstream at the tag → `rsync -a` (no `--delete`) → derive bridge-only files from the clone → re-apply bridge hunks → `npm install && npm run typecheck && npm test && npm run build` → commit only sync files → open a PR titled `chore: sync cursor-api-proxy @ v1.x.x` (Summary + Test plan; call out bridge-only vs upstream-aligned changes).

---

## CAI runtime (production profile)

Optional deploy path; same codebase runs on any Node 22+ host.

| Piece | Path / command |
|-------|----------------|
| Application entry | `app.py` → `app.sh` |
| Project root | Directory containing this `AGENTS.md` |
| CLI `HOME` | Engine default `$HOME` (not overridden); agent in `~/.local`, state in `~/.cursor-api-proxy` |
| Node entry | `dist/cli.js` |
| Bootstrap | `scripts/bootstrap-cai-application.sh` |
| Register CAI app | `scripts/create-cai-application.sh` (also invoked from `bootstrap-cai-application.py`) |
| Back up / restore workspaces, MCP config, skills and apps | `scripts/backup-workspaces.sh [dir] [--no-apps] [--no-mcp] [--no-skills] [--accounts]` → `~/.cursor-api-proxy-backups/workspaces-<ts>.tar.gz` (mode 600; includes MCP credentials; `--accounts` also adds Cursor login tokens from `<state>/accounts` and `~/.config/cursor`, minus acp-sessions/chats/caches); `scripts/restore-workspaces.sh <archive\|latest> [--yes] [--no-apps] [--no-mcp] [--no-skills] [--accounts]` (stop the bridge first; rewrites old HOME paths) |

**`app.sh` defaults (override with env):**

- `CURSOR_BRIDGE_HOST=127.0.0.1`; `CURSOR_BRIDGE_PORT` = first bindable among `CDSW_APP_PORT`, `CDSW_PUBLIC_PORT`, `CDSW_READONLY_PORT`, explicit `CURSOR_BRIDGE_PORT` (startup fails if none bind)
- `CURSOR_BRIDGE_MODE=agent`, `CURSOR_BRIDGE_FORCE=true`, `CURSOR_BRIDGE_APPROVE_MCPS=true`
- `CURSOR_BRIDGE_USE_ACP=true` (legacy: `CURSOR_BRIDGE_USE_ACP=false`)
- `CURSOR_BRIDGE_CHAT_ONLY_WORKSPACE=false` on CAI engine
- `CURSOR_BRIDGE_TIMEOUT_MS=900000`
- `CURSOR_BRIDGE_TERMINAL_SSH_PORT=2222` (engine sshd; process default is 22)
- `/v1` auth: **`CDSW_API_KEY`** unless `CURSOR_BRIDGE_DISABLE_CDSW_INBOUND_KEY=1`
- Startup stdout logs: `LLM /v1 auth: CDSW_API_KEY=…`

**Cursor CLI auth:** `CURSOR_API_KEY`, `auth.json` under `~/.config/cursor/`, or dashboard **Sign in with Cursor**. **`app.sh` starts without CLI auth** so first-time dashboard login works.

Bootstrap installs **npm** via bundled Cursor agent **node** when system npm is missing; symlinks `node` into `~/.local/bin`. See [docs/CAI-DEPLOYMENT.md](./docs/CAI-DEPLOYMENT.md).

---

## Testing notes

- Runner: **Vitest** (`npm test`, `npm run test:watch`).
- Prefer unit tests colocated with changed modules; use existing mocks in sibling `*.test.ts` files.
- **Known flaky / timing tests** (as of 1.7.0 baseline): `acp-tool-session.test.ts` (TTL), parts of `client-tool-bridge.test.ts` — note in PR if still failing; do not silence tests without fixing root cause or documenting upstream parity.
- **`acp-model-api.test.ts`** is `describe.skip` here: upstream expects catalog model ids in HTTP bodies; bridge handlers return normal assistant text. **`acp-model.test.ts`** includes bridge-specific expectations for context-size labels (`1M` → `context=1m`).

E2E: `sse-keepalive.e2e.test.ts` — run only when touching SSE/stream lifecycle.

---

## Releases and npm (maintainers)

- `prepublishOnly`: build + test — do not bypass for npm publish.
- Published **`files`**: `dist/`, `public/`, `docs/`, `scripts/cursor-api-proxy`, `package.json` (not CAI-only scripts unless added intentionally).
- Version bump PRs should include changelog notes in the PR body (CHANGELOG optional until the repo adds one).
- GitHub **Releases** should tag `vX.Y.Z` matching `package.json` when cutting releases.

---

## Related docs

| Doc | Audience |
|-----|----------|
| [README.md](./README.md) | End users, API, env table |
| [docs/CAI-DEPLOYMENT.md](./docs/CAI-DEPLOYMENT.md) | CAI Application deploy |
| [docs/WIKI.md](./docs/WIKI.md) | Dashboard, troubleshooting |
| [Upstream README](https://github.com/anyrobert/cursor-api-proxy) | SDK-only / generic proxy behavior |

When in doubt: **preserve CAI and CDSW behavior**, **stay compatible with upstream CLI name and `/v1` shapes**, and **keep dashboard/chat/plugins open on the same port** unless the task explicitly changes the threat model.
