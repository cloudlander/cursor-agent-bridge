# Cursor Agent Bridge (`cursor-agent-bridge`)

> **Inspired by** [cursor-api-proxy](https://github.com/anyrobert/cursor-api-proxy) (npm `cursor-api-proxy`). This repo adds a hosted agent surface—dashboard, web chat, plugins, CDSW inbound auth, and a **CAI Application** profile (`app.sh`, bootstrap scripts).
>
> **Coding agents:** start with [AGENTS.md](./AGENTS.md). For Cloudera AI deploys, see [docs/CAI-DEPLOYMENT.md](./docs/CAI-DEPLOYMENT.md).

OpenAI-compatible bridge for Cursor CLI agent mode. Run it on localhost or as a CAI Application and point any LLM client (OpenAI SDK, LiteLLM, LangChain, etc.) at it like a normal chat API.

One npm package, two uses: import it as an SDK, or run the CLI to start the server (`cursor-api-proxy` bin). Same behavior either way.

This is not the Cursor IDE. The HTTP API will not attach your repo, `@codebase`, or host shell the way the desktop app does. See [Local workspace and agent frameworks](#local-workspace-and-agent-frameworks).

## Prerequisites

- Node.js 22+ (CI runs on Node 22; Node 24+ also supported)
- Cursor agent CLI (`cursor-agent` or `agent`). This package does not install or bundle the CLI. Install and set it up separately. The proxy prefers `cursor-agent` on `PATH`, then falls back to `agent`. Set `CURSOR_AGENT_BIN` when another vendor also installs an `agent` command.

  ```bash
  curl https://cursor.com/install -fsS | bash
  agent login
  agent --list-models
  ```

  For automation, set `CURSOR_API_KEY` instead of using `agent login`.

## Install

From npm (SDK in another project):

```bash
npm install cursor-api-proxy
```

From source:

```bash
git clone https://github.com/cloudlander/cursor-agent-bridge.git
cd cursor-agent-bridge
npm install
npm run build
```

## Run the proxy (CLI)

Start the server so the API is available for the SDK or any HTTP client:

```bash
npx cursor-api-proxy
# or from repo: npm start / node dist/cli.js
```

### Local machine (macOS, Linux, Windows)

A Cloudera AI deploy uses `scripts/bootstrap-cai-application.sh` and `app.sh`. A normal development machine does not. From a clone of this repo, with Node.js 22+ and the Cursor CLI already installed:

```bash
curl https://cursor.com/install -fsS | bash
agent login
agent --list-models

npm install
npm run build
npm start
```

`npm start` listens on http://127.0.0.1:8765. `npm install` already runs the TypeScript build; `npm run build` refreshes `dist/` after later edits.

If `cursor-agent` or `agent` is on `PATH` and this machine already has a valid Cursor token — macOS Keychain (`cursor-access-token`), `~/.config/cursor/auth.json` (or `~/.cursor/auth.json`), or `CURSOR_API_KEY` / `CURSOR_AUTH_TOKEN` — startup copies that login into `~/.cursor-api-proxy/accounts/<name>` and puts it in the account pool. You do not need `cursor-api-proxy login` or a dashboard add for that account. A second start reuses the same folder. Set `CURSOR_BRIDGE_ADOPT_HOST_LOGIN=0` to skip. `CURSOR_CONFIG_DIRS` still lists the pool explicitly and skips this copy.

Inspect completed requests without opening the dashboard:

```bash
cursor-api-proxy requests
cursor-api-proxy requests --limit 50
cursor-api-proxy requests --watch --interval 1
```

Export recent dashboard/API chat history plus Cursor CLI session artifacts
(agent transcripts and ACP session stores) for migration to another machine or
CAI home:

```bash
cursor-api-proxy sessions export --days 3 --out ./session-bundle
# on the new environment (same CURSOR_BRIDGE_SESSIONS_LOG / HOME layout):
cursor-api-proxy sessions import ./session-bundle
```

The bundle is a directory (`manifest.json`, `chat-store.partial.json`, and
`cursor/` files under your Cursor config dir). Web threads merge by id; use
`--no-merge` to overwrite newer on-disk Cursor files when importing.

**ACP sessions in Web Chat:** Cursor ACP sessions keep their transcript in
`store.db`. Web Chat does not read that file, so those sessions are left out
of the `/chat` sidebar (opening one would show no messages). To browse a
conversation in Web Chat, import it into `chat-store.json`:

```bash
# Path is the ACP session directory (contains store.db and meta.json), e.g.
# ~/.cursor-api-proxy/accounts/<account>/acp-sessions/<session-id>/
npm run restore-acp-to-web -- /path/to/acp-sessions/<session-id>

# Optional: explicit chat-store path and thread title
node scripts/restore-acp-to-web.mjs /path/to/acp-sessions/<id> ./chat-store.json "My thread title"
```

Uses the same `chat-store.json` location as the proxy (`dirname` of
`CURSOR_BRIDGE_SESSIONS_LOG`, default `~/.cursor-api-proxy/chat-store.json`).
Re-running with the same title replaces the previous imported thread with that
title. Set `RESTORE_MAX_MESSAGES` to raise the import cap (default `290`).

The command reads `CURSOR_BRIDGE_SESSIONS_LOG` (default
`~/.cursor-api-proxy/sessions.log`) directly, so the proxy does not need to be
running. It shows completion time, method, status, remote address, and path.
Set `NO_COLOR=1` for plain output.

To expose on your network (e.g. Tailscale):

```bash
npx cursor-api-proxy --tailscale
```

By default the server listens on http://127.0.0.1:8765. Set `CURSOR_BRIDGE_API_KEY` to require `Authorization: Bearer <key>` on **`/v1/*`** and **`/health`** (dashboard, chat, and plugins stay open on the same listener).

### Admin dashboard and plugin marketplace

While the proxy is running, open:

- **Dashboard:** http://127.0.0.1:8765/
- **Plugins (marketplace):** http://127.0.0.1:8765/plugins

The **Plugins** page lets you browse and search the official Cursor marketplace ([cursor/plugins](https://github.com/cursor/plugins) **plus** the [cursor.com marketplace](https://cursor.com/marketplace) catalog shown in IDE Customize — e.g. **Browserbase**), add custom marketplaces (Git repos, or an absolute local directory such as `/home/me/my-plugins` / `~/my-plugins` that contains `.cursor-plugin/marketplace.json` — read in place, edits show up on Refresh and reinstall), install plugins, and configure credentials (env vars, HTTP headers, per-MCP-server overrides, OAuth login helper). Installed plugins are materialized into Cursor config directories so the spawned `agent` CLI can load **skills** and **MCP servers** (same layout as IDE plugins, without relying on `--plugin-dir`).

**This repo ships one local plugin** (`.cursor-plugin/marketplace.json` at the repo root): **slack-readonly** — a read-only Slack MCP (threads, channels, DMs, digests, search; read-only scopes only). Add this repository (Git URL, or its local checkout directory) as a marketplace in Plugins → Marketplaces, install it, then run `<plugin-root>/setup.sh` to create its venv and run its tests, then use the plugin's **Login** button (or `<plugin-root>/login.sh`) for the Slack OAuth (PKCE) login. Its `.cursor-mcp.json` declares the stdio server with an **`auth` block** (CLIENT_ID + read-only scopes) — the same declarative OAuth configuration mechanism as every other plugin. Note the bridge's `mcp login` helper cannot drive OAuth for stdio servers (verified: the CLI reports the server "ready" without an OAuth flow), so for a stdio server that ships a `login.sh`, the bridge runs `login.sh --no-browser` instead of `agent mcp login` and shows its authorize URL in the same login window (redirect `http://localhost:8765/callback`, relayed by **Complete callback**; needs the plugin's `.venv`, or a `run.sh` that builds its environment on demand) — see [plugins/slack-readonly/README.md](plugins/slack-readonly/README.md).

**Required settings in the Configure dialog:** a plugin lists the env vars it needs in `.cursor-plugin/plugin.json` under `userConfig` (`{ "NAME": { "title", "description", "required", "sensitive", "default" } }`). The dialog then shows one input per variable (required ones marked `*` and enforced on Save, secret ones masked); values are injected into the plugin's stdio MCP servers as env. `${env:NAME}` references in the MCP config are listed too, without metadata.

**Deploy targets:** `~/.cursor`, each entry in `CURSOR_CONFIG_DIRS`, and an internal runtime directory under the plugin store. On **chat-only** sandboxes (default), that runtime tree is copied into each request’s temporary `.cursor` so skills/MCP from installed plugins still load.

**Storage (default):** `<dirname(CURSOR_BRIDGE_SESSIONS_LOG)>/plugins/` (`registry.json`, cloned marketplaces, installed plugin trees). Override with `CURSOR_BRIDGE_PLUGINS_DIR`.

### User apps (static sites and dynamic apps)

User apps are served at **`/apps/{name}/`** and the short alias **`/{name}/`** without restarting the bridge. Manage them in the dashboard **Deployed apps** card (search by name, 5 per page) or with `GET /api/apps`. `/apps` redirects to that card. Files live under `<sessions-log-dir>/apps/` (override with `CURSOR_BRIDGE_APPS_DIR`). Legacy **`/static/{name}/…`** URLs also resolve when that app exists.

**The zip bundle is the standard deploy package** for both static and dynamic apps. An app with no launch command is static. An app with a launch command is dynamic. Both kinds use the same routes. **`POST /api/apps/deploy` is the only deployment API.**

| Method | Path | Static | Dynamic |
|--------|------|--------|---------|
| `GET` | `/api/apps` | listed with `kind: "static"` | listed with `kind: "dynamic"`, `online`, `desired`, `managed` |
| `POST` | `/api/apps/deploy` | zip, or JSON `{ "name", "sourceDir" }` | zip, or JSON for a running process (below) |
| `GET` | `/api/apps/{name}/export` | `{name}.zip` of its files | `{name}.zip` with `launch` |
| `POST` | `/api/apps/{name}/restart` | 400, no process | start or restart it |
| `POST` | `/api/apps/{name}/stop` | 400, no process | stop it; stays down until Restart |
| `DELETE` | `/api/apps/{name}` | remove the copied directory | stop it and remove its registration and installed files |

Deploy replaces an app of the same name. A static app (no `launch`) is copied into the apps directory and served immediately. A dynamic app (`launch` and `port`) is registered; the supervisor starts it and keeps it running. These routes are unauthenticated, same as the dashboard. The zip must be at most 128MB.

JSON `{ "name", "sourceDir" }` is the static folder form of the same API (`sourceDir` must stay under `CURSOR_BRIDGE_WORKSPACE`). It uses that same copy and does not start a process.

The archive is format `cursor-bridge-app`, version `1`:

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

`kind` may be omitted. Deploy treats a manifest with no `launch` as static and a manifest with `launch` as dynamic. When `kind` is set, it must match that rule. A static payload must include `payload/index.html`. An app with no launch command is exported as a static bundle from its files.

A dynamic payload is the launch working directory, or the nearest package directory when that working directory is a home directory or a git checkout. `launch` inside the zip is portable:

```json
{ "runtime": "node", "args": ["server.js"], "cwd": "." }
```

`command` may be an executable name on `PATH` (`"python3"`) or a relative path inside `payload/`. On deploy, `runtime: "node"` becomes this process’s Node, and relative paths are rewritten into the installed directory.

```bash
curl -s -o my-app.zip http://127.0.0.1:8765/api/apps/my-app/export
curl -s -X POST http://127.0.0.1:8765/api/apps/deploy \
  -H "content-type: application/zip" \
  --data-binary @my-app.zip
curl -s -X POST http://127.0.0.1:8765/api/apps/deploy \
  -H "content-type: application/json" \
  -d '{"name":"my-app","sourceDir":"public/my-app"}'
curl -s -X POST http://127.0.0.1:8765/api/apps/my-app/restart   # dynamic only
curl -s -X DELETE http://127.0.0.1:8765/api/apps/my-app
```

**Deploying a running process.** A process already listening on `127.0.0.1` deploys itself with JSON `POST /api/apps/deploy` `{ "name", "port", "title?", "description?", "ttlSec?", "pid?", "launch?" }`. The bridge first checks ownership with `GET /__bridge/catalog-prove` on that port. `launch` is `{ "command", "args"?, "cwd"? }` with `command` an executable name or an absolute path, and is accepted only from a loopback caller. Deploying again refreshes the registration.

On startup the bridge starts every dynamic app that has a launch command and is not stopped. It probes `GET /__bridge/catalog-health` on each dynamic app's port and restarts launch-backed apps whose probe fails. Stop survives a bridge restart and a later deploy of the same running process. The bridge cannot start a dynamic app that has no launch command: Stop returns 400 for it, and Restart only clears an earlier Stop.

Registrations are stored under `<apps-dir>/.catalog/{name}.json`. The bridge reverse-proxies `/apps/{name}/…` and `/{name}/…` to `http://127.0.0.1:{port}/…`. On listen it writes `<apps-dir>/.catalog/bridge.json` (`deployPath`) so a local process can find the deploy URL. An app whose last successful probe is older than `ttlSec` (default 45) is shown offline. Entries with no successful probe for an hour are dropped, except launch-backed apps and stopped apps, which stay until Delete.

**Internal API for launched apps.** The bridge also listens on a **separate `127.0.0.1` port that is never proxied** (so it is not reachable through `/apps/{name}/`, the gateway or the browser). A dynamic app started by the bridge gets `BRIDGE_INTERNAL_URL`, `BRIDGE_INTERNAL_TOKEN`, `BRIDGE_APP_NAME` and `BRIDGE_URL` in its environment, and calls it with `Authorization: Bearer $BRIDGE_INTERNAL_TOKEN` and `X-Bridge-App: $BRIDGE_APP_NAME`. The token is `HMAC-SHA256(secret, "bridge-app:" + name)`; the secret and the port persist in `<sessions-log-dir>/internal-api.json` (mode 600) so a running app keeps working across a bridge restart. The app must be registered in the catalog (deleting it revokes access), and requests that carry an `Origin` header are refused. An app started before the bridge was upgraded gets the variables only after Restart. Routes: `GET /internal/ping`, `GET /internal/agent/accounts`, `GET /internal/agent/tools[?account=]` (MCP servers with `status` and `enabled`, skills), `GET /internal/workspaces` (every workspace incl. Default: `id`, `name`, `path`, `isDefault`, `archived`, `isApiWorkspace`, `createdAt`, `hasAgentsMd`, `reviewer`), `GET /internal/workspaces/:id` (id or unique name; same fields plus `agentsMd: { exists, content }`; `404 workspace_not_found`; read-only — create/rename/AGENTS.md edits/delete stay in the web UI), `POST /internal/workspaces/ensure` `{ "name" }`, `POST /internal/agent/jobs` `{ "prompt", "mode"?: "agent"\|"ask"\|"plan", "model"?, "account"?, "workspace"?, "isolated"?, "timeoutMs"?, "title"? }` (answers `202 { jobId, job }`; each job also shows in the chat sidebar of its workspace as a read-only API session titled `<app>: <title>`; `isolated: true` runs chat-only in a temp dir; `429 account_busy` when every account is at its concurrency limit), `GET /internal/agent/jobs[/:id]`, `GET /internal/agent/jobs/:id/events` (SSE) and `DELETE /internal/agent/jobs/:id` (cancel). Jobs are private to the app that created them and are kept in memory for 30 minutes. **Direct MCP calls (no model):** `GET /internal/mcp/servers` (`{ servers: [{ name, transport, status }] }`), `GET /internal/mcp/servers/:name/tools` (`{ tools: [{ name, description?, inputSchema }] }`) and `POST /internal/mcp/servers/:name/tools/:tool` `{ "arguments"?: {…}, "timeoutMs"?: 1000–600000 }` (default 60 s) → `200 { content, structuredContent?, isError }`. Only servers the bridge can authenticate itself are offered: enabled in the Tools view, `stdio`, or `http`/`sse` with static `headers`, and not reported `auth_required`/`unavailable` by the CLI. OAuth, disabled and unknown servers all answer `404 server_not_found`. Other errors: `404 tool_not_found`, `502 mcp_unavailable`, `504 timeout`; a tool's own failure is `200` with `isError: true`. Connections are cached per server and closed after 5 idle minutes. **Any registered app can call every offered server, write tools included (GitHub, Atlassian, AWS, …) with the bridge's credentials**, so deploy only apps you trust. Calls are logged as `app=… mcp=server/tool result=… ms=…`, never with arguments or results, and do not create chat sessions.

**Chat panel.** The Apps tab in the chat right panel previews an app and has Reload, Export, Restart (dynamic only), Open, and Deploy.

**Security:** The Plugins page and `/api/plugins/*` work **without** any bridge API key (same as the dashboard and `/chat`). When `CURSOR_BRIDGE_API_KEY` is set, it applies only to **`/v1/*`** and **`/health`**. On Cloudera AI, `/v1` auth uses **`CDSW_API_KEY` automatically** — you do not need to set `CURSOR_BRIDGE_API_KEY` for plugins. Do not expose the service on untrusted networks without TLS and appropriate edge auth.

**Tips:**

- After listen, the proxy **immediately** builds a light catalog index (marketplace paths on disk + CLI cache plugin dirs), then runs **background** enrich (**one marketplace git fetch at a time**, **1–5s** between fetches, then CLI cache scan), CLI `plugins/cache/` import, and registry redeploy. Plugin **writes** wait for init and start it immediately if still pending. Disable auto-import with `CURSOR_BRIDGE_PLUGINS_AUTO_SYNC_CLI=0`. Set `CURSOR_BRIDGE_PLUGINS_ENRICH_STAGGER=0` to skip inter-fetch delays (tests/CI). Agent runs via `/v1` do not wait on this.
- For CLI-only MCP (e.g. Atlassian already in your local `mcp.json`), use **OAuth login** on the catalog row or `POST /api/plugins/mcp-login` — no Import and no bridge API key.
- When a Claude Code account exists, starting an OAuth login asks whether it is for Cursor or for a Claude Code account (`account` field of the two login endpoints: an account config dir; unset means Cursor). The Claude login runs `claude mcp login` in a pseudo-terminal (`script`, Linux or macOS) and reuses the same login window and callback relay; its tokens are saved in the account's `claude-home/.credentials.json` (file storage, Linux).
- Set `CURSOR_BRIDGE_CHAT_ONLY_WORKSPACE=false` and point `CURSOR_BRIDGE_WORKSPACE` at your vault/repo if you also want **project** `.cursor/skills` in addition to proxy-deployed plugins.
- Use **Redeploy all** after changing account pool dirs or moving the plugin store.
- **Multiple instances.** Installing a plugin that is already installed answers `409` with `{ code: "already_installed", instances: [{ id, name, mcpKeys }], suggestedName }`; the Plugins page then asks for a new instance name (default `<plugin>-2`). `POST /api/plugins/install` takes an optional `instanceName` (letters, digits, `._-`) to install an extra copy under that name, e.g. one Spark History Server MCP per server. An instance has its own configuration, install directory and MCP key (`plugin-<instanceName>-<server>`), deploys **MCP servers only** (skills, commands and agents stay with the primary install), is updated from the same catalog entry, and is removed on its own. A name already in use, or one whose MCP key is taken, answers `409 { code: "name_taken" }`; a plugin without MCP servers answers `400`. The catalog row lists its `instances`.
- MCP OAuth **Start login** runs `agent mcp enable` then `agent mcp login` (CLI requires approval before OAuth), waits for the authorize URL, and shows it in the Plugins UI (also logged as `[cursor-api-proxy] MCP OAuth URL`). The IdP redirects to `http://localhost:8787/callback` on the engine (that redirect stays as registered). If the browser cannot open localhost, paste that full address into **Complete callback** on the login dialog. The page opens the same `code` and `state` on this app’s `/callback`, and the bridge forwards them to the CLI listener. SSH `-L 8787:127.0.0.1:8787` still opens the localhost address directly. The login window closes when the CLI finishes authentication or after `CURSOR_BRIDGE_MCP_OAUTH_TIMEOUT_MS` (default 5 minutes). The plugin configuration window shows success or failure, and the configuration is saved only after success.

- **Background deploy.** `POST /api/plugins/install` answers `201` once the plugin is fetched and registered; writing the MCP/skills config and running the plugin's optional `setup.sh` (dependency prefetch, run with the plugin's configured env, 15 min limit) continue in the background. `GET /api/plugins/installed` returns `deployStatus` (`{ state: "deploying" | "deployed" | "failed", step?, mcpKeys, error? }`, in memory only). While a plugin deploys, its MCP servers show **Deploying** on the Tools page (`status: "deploying"`, listed in `summary.deploying`, not counted as unavailable); only a failed deploy marks them unavailable. Saving the configuration, Update or Enable retries a failed deploy.

REST API (same auth rules): `/api/plugins/marketplaces`, `/api/plugins/catalog?q=…`, `/api/plugins/install`, `/api/plugins/installed/:id`, etc.

**Tools view (Web Chat):** the **Tools** button at the bottom of the chat sidebar lists configured MCP servers and skills (click **Sessions** to go back). MCP rows show **OK** (green), **Authentication Required** (yellow) or **Unavailable** (red) from a background `agent mcp list` check every 5 minutes (`requires_authentication` maps to Authentication Required; a ready stdio server that exposes an `auth_status` / `*_auth_status` / `*_session_status` tool returning JSON `{ "authRequired": true, "authMessage": "…" }` is probed too, so an expired login is not shown as OK) (**Check now** runs it on demand); the **Tools** label turns red when any enabled server is unavailable or needs authentication. The checkbox on each MCP row is the approval: checking it runs `agent mcp enable` (the CLI's approved list) and removes the server from the CLI's per-workspace `mcp-disabled.json`; unchecking it skips the check and writes it to `mcp-disabled.json`, so the agent does not load it. A checked server the CLI still reports as `not loaded (needs approval)` is approved automatically on the next check, regardless of `CURSOR_BRIDGE_APPROVE_MCPS`. Skills can be uploaded as a file or pasted/edited in place (saved to `skills/<name>/SKILL.md` under the Cursor config dirs; plugin and Cursor skills are read-only). **Status is per account.** The page shows the account selected in the chat toolbar and switches when you switch account. A Cursor account is checked with `agent mcp list`; a Claude Code account with `claude mcp list` against that account's own MCP logins (checked when the page asks and the result is older than 5 minutes, or on **Check now**). Approval (the checkbox) is shared by both agents. API (unauthenticated, like `/api/plugins/*`; the optional `configDir` query/body field is an account config dir, default the Cursor CLI): `GET /api/tools[?configDir=…]`, `POST /api/tools/check`, `POST /api/tools/mcp/enabled`, `GET|PUT|DELETE /api/tools/skills/:name`. Unchecked (not approved) names persist in `tools-state.json` next to `sessions.log`.

### HTTPS with Tailscale (MagicDNS)

Serve over HTTPS so browsers and clients trust the connection (e.g. `https://macbook.tail4048eb.ts.net:8765`):

1. Generate Tailscale certificates on this machine (run from the project directory or where you want the cert files):

   ```bash
   sudo tailscale cert macbook.tail4048eb.ts.net
   ```

   This creates `macbook.tail4048eb.ts.net.crt` and `macbook.tail4048eb.ts.net.key` in the current directory.

2. Run the proxy with TLS and optional Tailscale bind:

   ```bash
   export CURSOR_BRIDGE_API_KEY=your-secret
   export CURSOR_BRIDGE_TLS_CERT=/path/to/macbook.tail4048eb.ts.net.crt
   export CURSOR_BRIDGE_TLS_KEY=/path/to/macbook.tail4048eb.ts.net.key
   # Bind to Tailscale IP so the service is only on the tailnet (optional):
   export CURSOR_BRIDGE_HOST=100.123.47.103
   npm start
   ```

   Or bind to all interfaces and use HTTPS:

   ```bash
   CURSOR_BRIDGE_TLS_CERT=./macbook.tail4048eb.ts.net.crt \
   CURSOR_BRIDGE_TLS_KEY=./macbook.tail4048eb.ts.net.key \
   CURSOR_BRIDGE_API_KEY=your-secret \
   npm start -- --tailscale
   ```

3. Access the API from any device on your tailnet:
   - Base URL: `https://macbook.tail4048eb.ts.net:8765/v1` (use your MagicDNS name and port)
   - Browsers show a padlock with no certificate warnings when using Tailscale-issued certs.

## Local workspace and agent frameworks

Point OpenClaw, LangChain, or your own agent runtime at this proxy with a normal `baseUrl` and `apiKey`, and you get a cloud model behind an OpenAI-shaped HTTP API. That is not the Cursor IDE, which indexes and acts on a local workspace.

The model only sees what you send: `messages`, optional tool schemas, and tool results your client executes and returns. No automatic filesystem, repo layout, or `@codebase` injection from the proxy alone. By default the proxy also prepends a short bridge context block (see `CURSOR_BRIDGE_CONTEXT_PREAMBLE`) so the model knows the request came through this HTTP bridge and which workspace paths apply.

File reads, shell commands, and directory listings only happen when your agent framework implements tools, runs them on the host, and sends outputs back in follow-up messages. The proxy does not do that for you.

Optional server-side workspace: the Cursor CLI may run with a workspace directory (`CURSOR_BRIDGE_WORKSPACE`, per-request `X-Cursor-Workspace`). By default, `CURSOR_BRIDGE_CHAT_ONLY_WORKSPACE=true` runs the CLI in an empty temp directory so it does not read or write your real project. The proxy also overrides `HOME`, `USERPROFILE`, and `CURSOR_CONFIG_DIR` so the agent does not load global or project rules from elsewhere. Set it to `false` if you want the CLI to see a path on the machine where the proxy runs. That is still not IDE indexing. See the env table below.

For agents that need local context: use client-side tools (`read_file`, `run_terminal_cmd`) and pass results as tool messages; add RAG or retrieval and inject snippets into `user` content; or paste relevant files into the prompt. There is no built-in way to sync an entire workspace through the proxy today.

### Client tool passthrough (ACP)

ACP is **on by default** (`CURSOR_BRIDGE_USE_ACP=true`; set `false` to use legacy argv/stdin delivery). Tool-bearing requests require a Cursor ACP build that advertises HTTP MCP support. The proxy supports:

- Chat Completions `tools` / legacy `functions` → `message.tool_calls`; resume with `role: "tool"` and `tool_call_id`.
- Responses flat function tools → `function_call` output items; resume with `previous_response_id` and `function_call_output`.
- Anthropic tools with `input_schema` → `tool_use`; resume with `tool_result`.
- Sync and streaming output, mixed text plus tools, parallel calls, multiple rounds, named/required/none choices.

The proxy exposes each request's schemas through a random, bearer-authenticated MCP URL bound only to `127.0.0.1`. It never executes caller tools. It parks Cursor's MCP call, returns the native API tool call to your framework, then delivers your framework's result back to the same live ACP turn. Proxy-owned MCP permission is allowed once; built-in and other tool permissions remain rejected.

Tool loops are stateful and in-process:

- Keep the same proxy process alive between the call and its result.
- Submit results before `CURSOR_BRIDGE_TIMEOUT_MS`. Expiration, restart, unknown IDs, or wrong API-key owner return HTTP `409`.
- Parallel results may arrive together or incrementally. The original account/profile and temporary workspace stay attached until the turn finishes.
- A client disconnect while a turn is active cancels the ACP child and removes temporary state.
- Responses API objects remain externally `completed` while an internal ACP turn waits for `function_call_output`.

Minimal Chat Completions loop:

```js
const messages = [{ role: "user", content: "Weather in Paris?" }];
const tools = [{
  type: "function",
  function: {
    name: "weather",
    parameters: {
      type: "object",
      properties: { city: { type: "string" } },
      required: ["city"],
    },
  },
}];

const first = await client.chat.completions.create({
  model: "auto",
  messages,
  tools,
});
const assistant = first.choices[0].message;
messages.push(assistant);
for (const call of assistant.tool_calls ?? []) {
  const args = JSON.parse(call.function.arguments);
  const output = await getWeather(args.city); // executed by your app
  messages.push({ role: "tool", tool_call_id: call.id, content: output });
}
const final = await client.chat.completions.create({ model: "auto", messages });
```

## Use as SDK in another project

Install the package and set up the Cursor agent CLI (see Prerequisites). With the default URL, the proxy starts in the background automatically if it is not already running. You can still start it yourself with `npx cursor-api-proxy` or set `CURSOR_PROXY_URL` to point at an existing proxy (then the SDK will not start another).

- Base URL: `http://127.0.0.1:8765/v1` (override with `CURSOR_PROXY_URL` or options).
- API key: use any value (e.g. `unused`), or set `CURSOR_BRIDGE_API_KEY` and pass it in options or env.
- Disable auto-start: pass `startProxy: false` (or use a custom `baseUrl`) if you run the proxy yourself and don't want the SDK to start it.
- Shutdown: when the SDK starts the proxy, it stops it on process exit or normal termination signals. `stopManagedProxy()` is still available for earlier shutdown. `SIGKILL` cannot be intercepted.

### OpenAI SDK + helper

Optional consumer-side example. `openai` is not a dependency of `cursor-api-proxy`; install it only in the app where you run this.

```js
import OpenAI from "openai";
import { getOpenAIOptionsAsync } from "cursor-api-proxy";

const opts = await getOpenAIOptionsAsync(); // starts proxy if needed
const client = new OpenAI(opts);

const completion = await client.chat.completions.create({
  model: "gpt-5.2",
  messages: [{ role: "user", content: "Hello" }],
});
console.log(completion.choices[0].message.content);

const response = await client.responses.create({
  model: "gpt-5.2",
  input: "Hello",
});
console.log(response.output_text);
```

For a sync config without auto-start, use `getOpenAIOptions()` and ensure the proxy is already running.

### Minimal client (no OpenAI SDK)

```js
import { createCursorProxyClient } from "cursor-api-proxy";

const proxy = createCursorProxyClient(); // proxy starts on first request if needed
const data = await proxy.chatCompletionsCreate({
  model: "auto",
  messages: [{ role: "user", content: "Hello" }],
});
console.log(data.choices?.[0]?.message?.content);
```

### Raw OpenAI client (no SDK import from this package)

```js
import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "http://127.0.0.1:8765/v1",
  apiKey: process.env.CURSOR_BRIDGE_API_KEY || "unused",
});
// Start the proxy yourself (npx cursor-api-proxy) or use the helpers above for auto-start.
```

### Endpoints

| Method | Path                   | Description                                                           |
| ------ | ---------------------- | --------------------------------------------------------------------- |
| GET    | `/health`              | Server and config info                                                |
| GET    | `/v1/models`           | List Cursor models (from `agent --list-models`)                       |
| POST   | `/v1/chat/completions` | Chat + native `tool_calls`; supports `stream: true`                    |
| POST   | `/v1/responses`        | Responses text + `function_call`; supports semantic SSE streaming     |
| POST   | `/v1/messages`         | Anthropic Messages + `tool_use`; supports `stream: true`              |
| POST   | `/v1/messages/count_tokens` | Anthropic-compatible input token estimate (heuristic)            |

### Claude Code

[Claude Code](https://docs.anthropic.com/en/docs/claude-code) uses the Anthropic Messages API. Point it at this proxy instead of `api.anthropic.com`:

```bash
export ANTHROPIC_BASE_URL="http://127.0.0.1:8765"   # no /v1 suffix
export ANTHROPIC_API_KEY="${CURSOR_BRIDGE_API_KEY:-unused}"
# Optional: pick a Cursor-backed alias from GET /v1/models
export ANTHROPIC_MODEL="claude-sonnet-4-5-20250929"
npx cursor-api-proxy   # in another terminal
claude
```

Auth accepts either `x-api-key` (Anthropic / Claude Code) or `Authorization: Bearer` (OpenAI-style clients). When `CURSOR_BRIDGE_API_KEY` is set, use the same value for `ANTHROPIC_API_KEY`. On Cloudera AI, when application `bypass_authentication` is false (`CURSOR_BRIDGE_CDSW_BYPASS_AUTHENTICATION=false`, set automatically by `app.sh`), inbound `/v1` and `/health` skip API-key checks (the CAI edge already authenticated the caller). If both `Remote-user` and `Remote-user-perm` are present and perm is `Unauthorized`, the request is rejected regardless of bypass mode. Failed auth on `/v1/messages` returns Anthropic-shaped `authentication_error` JSON.

Tool loops use the same ACP passthrough as Chat Completions (ACP is default). Set header `X-Cursor-Invoke-From: claude-cli` if you want the bridge preamble to label the client.

### Reasoning effort

OpenAI clients can select a Cursor reasoning variant without hard-coding its
full Cursor model ID:

- Chat Completions: `reasoning_effort`
- Responses: `reasoning.effort`

For example, model `gpt-5.6-sol` with effort `high` resolves to
`gpt-5.6-sol-high` when that ID is present in the live `agent --list-models`
catalog. Explicit variants can be retargeted, and `-fast` is preserved
(`gpt-5.6-sol-high-fast` plus `low` resolves to
`gpt-5.6-sol-low-fast`). Supported spellings are `none`/`off`, `minimal`,
`low`, `medium`, `high`, `xhigh`/`extra-high`, and `max`. The API returns
`400 unsupported_reasoning_effort` instead of silently choosing another model
when the requested family does not offer that level.

Usage and token fields: responses may include `usage` token fields (`prompt_tokens`/`completion_tokens` for Chat Completions, `input_tokens`/`output_tokens` for Responses). These are heuristic estimates (character count ÷ 4), not Cursor billing meters. Do not use them for invoicing.

## Environment variables

One module resolves aliases, defaults, path resolution, platform fallbacks, and `--tailscale` host behavior before the server starts.

| Variable | Default | Description |
|----------|---------|-------------|
| `CURSOR_BRIDGE_HOST` | `127.0.0.1` | Bind address |
| `CURSOR_BRIDGE_PORT` | `8765` | Port |
| `CURSOR_BRIDGE_APP_SEGMENT` | `cursor-agent` (CAI may persist `agent-*`) | Public URL segment: `{mount}/{segment}/chat`, `…/v1/…`. See [docs/PUBLIC-PATH.md](./docs/PUBLIC-PATH.md). |
| `CURSOR_BRIDGE_API_KEY` | — | If set, require `Authorization: Bearer <key>` (or `x-api-key`) on **`/v1/*`** and **`/health`** only |
| `CURSOR_BRIDGE_DISABLE_CDSW_INBOUND_KEY` | — | When `1`, do not auto-use `CDSW_API_KEY` for `/v1` auth in CAI applications |
| `CURSOR_BRIDGE_CDSW_BYPASS_AUTHENTICATION` | `true` | Mirrors CDSW `/application` `bypass_authentication`. `app.sh` sets this on CAI startup; when `false`, `/v1` skips API-key auth |
| `CURSOR_API_KEY` / `CURSOR_AUTH_TOKEN` | — | Cursor access token passed to spawned CLI/ACP children (automation, headless). Same value can be used for both names. On startup, a valid key is also copied into an account when no CLI `auth.json` login is present. |
| `CURSOR_BRIDGE_ADOPT_HOST_LOGIN` | `true` | When `cursor-agent` / `agent` is installed, copy an existing valid CLI token (macOS Keychain, `auth.json`, or `CURSOR_API_KEY`) into `~/.cursor-api-proxy/accounts/` so that login is in the pool without `cursor-api-proxy login`. Set `0` / `false` / `off` to skip. Skipped when `CURSOR_CONFIG_DIRS` is set. |
| `CURSOR_BRIDGE_WORKSPACE` | process cwd | Base workspace directory for Cursor CLI. With `CURSOR_BRIDGE_CHAT_ONLY_WORKSPACE=false`, header `X-Cursor-Workspace` must point to an existing directory under this path (after resolving real paths). |
| `CURSOR_BRIDGE_MODE` | — | Server default for Cursor CLI `--mode`: `agent`, `ask`, or `plan`. If unset, default is `ask`. Env wins over CLI `--mode` when both are set. Per request, JSON body `mode` or header `X-Cursor-Mode` overrides (precedence: body → header → DSH auto-mode → this env → `--mode` → `ask`). Invalid value → startup error. With `agent` (or `plan`) and real workspace, the CLI may read/write files under `CURSOR_BRIDGE_WORKSPACE` / cwd. See `CURSOR_BRIDGE_CHAT_ONLY_WORKSPACE`. |
| `CURSOR_BRIDGE_DSH_AUTO_MODE` | `false` | When enabled, requests whose system/developer content contains the DSH system marker use Cursor `plan` while the plan marker is present and `agent` otherwise. Ordinary user content is never inspected. Explicit body/header modes still win. |
| `CURSOR_BRIDGE_DSH_SYSTEM_MARKER` | `You are an AI agent powered by DeepSeek Harness.` | Exact substring identifying trusted DSH-owned system/developer content for auto-mode. |
| `CURSOR_BRIDGE_DSH_PLAN_MARKER` | `You are in plan mode.` | Exact substring emitted by DSH while `/plan` is active. |
| `CURSOR_BRIDGE_DEFAULT_MODEL` | `auto` | Default model when request omits one |
| `CURSOR_BRIDGE_STRICT_MODEL` | `true` | Reject a requested model when Cursor's CLI/ACP catalogs cannot match it instead of silently selecting the ACP session default. |
| `CURSOR_BRIDGE_FORCE` | `false` | Pass `--force` to Cursor CLI |
| `CURSOR_BRIDGE_APPROVE_MCPS` | `false` (CAI `app.sh` defaults to `true`) | Pass `--approve-mcps` on agent runs; also runs `agent mcp enable` for plugin MCP keys after deploy |
| `CURSOR_BRIDGE_TIMEOUT_MS` | `300000` | Timeout per completion and idle TTL for a parked client-tool turn (ms). Raise above wall-clock for long Codex/agent turns, otherwise `cursor-agent` is SIGKILLed mid-stream. |
| `CURSOR_BRIDGE_MCP_OAUTH_TIMEOUT_MS` | `300000` | How long an MCP OAuth login may wait after the authorize URL is shown. The Plugins login window closes on success, failure, or this timeout. Plugin configuration is saved only after success. |
| `CURSOR_BRIDGE_TLS_CERT` | — | Path to TLS certificate file (e.g. Tailscale cert). Use with `CURSOR_BRIDGE_TLS_KEY` for HTTPS. |
| `CURSOR_BRIDGE_TLS_KEY` | — | Path to TLS private key file. Use with `CURSOR_BRIDGE_TLS_CERT` for HTTPS. |
| `CURSOR_BRIDGE_SESSIONS_LOG` | `~/.cursor-api-proxy/sessions.log` | Path to log file; each request is appended as a line (timestamp, method, path, IP, status). |
| `CURSOR_BRIDGE_UPSTREAM_SYNC` | `false` | When `true`, periodically check [cursor-api-proxy](https://github.com/anyrobert/cursor-api-proxy) for a newer semver tag. The bridge **only checks** — it never syncs, commits or pushes by itself. When upstream is newer, the dashboard/chat banner prompts you to use the built-in **`upstream-sync`** skill (shipped in `skills/upstream-sync/`) to do the sync and merge. The banner also shows a **Run check** button (and the last-check status) whenever the feature is enabled, so you can trigger an immediate check without waiting for the scheduler. Status and banners: `GET /api/upstream-sync`. Requires `git` and a git checkout of this project. |
| `CURSOR_BRIDGE_UPSTREAM_SYNC_INTERVAL_MS` | `604800000` (7 days) | Milliseconds between scheduled sync checks (after the first run). |
| `CURSOR_BRIDGE_UPSTREAM_SYNC_FIRST_DELAY_MS` | `120000` | Delay before the first scheduled check after server start. |
| `CURSOR_BRIDGE_UPSTREAM_SYNC_REPO` | `https://github.com/anyrobert/cursor-api-proxy.git` | Upstream git URL for tag discovery. |
| `CURSOR_BRIDGE_PLUGINS_DIR` | `<sessions-log-dir>/plugins` | Root for plugin marketplace data (registry, marketplace clones, installed trees, runtime materialization). |
| `CURSOR_BRIDGE_APPS_DIR` | `<sessions-log-dir>/apps` | Root for user-deployed static apps, installed dynamic app bundles, and the `.catalog/` registry, served at `/apps/{name}/` (hot; no restart). |
| `CURSOR_BRIDGE_MAX_UPLOAD_BYTES` | `20971520` (20 MiB) | Max size for Web Chat file uploads (`POST /api/chat/upload`). JSON base64 uploads remain supported for older clients; the dashboard uses `multipart/form-data`. User files go to `{workspace}/.cursor-api-proxy/uploads/`; long-lived agent artifacts should use `{workspace}/.cursor-api-proxy/outputs/`. Both dirs are pruned on upload and thread save (7-day TTL, ~500MB combined quota); paths still referenced in saved chat threads are kept until unreferenced. |
| `CURSOR_BRIDGE_TERMINAL` | `true` (when SSH port &gt; 0) | Enable the Web Chat **Terminal** tab (`/chat`): browser WebSocket to `GET /api/terminal/ws` → SSH shell. Set `0` to disable. The same right-hand panel’s **Apps** tab embeds a deployed app in an iframe and does not depend on this setting. |
| `CURSOR_BRIDGE_TERMINAL_SSH_HOST` | `127.0.0.1` | SSH host for the terminal bridge. |
| `CURSOR_BRIDGE_TERMINAL_SSH_PORT` | `22` | SSH port for the terminal bridge. CAI `app.sh` sets `2222` (engine sshd) unless this is already set. |
| `CURSOR_BRIDGE_TERMINAL_SSH_USER` | `$USER` | SSH username. |
| `CURSOR_BRIDGE_TERMINAL_SSH_KEY` | `~/.ssh/id_ed25519` or `id_rsa` | Path to private key (first existing default). |
| `CURSOR_BRIDGE_TERMINAL_SSH_PASSWORD` | — | Optional SSH password (prefer keys). |
| `CURSOR_BRIDGE_TERMINAL_SSH_AGENT` | `$SSH_AUTH_SOCK` | OpenSSH agent socket for ssh2 (`agent`). On Cloudera AI engines, SSH on port **2222** is pubkey-only via `/tmp/sshd/authorized-keys`; the engine injects keys into **`SSH_AUTH_SOCK`** — no `~/.ssh` key file required. Set `0` to disable agent auth. |
| `CURSOR_BRIDGE_CHAT_ONLY_WORKSPACE` | `true` | When `true` (default), the CLI runs in an empty temp dir so it cannot read or write your project; pure chat only. The proxy also overrides `HOME`, `USERPROFILE`, and `CURSOR_CONFIG_DIR` so the agent cannot load rules from `~/.cursor` or project rules from elsewhere. Set to `false` to pass the real workspace (e.g. for `X-Cursor-Workspace`). Mode interaction: for a request whose effective mode is not `ask`, if this variable was not set in the environment (left at default), the proxy uses the real workspace for that request so `agent` / `plan` can touch files. If you did set this variable in the environment (to `true` or `false`), that choice is always honored for every request. |
| `CURSOR_BRIDGE_CONTEXT_PREAMBLE` | `true` | When `true` (default), prepends 1–3 short lines to the agent prompt: one line stating the request went through `cursor-api-proxy` → Cursor CLI, the effective `CURSOR_BRIDGE_WORKSPACE` / agent cwd (deduped when they match), CLI mode, and whether the agent cwd is a temp sandbox; optional `X-Cursor-Workspace=` from that header; optional `client=` from `X-Cursor-Invoke-From` or `X-Cursor-Proxy-Client` only (User-Agent is not echoed); optional `CURSOR_BRIDGE_CONTEXT_EXTRA`; and a last line asking the model to write local file paths as `<bridge-file>/absolute/path</bridge-file>` so the Chat page can turn them into download links (also prepended to internal app jobs). Set to `false` to disable (the tag instruction goes with it). |
| `CURSOR_BRIDGE_CONTEXT_EXTRA` | — | Optional free-text (max 400 characters, NUL stripped) on its own line after the above. Use for a single short fact if needed. Do not put secrets here (tokens, API keys). |
| `CURSOR_BRIDGE_VERBOSE` | `false` | When `true`, print request/response traffic to stdout for every completion (both stream and sync). Bodies are shortened previews unless `CURSOR_BRIDGE_VERBOSE_FULL` is also set. |
| `CURSOR_BRIDGE_VERBOSE_FULL` | `false` | When `true` (requires `CURSOR_BRIDGE_VERBOSE=true`), log entire request message bodies and assistant responses with no truncation. |
| `CURSOR_BRIDGE_MAX_MODE` | `false` | When `true`, enable Cursor Max Mode for all requests (larger context window, higher tool-call limits). The proxy writes `maxMode: true` to `cli-config.json` before each run. Works when using `CURSOR_AGENT_NODE`/`CURSOR_AGENT_SCRIPT`, the versioned layout (`versions/YYYY.MM.DD-commit/`), or node.exe + index.js next to agent.cmd. |
| `CURSOR_BRIDGE_WIN_CMDLINE_MAX` | `30000` | (Windows) Upper bound (UTF-16 units, pessimistic) for the full `CreateProcess` command line. If the prompt would exceed it, the proxy keeps the tail of the prompt and prepends a short omission notice, logs a warning, and sets `X-Cursor-Proxy-Prompt-Truncated: true` on the response. Clamped to `4096`–`32700`. |
| `CURSOR_CONFIG_DIRS` | — | Comma-separated configuration directories for round-robin account rotation (alias: `CURSOR_ACCOUNT_DIRS`). Auto-discovers authenticated accounts under `~/.cursor-api-proxy/accounts/` when unset. |
| `CURSOR_BRIDGE_MULTI_PORT` | `false` | When `true` and multiple config dirs are set, spawns a separate server per directory on incrementing ports starting from `CURSOR_BRIDGE_PORT`. |
| `CURSOR_BRIDGE_PROMPT_VIA_STDIN` | `false` | When `true`, sends the user prompt via stdin instead of argv (helps on Windows if argv is truncated). |
| `CURSOR_BRIDGE_USE_ACP` | `true` | When `true`, uses ACP (Agent Client Protocol) over stdio (`agent acp`). Required for structured client-tool passthrough and avoids Windows argv limits. Set `false` for legacy argv/stdin prompt delivery. The installed agent must advertise HTTP MCP support. See [Cursor ACP docs](https://cursor.com/docs/cli/acp). Set `NODE_DEBUG=cursor-api-proxy:acp` to debug. |
| `CURSOR_BRIDGE_ACP_SKIP_AUTHENTICATE` | auto | When `CURSOR_API_KEY` is set, skips the ACP authenticate step. Set to `true` to skip when using `agent login` instead. |
| `CURSOR_BRIDGE_ACP_RAW_DEBUG` | `false` | When `1` or `true`, log raw JSON-RPC from ACP stdout (requires `NODE_DEBUG=cursor-api-proxy:acp`). |
| `CURSOR_BRIDGE_CLAUDE_RUNTIME_DIR` | `~/.cursor-api-proxy/runtimes/claude` | Root of the Claude Code runtime (the pinned `@agentclientprotocol/claude-agent-acp` adapter, which bundles the `claude` CLI). Each version installs into `<dir>/<version>/`. See [docs/claude-provider.md](docs/claude-provider.md). |
| `CURSOR_BRIDGE_AUTH_KEEPALIVE` | `true` | When the proxy runs idle, Cursor access tokens are only refreshed when the CLI starts. Set to `false` to disable the background timer that runs `agent status` per account before tokens expire (same 5-minute skew as the CLI). |
| `CURSOR_BRIDGE_AUTH_KEEPALIVE_MS` | `240000` | Interval (ms) between auth keep-alive checks. |
| `CURSOR_BRIDGE_AUTH_KEEPALIVE_SKEW_SEC` | `300` | Refresh when the access JWT expires within this many seconds (matches cursor-agent). |
| `CURSOR_BRIDGE_AUTH_KEEPALIVE_MODE` | `refresh` | `refresh` — run `agent status` only when a token is near expiry (or an API key is configured and refresh may be needed). `always` — run every interval whenever credentials exist. |
| `CURSOR_AGENT_BIN` | auto | Path to Cursor CLI binary. Explicit alias precedence: `CURSOR_AGENT_BIN`, then `CURSOR_CLI_BIN`, then `CURSOR_CLI_PATH`; otherwise prefer executable `cursor-agent` on `PATH`, then executable `agent`. |
| `CURSOR_AGENT_NODE` | — | (Windows) Path to Node.js. With `CURSOR_AGENT_SCRIPT`, spawns Node directly and bypasses cmd.exe's ~8191 limit (CreateProcess ~32K still applies; see `CURSOR_BRIDGE_WIN_CMDLINE_MAX`). |
| `CURSOR_AGENT_SCRIPT` | — | (Windows) Path to the agent script (e.g. `agent.cmd` or `.js`). Use with `CURSOR_AGENT_NODE` for long prompts. |

Notes:

- The `login` subcommand depends on `chrome-launcher`; its dependency tree may pull typings into production installs. Run `npm audit` before release; upstream may move types to `devDependencies` over time.
- `--tailscale` changes the default host to `0.0.0.0` only when `CURSOR_BRIDGE_HOST` is not already set.
- ACP `session/request_permission` uses `allow-once` only for the per-turn proxy-owned client-tool MCP invocation. Built-in and other tools use `reject-once`.
- Relative paths such as `CURSOR_BRIDGE_WORKSPACE`, `CURSOR_BRIDGE_SESSIONS_LOG`, `CURSOR_BRIDGE_TLS_CERT`, and `CURSOR_BRIDGE_TLS_KEY` are resolved from the current working directory.

#### Windows command line limits

Two different limits matter:

1. cmd.exe, about 8191 characters. If the proxy invokes the agent through `cmd.exe`, long prompts can fail before the process starts.
2. CreateProcess, about 32,767 characters for the entire command line (executable path plus all arguments), even when spawning `node.exe` and the script directly.

When `agent.cmd` is used (e.g. under `%LOCALAPPDATA%\cursor-agent\`), the proxy auto-detects the versioned layout (`versions/YYYY.MM.DD-commit/`) and spawns `node.exe` + `index.js` from the latest version directly, bypassing cmd.exe. If that does not apply, set both `CURSOR_AGENT_NODE` and `CURSOR_AGENT_SCRIPT` so the proxy spawns Node with the script and args without cmd.exe.

Very large prompts can still hit the CreateProcess cap and produce `spawn ENAMETOOLONG`. The proxy mitigates that on Windows by truncating the start of the prompt while keeping the tail (recent context), prepending a short notice, logging a warning, and optionally exposing `X-Cursor-Proxy-Prompt-Truncated: true`. Tune the budget with `CURSOR_BRIDGE_WIN_CMDLINE_MAX` (default `30000`). ACP or stdin prompt avoids argv length limits for prompt delivery.

Example (adjust paths to your install):

```bash
set CURSOR_AGENT_NODE=C:\Program Files\nodejs\node.exe
set CURSOR_AGENT_SCRIPT=C:\path\to\Cursor\resources\agent\agent.cmd
# or for cursor-agent versioned layout:
# set CURSOR_AGENT_NODE=%LOCALAPPDATA%\cursor-agent\versions\2026.03.11-6dfa30c\node.exe
# set CURSOR_AGENT_SCRIPT=%LOCALAPPDATA%\cursor-agent\versions\2026.03.11-6dfa30c\index.js
```

CLI flags:

| Flag           | Description                                                                                |
| -------------- | ------------------------------------------------------------------------------------------ |
| `--tailscale`  | Bind to `0.0.0.0` for access from tailnet/LAN (unless `CURSOR_BRIDGE_HOST` is already set) |
| `--verbose`    | Enable verbose logs (request/response previews + model resolution chain)                    |
| `--mode`       | Default Cursor CLI mode: `agent`, `ask`, or `plan` (default `ask` if omitted). Overridden by `CURSOR_BRIDGE_MODE` when set. |
| `-h`, `--help` | Show CLI usage                                                                             |

Optional per-request overrides:

- Workspace templates: the 📋 button in the Web Chat sidebar manages named `AGENTS.md` templates (paste, or upload a local file; stored in `workspace-templates.json`, 1 MB each). "New workspace" offers a template drop-down and copies the chosen `AGENTS.md` into the new workspace. API (unauthenticated like the rest of `/api/workspaces`): `GET`/`POST /api/workspace-templates`, `GET`/`PUT`/`DELETE /api/workspace-templates/:id`, and `POST /api/workspaces` accepts an optional `templateId`.
- Chat menu: the `⋯` button at the top right of Web Chat offers Import from file, Import from clipboard (needs HTTPS/localhost and clipboard permission), Export, Copy to…, Move to… and Archive (Copy, Move and Archive are disabled for new or empty chats; Move and Archive are also disabled for read-only API/CLI sessions, while Copy to… works on them and saves an editable web chat in the chosen workspace, the session's own included). Export and Import use JSON (default, `cursor-bridge-chat` version 1: messages, candidates, reviews; attachments and generated files are not included) or Markdown. Import asks for the target workspace (the current one is preselected) and saves a new chat through `PUT /api/chat/threads`. `POST /api/chat/copy` `{ threadId, fromWorkspaceId, toWorkspaceId }` copies a chat and its uploads/outputs (same body as `POST /api/chat/move`, but the target may be the chat's own workspace; the copy gets a new id, `"<title> (copy)"` in the same workspace) and answers `{ workspaceId, threadId, copiedFiles }`. Archive moves the chat to the built-in "Archived Chats" workspace (fixed id `ws_a4c41e0000000000`, created hidden on first use by `POST /api/workspaces/archive-target`; it can be renamed or un-archived but not deleted or used as the API workspace).
- API workspace: `/v1/*` agent runs use the workspace chosen in Web Chat (📝 Edit → "Use this workspace for API requests"; default `Default`, stored in `workspaces.json`, `GET /api/workspaces` → `apiWorkspaceId`, `PUT /api/workspaces/api-workspace` `{ "id" }`). Has no effect in chat-only mode (temp dir). An `X-Cursor-Workspace` header overrides it.
- Header `X-Cursor-Workspace: <absolute path | workspace name | workspace id>`. An absolute path must be an existing directory under `CURSOR_BRIDGE_WORKSPACE`; a plain name (case-insensitive) or id must match a workspace in the registry (`GET /api/workspaces`). Anything else, including an ambiguous name, is rejected immediately with `400` `invalid_workspace` (also in chat-only mode). The agent always runs in the resolved absolute path. In chat-only mode the agent cwd stays a temp dir; this value is still passed through as a short `X-Cursor-Workspace=` line in the preamble.
- Header `X-Cursor-Proxy-Client: <label>` (optional), shown as `client=` if `X-Cursor-Invoke-From` is not set.
- Header `X-Cursor-Invoke-From: <label>` (optional), preferred for `client=` (e.g. `claude-cli`, `cursor-claude-extension`).
- Header `X-Cursor-Mode: <agent|ask|plan>` or JSON body field `mode`, execution mode for that request (body wins over header).

CLI subcommands (see `cursor-api-proxy --help`): `login <name>`, `accounts` (list), `logout`, `usage`, `reset-hwid` (see `--help` for options). Flags above still apply to the server entrypoint.

## Multi-account setup

Use multiple Cursor accounts to spread load and stay under usage limits. The proxy includes a built-in account manager.

### Adding accounts

On a machine that already has `agent` installed and a valid CLI token, starting the proxy creates that account for you. See [Local machine](#local-machine-macos-linux-windows).

To add a different Cursor account, run an isolated browser login:

```bash
npx cursor-api-proxy login account1
```

Opens an isolated browser login. Session saves under `~/.cursor-api-proxy/accounts/` on macOS/Linux, or `%USERPROFILE%\.cursor-api-proxy\accounts\` on Windows.

Repeat for more accounts:

```bash
npx cursor-api-proxy login account2
npx cursor-api-proxy login account3
```

When you start the proxy (`npx cursor-api-proxy`), it finds all accounts under that directory and adds them to the rotation pool.

### Adding a Claude Code account

In the dashboard, use **Add Claude Code** on the Agent accounts card. The form installs the Claude Code runtime on first use, verifies your credentials with one test message, then adds the account. **Settings** on a Claude Code account row reopens the same form to edit its display name, credentials and advanced variables (the sign-in method is fixed); a credential change is verified with one test message before it is saved, and changes apply to the next run. See [docs/claude-provider.md](./docs/claude-provider.md).

Use a Claude account from `/v1` by prefixing the model with `claude/` (for example `claude/sonnet`, `claude/opus-high`); `GET /v1/models` lists the ids. Plain model ids keep running on Cursor accounts. A Claude run also loads the workspace `AGENTS.md`, `alwaysApply` Cursor rules, Skills and enabled MCP servers.

### Disabling an account

In the dashboard's Cursor account card, tick **Disabled** on an account to take it out of service without removing its login. A disabled account is hidden from the Chat account switcher and skipped by the `/v1` account pool. The last enabled account cannot be disabled. State is stored in `~/.cursor-api-proxy/disabled-accounts.json` (`POST /api/cursor-account/disabled` with `{ "configDir", "disabled" }`, unauthenticated like the rest of the dashboard).

Each account row also has a **Max** field: the most concurrent `/v1` and web chat requests that account may run (Cursor and Claude Code accounts alike; `0`, the default, means unlimited). The row shows how many requests are running and queued. When an account is full, the `/v1` pool skips it; when every enabled account of the requested provider is full, `/v1/*` answers `429` with `Retry-After: 5` and `{ "error": { "code": "account_busy", "type": "rate_limit_error" } }`. Web chat (`/api/agent/chat`) instead waits in a first-in, first-out queue for its chosen account: the stream sends `{ "object": "bridge.queue", "position": N }` while waiting and `position: 0` when it starts, and **Stop** cancels the wait. A continued tool session counts as the same request and is not checked again. Limits are stored in `~/.cursor-api-proxy/account-concurrency.json` and apply immediately (`POST /api/cursor-account/concurrency` with `{ "configDir", "limit" }`, unauthenticated like the rest of the dashboard).

### Manual config directories

If you already have separate configuration folders (or want to specify them explicitly), override auto-discovery with `CURSOR_CONFIG_DIRS`:

```bash
CURSOR_CONFIG_DIRS=/path/to/cursor-agent-1,/path/to/cursor-agent-2 npm start
```

### Modes of operation

Single port, round-robin rotation (default)

The proxy listens on one port and rotates through available accounts for each request, picking the least busy account. Active by default when multiple accounts are found.

Multi-port (one server per account)

For explicit client-to-account mapping, use multi-port mode. The proxy spawns multiple instances on incrementing ports starting from `CURSOR_BRIDGE_PORT`.

```bash
CURSOR_BRIDGE_MULTI_PORT=true CURSOR_BRIDGE_PORT=8765 npm start
```

account1 on 8765, account2 on 8766, and so on.

## Streaming

The proxy supports `stream: true` on `POST /v1/chat/completions`, `POST /v1/completions`, `POST /v1/responses`, and `POST /v1/messages`.

**Code completion:** `POST /v1/completions` implements the OpenAI legacy text completions API for coding agents (prefix/suffix infill, `echo`, `stop`). Defaults to Cursor **ask** mode for low-latency insertions; override with `mode` or `X-Cursor-Mode`. Chat Completions and Messages return Server-Sent Events (SSE) in OpenAI/Anthropic streaming formats. Responses uses OpenAI Responses semantic SSE events (`response.created`, `response.output_text.delta`, …). Cursor CLI emits incremental deltas plus a final full message; the proxy deduplicates output so clients receive each chunk only once.

While the agent is silent (thinking / tools, no tokens yet), the proxy writes SSE comment heartbeats (`: keepalive`) every 15s so clients with idle timeouts — notably Codex CLI — do not drop the stream. Codex `stream_idle_timeout_ms` is usually unnecessary. Long turns still need `CURSOR_BRIDGE_TIMEOUT_MS` above the run wall-clock.

Test streaming from repo root, with the proxy running:

```bash
node examples/test-stream.mjs
```

See [examples/README.md](examples/README.md) for details.

## Docker

Requires a Cursor Dashboard API key (`CURSOR_API_KEY` from https://cursor.com/dashboard/integrations).

```bash
cp .env.example .env
# set CURSOR_API_KEY=... in .env

docker compose up --build -d
```

Listens on `http://127.0.0.1:8765` by default (host bind via `HOST_BIND` / `HOST_PORT` in `.env`). Image installs the Cursor `agent` CLI and runs the proxy as a non-root user. Health probes hit `/healthz` (no API key required).

```bash
curl -s http://127.0.0.1:8765/healthz
curl -s http://127.0.0.1:8765/v1/models
```

## License

MIT
