#!/usr/bin/env bash
# Shared by backup-workspaces.sh / restore-workspaces.sh (sourced; expects ROOT).

if [[ -n "${CURSOR_BRIDGE_STATE_DIR:-}" ]]; then
  STATE_DIR="${CURSOR_BRIDGE_STATE_DIR}"
elif [[ -n "${CURSOR_BRIDGE_SESSIONS_LOG:-}" ]]; then
  STATE_DIR="$(dirname "${CURSOR_BRIDGE_SESSIONS_LOG}")"
else
  STATE_DIR="${HOME}/.cursor-api-proxy"
fi

DEFAULT_BACKUP_DIR="${HOME}/.cursor-api-proxy-backups"

# Cursor CLI config (mcp.json) and per-workspace projects live under the default $HOME
CURSOR_DIR="${CURSOR_DIR:-${HOME}/.cursor}"
CURSOR_PROJECTS_DIR="${CURSOR_PROJECTS_DIR:-${CURSOR_DIR}/projects}"

# User apps (static + dynamic); same resolution as appsDirOf() in dynamic-apps.ts
APPS_DIR="${CURSOR_BRIDGE_APPS_DIR:-${STATE_DIR}/apps}"
PLUGINS_DIR="${STATE_DIR}/plugins"

WORKSPACE_STATE_ITEMS=(
  workspaces.json
  workspaces
  chat-stores
  workspace-templates.json
  api-sessions.json
  chat-store.json
  chat-store.json.migrated
)

# Plugin registry + installed plugins; `runtime/` is the materialized MCP/skills config.
# Marketplace clones are re-fetchable and skipped.
PLUGIN_ITEMS=(
  registry.json
  remote-mcp-clients.json
  installed
  runtime
)

# Per-workspace MCP files under ~/.cursor/projects/<slug>/ (and projects/mcp-auth.json)
CURSOR_PROJECT_MCP_FILES=(
  mcp-disabled.json
  mcp-approvals.json
  mcp-auth.json
)

# Skills live in ~/.cursor/skills/<name>/ (user-created, plugin-deployed, external).
# ~/.cursor/skills-cursor is managed by Cursor itself and is not backed up.
CURSOR_SKILLS_DIR="${CURSOR_SKILLS_DIR:-${CURSOR_DIR}/skills}"

# Cursor accounts (opt-in, --accounts). Contain login tokens.
#   <state>/accounts/<name>/  per-account CLI config dir (cli-config.json, cli-auth/, .cursor-token, ...)
#   ~/.config/cursor/         CLI login of the host user (auth.json, cli-config.json)
# Caches and session history are skipped (see ACCOUNT_TAR_EXCLUDES).
ACCOUNTS_DIR="${STATE_DIR}/accounts"
CURSOR_LOGIN_DIR="${CURSOR_LOGIN_DIR:-${HOME}/.config/cursor}"
CURSOR_CONFIG_FILES=(auth.json cli-config.json)
# Used with --no-wildcards-match-slash against members under "./"
ACCOUNT_TAR_EXCLUDES=(
  './*/acp-sessions'
  './*/chats'
  './*/statsig-cache.json*'
  './*/cli-auth/cursor/statsig-cache.json*'
  './*/cli-auth/google-chrome'
  '*.tmp'
  '*.log'
)

# Same slug rule the Cursor CLI uses for ~/.cursor/projects/<slug>
slugify() {
  printf '%s' "$1" | sed -E 's/[^a-zA-Z0-9]+/-/g; s/^-+//; s/-+$//'
}

# Escape a string for use in a sed expression with `|` as delimiter
sed_escape() {
  printf '%s' "$1" | sed -e 's/[][\\.*^$/|&]/\\&/g'
}

# Copy relative paths from <src> to <dest> preserving modes; usage: stage_copy src dest paths...
stage_copy() {
  local src="$1" dest="$2"
  shift 2
  mkdir -p "${dest}"
  tar -C "${src}" --exclude='*.log' --exclude='.import-tmp' -cf - "$@" | tar -C "${dest}" -xf -
}
