#!/usr/bin/env bash
# Back up Web Chat workspaces plus the MCP setup and deployed apps into one
# timestamped tar.gz:
#   state/            workspace registry, workspace dirs, chat stores, templates
#   apps/             static apps, dynamic app bundles, app catalog entries
#   plugins/          plugin registry, installed plugins, runtime MCP/skills config
#   cursor/mcp.json   MCP servers configured for the Cursor CLI
#   cursor-projects/  per-workspace mcp-disabled / mcp-approvals / mcp-auth files
#   cursor/skills/    skills in ~/.cursor/skills (user, plugin-deployed, external)
#   SKILLS.json       readable list of skills and who owns them
#   accounts/         (only with --accounts) Cursor account dirs from <state>/accounts
#   config-cursor/    (only with --accounts) ~/.config/cursor/auth.json + cli-config.json
#   MCP-ACTIVE.json   readable list of MCP servers and which are active (no secrets)
#
# The archive contains MCP credentials (mcp.json env/headers, OAuth client info)
# and, with --accounts, Cursor login tokens: it is written with mode 600. Keep it
# private. --accounts skips acp-sessions, chats and caches (large, re-creatable).
#
# Usage: scripts/backup-workspaces.sh [backup-dir] [--no-apps] [--no-mcp] [--no-skills] [--accounts]
#   backup-dir  default: $HOME/.cursor-api-proxy-backups
# Env:
#   CURSOR_BRIDGE_STATE_DIR  override bridge state dir
#                            (default: dirname of CURSOR_BRIDGE_SESSIONS_LOG,
#                             else $HOME/.cursor-api-proxy)
#   CURSOR_BRIDGE_APPS_DIR   override apps dir (default: <state dir>/apps)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=workspaces-state.sh
source "${ROOT}/scripts/workspaces-state.sh"

BACKUP_DIR=""
WITH_APPS=1
WITH_MCP=1
WITH_SKILLS=1
WITH_ACCOUNTS=0
for arg in "$@"; do
  case "${arg}" in
    --no-apps) WITH_APPS=0 ;;
    --no-mcp) WITH_MCP=0 ;;
    --no-skills) WITH_SKILLS=0 ;;
    --accounts) WITH_ACCOUNTS=1 ;;
    -h|--help)
      sed -n '2,/^set -e/{/^set -e/!p;}' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    -*) echo "Unknown option: ${arg}" >&2; exit 2 ;;
    *) BACKUP_DIR="${arg}" ;;
  esac
done
BACKUP_DIR="${BACKUP_DIR:-${DEFAULT_BACKUP_DIR}}"

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
ARCHIVE="${BACKUP_DIR}/workspaces-${STAMP}.tar.gz"

if [[ ! -d "${STATE_DIR}" ]]; then
  echo "State dir not found: ${STATE_DIR}" >&2
  exit 1
fi

mkdir -p "${BACKUP_DIR}"

STAGE="$(mktemp -d)"
trap 'rm -rf "${STAGE}"' EXIT

# ── workspaces (paths relative to STATE_DIR) ──
state_items=()
for item in "${WORKSPACE_STATE_ITEMS[@]}"; do
  [[ -e "${STATE_DIR}/${item}" ]] && state_items+=("${item}")
done
if [[ ${#state_items[@]} -eq 0 ]]; then
  echo "Nothing to back up under ${STATE_DIR}" >&2
  exit 1
fi
stage_copy "${STATE_DIR}" "${STAGE}/state" "${state_items[@]}"

app_count=0
mcp_server_count=0
mcp_project_files=0
plugin_items=()

# ── apps ──
if [[ ${WITH_APPS} -eq 1 && -d "${APPS_DIR}" ]]; then
  app_items=()
  while IFS= read -r -d '' d; do
    app_items+=("$(basename "${d}")")
    app_count=$((app_count + 1))
  done < <(find "${APPS_DIR}" -mindepth 1 -maxdepth 1 -type d ! -name '.*' -print0)
  [[ -d "${APPS_DIR}/.bundles" ]] && app_items+=(.bundles)
  # Catalog entries (dynamic app registrations). bridge.json is runtime-only.
  while IFS= read -r -d '' f; do
    app_items+=(".catalog/$(basename "${f}")")
  done < <(find "${APPS_DIR}/.catalog" -maxdepth 1 -name '*.json' ! -name bridge.json -print0 2>/dev/null)
  if [[ ${#app_items[@]} -gt 0 ]]; then
    stage_copy "${APPS_DIR}" "${STAGE}/apps" "${app_items[@]}"
  fi
fi

# ── MCP ──
if [[ ${WITH_MCP} -eq 1 ]]; then
  if [[ -f "${CURSOR_DIR}/mcp.json" ]]; then
    stage_copy "${CURSOR_DIR}" "${STAGE}/cursor" mcp.json
  fi

  for item in "${PLUGIN_ITEMS[@]}"; do
    [[ -e "${PLUGINS_DIR}/${item}" ]] && plugin_items+=("${item}")
  done
  if [[ ${#plugin_items[@]} -gt 0 ]]; then
    stage_copy "${PLUGINS_DIR}" "${STAGE}/plugins" "${plugin_items[@]}"
  fi

  cursor_items=()
  if [[ -d "${CURSOR_PROJECTS_DIR}" ]]; then
    for name in "${CURSOR_PROJECT_MCP_FILES[@]}"; do
      while IFS= read -r -d '' f; do
        cursor_items+=("${f#"${CURSOR_PROJECTS_DIR}/"}")
      done < <(find "${CURSOR_PROJECTS_DIR}" -mindepth 1 -maxdepth 2 -type f -name "${name}" -print0)
    done
  fi
  if [[ ${#cursor_items[@]} -gt 0 ]]; then
    stage_copy "${CURSOR_PROJECTS_DIR}" "${STAGE}/cursor-projects" "${cursor_items[@]}"
    mcp_project_files=${#cursor_items[@]}
  fi

  # Readable summary of which MCP servers are active (names/transport only, no secrets)
  if command -v python3 >/dev/null 2>&1; then
    STAGE="${STAGE}" python3 - <<'PY' || echo "warning: could not write MCP-ACTIVE.json" >&2
import json, os, glob

stage = os.environ["STAGE"]

def servers(path):
    try:
        raw = json.load(open(path))
    except Exception:
        return {}
    m = raw.get("mcpServers", raw) if isinstance(raw, dict) else {}
    return {k: v for k, v in m.items() if isinstance(v, dict)}

found = {}
for source, path in (
    ("plugins/runtime", os.path.join(stage, "plugins", "runtime", "mcp.json")),
    ("cursor/mcp.json", os.path.join(stage, "cursor", "mcp.json")),
):
    for name, d in servers(path).items():
        found[name] = {
            "source": source,
            "transport": "remote" if d.get("url") else "stdio",
        }

disabled = {}
for path in glob.glob(os.path.join(stage, "cursor-projects", "*", "mcp-disabled.json")):
    slug = os.path.basename(os.path.dirname(path))
    try:
        for n in json.load(open(path)):
            disabled.setdefault(n, []).append(slug)
    except Exception:
        pass

out = {}
for name in sorted(set(found) | set(disabled)):
    info = found.get(name, {"source": "unknown", "transport": "unknown"})
    info["disabledIn"] = sorted(disabled.get(name, []))
    info["active"] = not info["disabledIn"]
    out[name] = info

with open(os.path.join(stage, "MCP-ACTIVE.json"), "w") as f:
    json.dump({"servers": out}, f, indent=2)
    f.write("\n")
for name, info in out.items():
    print(f"  mcp {'active  ' if info['active'] else 'disabled'} {name} ({info['transport']})")
PY
    mcp_server_count=$(python3 -c "import json,sys;print(len(json.load(open('${STAGE}/MCP-ACTIVE.json'))['servers']))" 2>/dev/null || echo 0)
  fi
fi

# ── skills ──
skill_count=0
if [[ ${WITH_SKILLS} -eq 1 && -d "${CURSOR_SKILLS_DIR}" ]]; then
  skill_items=()
  while IFS= read -r -d '' d; do
    skill_items+=("$(basename "${d}")")
  done < <(find "${CURSOR_SKILLS_DIR}" -mindepth 1 -maxdepth 1 \( -type d -o -type l \) ! -name '.*' -print0)
  skill_count=${#skill_items[@]}
  if [[ ${skill_count} -gt 0 ]]; then
    stage_copy "${CURSOR_SKILLS_DIR}" "${STAGE}/cursor/skills" "${skill_items[@]}"
    # Readable list: owner marker tells user-created vs plugin-deployed skills
    for name in "${skill_items[@]}"; do
      owner="$(cat "${CURSOR_SKILLS_DIR}/${name}/.cursor-api-proxy-owner" 2>/dev/null || true)"
      printf '%s\t%s\n' "${name}" "${owner:-external}"
    done | if command -v python3 >/dev/null 2>&1; then
      python3 -c '
import json, sys
out = {}
for line in sys.stdin:
    name, owner = line.rstrip("\n").split("\t")
    out[name] = {"owner": owner}
json.dump({"skills": out}, open(sys.argv[1], "w"), indent=2)
' "${STAGE}/SKILLS.json"
    else
      cat >/dev/null
    fi
  fi
fi

# ── Cursor accounts (opt-in: contains login tokens) ──
account_count=0
config_files=0
if [[ ${WITH_ACCOUNTS} -eq 1 ]]; then
  if [[ -d "${ACCOUNTS_DIR}" ]]; then
    mkdir -p "${STAGE}/accounts"
    # tar exits 1 when a live file changed while being read (e.g. a running agent); that is not fatal
    rc=0
    tar -C "${ACCOUNTS_DIR}" --no-wildcards-match-slash "${ACCOUNT_TAR_EXCLUDES[@]/#/--exclude=}" -cf - . \
      | tar -C "${STAGE}/accounts" -xf - || rc=$?
    [[ ${rc} -le 1 ]] || { echo "Failed to copy accounts (tar exit ${rc})" >&2; exit 1; }
    account_count=$(find "${STAGE}/accounts" -mindepth 1 -maxdepth 1 -type d | wc -l)
  fi
  cfg_items=()
  for f in "${CURSOR_CONFIG_FILES[@]}"; do
    [[ -f "${CURSOR_LOGIN_DIR}/${f}" ]] && cfg_items+=("${f}")
  done
  if [[ ${#cfg_items[@]} -gt 0 ]]; then
    stage_copy "${CURSOR_LOGIN_DIR}" "${STAGE}/config-cursor" "${cfg_items[@]}"
    config_files=${#cfg_items[@]}
  fi
fi

cat >"${STAGE}/MANIFEST.txt" <<EOF
format=2
created=${STAMP}
home=${HOME}
state_dir=${STATE_DIR}
apps_dir=${APPS_DIR}
plugins_dir=${PLUGINS_DIR}
cursor_dir=${CURSOR_DIR}
cursor_projects_dir=${CURSOR_PROJECTS_DIR}
cursor_skills_dir=${CURSOR_SKILLS_DIR}
accounts=${WITH_ACCOUNTS}
EOF

tar -C "${STAGE}" -czf "${ARCHIVE}" .
chmod 600 "${ARCHIVE}"

echo "Backup written: ${ARCHIVE}"
echo "  state items: ${state_items[*]}"
if [[ ${WITH_APPS} -eq 1 ]]; then echo "  apps: ${app_count} dirs (+ bundles, catalog)"; else echo "  apps: skipped"; fi
if [[ ${WITH_MCP} -eq 1 ]]; then
  echo "  mcp servers listed: ${mcp_server_count}; plugin items: ${#plugin_items[@]}; per-workspace mcp files: ${mcp_project_files}"
else
  echo "  mcp: skipped"
fi
if [[ ${WITH_SKILLS} -eq 1 ]]; then echo "  skills: ${skill_count}"; else echo "  skills: skipped"; fi
if [[ ${WITH_ACCOUNTS} -eq 1 ]]; then
  echo "  accounts: ${account_count} dirs; ~/.config/cursor files: ${config_files} (contains login tokens)"
else
  echo "  accounts: not included (use --accounts)"
fi
echo "Restore with: scripts/restore-workspaces.sh ${ARCHIVE}"
