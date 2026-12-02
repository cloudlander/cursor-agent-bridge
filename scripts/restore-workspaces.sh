#!/usr/bin/env bash
# Restore workspaces, MCP setup, skills and deployed apps from an archive made by
# scripts/backup-workspaces.sh.
#
# Usage: scripts/restore-workspaces.sh <archive.tar.gz|latest> [--yes] [--no-apps] [--no-mcp] [--no-skills] [--accounts]
#   Stop the bridge first (app.sh stop). Anything that would be overwritten is
#   moved aside to <state-dir>/pre-restore-<timestamp>/ before restoring.
#
#   Absolute paths from the old HOME / state dir / apps dir inside app catalog
#   entries and mcp.json are rewritten to the current ones, so an archive made
#   under one HOME restores cleanly under another. Per-workspace project slugs
#   are renamed the same way.
#
#   --accounts restores Cursor accounts (login tokens) if the archive has them.
#   Account dirs are merged: files in the archive overwrite, other files
#   (e.g. acp-sessions) are kept.
#
#   Restored dynamic apps are started by the bridge supervisor on next start.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=workspaces-state.sh
source "${ROOT}/scripts/workspaces-state.sh"

ARCHIVE=""
ASSUME_YES=0
WITH_APPS=1
WITH_MCP=1
WITH_SKILLS=1
WITH_ACCOUNTS=0
for arg in "$@"; do
  case "${arg}" in
    --yes) ASSUME_YES=1 ;;
    --no-apps) WITH_APPS=0 ;;
    --no-mcp) WITH_MCP=0 ;;
    --no-skills) WITH_SKILLS=0 ;;
    --accounts) WITH_ACCOUNTS=1 ;;
    -h|--help)
      sed -n '2,/^set -e/{/^set -e/!p;}' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    -*) echo "Unknown option: ${arg}" >&2; exit 2 ;;
    *) ARCHIVE="${arg}" ;;
  esac
done

if [[ -z "${ARCHIVE}" ]]; then
  echo "Usage: $0 <archive.tar.gz|latest> [--yes] [--no-apps] [--no-mcp] [--no-skills] [--accounts]" >&2
  exit 2
fi
if [[ "${ARCHIVE}" == "latest" ]]; then
  ARCHIVE="$(ls -1t "${DEFAULT_BACKUP_DIR}"/workspaces-*.tar.gz 2>/dev/null | head -n1 || true)"
  [[ -n "${ARCHIVE}" ]] || { echo "No backups in ${DEFAULT_BACKUP_DIR}" >&2; exit 1; }
fi
[[ -f "${ARCHIVE}" ]] || { echo "Archive not found: ${ARCHIVE}" >&2; exit 1; }

if [[ -f "${STATE_DIR}/proxy.pid" ]] && kill -0 "$(cat "${STATE_DIR}/proxy.pid")" 2>/dev/null; then
  echo "Bridge appears to be running (pid $(cat "${STATE_DIR}/proxy.pid")). Stop it first: ./app.sh stop" >&2
  exit 1
fi

if [[ ${ASSUME_YES} -ne 1 ]]; then
  echo "Restore ${ARCHIVE} into ${STATE_DIR}?"
  read -r -p "Type 'yes' to continue: " answer
  [[ "${answer}" == "yes" ]] || { echo "Aborted."; exit 1; }
fi

STAGE="$(mktemp -d)"
trap 'rm -rf "${STAGE}"' EXIT
tar -C "${STAGE}" -xzf "${ARCHIVE}"
[[ -d "${STAGE}/state" ]] || { echo "Invalid archive (no state/ dir)" >&2; exit 1; }

manifest_get() {
  # Collapse "//" and drop a trailing "/" (HOME may have been set with one) so the
  # value matches the paths actually stored in state files.
  sed -n "s/^$1=//p" "${STAGE}/MANIFEST.txt" 2>/dev/null | head -n1 | sed -E 's#/+#/#g; s#(.)/$#\1#'
}
OLD_HOME="$(manifest_get home)"
OLD_STATE="$(manifest_get state_dir)"
OLD_APPS="$(manifest_get apps_dir)"

# Rewrite old absolute paths (apps dir, state dir, home — most specific first) in a file
rewrite_paths() {
  local file="$1" pair old new
  for pair in "${OLD_APPS}|${APPS_DIR}" "${OLD_STATE}|${STATE_DIR}" "${OLD_HOME}|${HOME}"; do
    old="${pair%%|*}"
    new="${pair#*|}"
    [[ -n "${old}" && "${old}" != "${new}" ]] || continue
    sed -i "s|$(sed_escape "${old}")|$(sed_escape "${new}")|g" "${file}"
  done
}

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
ASIDE="${STATE_DIR}/pre-restore-${STAMP}"
mkdir -p "${STATE_DIR}" "${ASIDE}"

# Move an existing path aside, keeping its relative layout; usage: aside <base> <label> <rel>
aside() {
  local base="$1" label="$2" rel="$3"
  if [[ -e "${base}/${rel}" ]]; then
    mkdir -p "${ASIDE}/${label}/$(dirname "${rel}")"
    mv "${base}/${rel}" "${ASIDE}/${label}/${rel}"
  fi
}

# ── workspaces ──
for item in "${WORKSPACE_STATE_ITEMS[@]}"; do
  aside "${STATE_DIR}" state "${item}"
done
cp -a "${STAGE}/state/." "${STATE_DIR}/"
# API sessions store the agent cwd as an absolute path; the sidebar maps it to a workspace
# by location, so it must point at the current state dir.
[[ -f "${STATE_DIR}/api-sessions.json" ]] && rewrite_paths "${STATE_DIR}/api-sessions.json"

# ── apps ──
restored_apps=0
warn_missing=()
if [[ ${WITH_APPS} -eq 1 && -d "${STAGE}/apps" ]]; then
  mkdir -p "${APPS_DIR}/.catalog"
  while IFS= read -r -d '' src; do
    rel="${src#"${STAGE}/apps/"}"
    aside "${APPS_DIR}" apps "${rel}"
    cp -a "${src}" "${APPS_DIR}/${rel}"
    restored_apps=$((restored_apps + 1))
  done < <(find "${STAGE}/apps" -mindepth 1 -maxdepth 1 ! -name .catalog -print0)
  while IFS= read -r -d '' src; do
    rel=".catalog/$(basename "${src}")"
    aside "${APPS_DIR}" apps "${rel}"
    cp -a "${src}" "${APPS_DIR}/${rel}"
    rewrite_paths "${APPS_DIR}/${rel}"
    # Drop the stale pid so nothing signals an unrelated process after the restore.
    # heartbeatAt is required by the catalog reader; reset it to now (the app shows
    # offline until the supervisor starts it). A versioned cursor-agent node that no
    # longer exists is remapped to the stable ~/.local/bin/node symlink.
    if command -v python3 >/dev/null 2>&1; then
      python3 - "${APPS_DIR}/${rel}" "${HOME}/.local/bin/node" <<'PY'
import json, os, re, sys, datetime
p, stable_node = sys.argv[1], sys.argv[2]
d = json.load(open(p))
d.pop("pid", None)
d["heartbeatAt"] = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
cmd = (d.get("launch") or {}).get("command")
if cmd and re.search(r"/cursor-agent/versions/[^/]+/node$", cmd) and not os.path.exists(cmd):
    d["launch"]["command"] = stable_node
json.dump(d, open(p, "w"), indent=2)
PY
    fi
    while IFS= read -r cmd; do
      [[ "${cmd}" == /* && ! -e "${cmd}" ]] && warn_missing+=("${rel}: ${cmd}")
    done < <(sed -n 's/^ *"command": *"\([^"]*\)".*/\1/p' "${APPS_DIR}/${rel}")
  done < <(find "${STAGE}/apps/.catalog" -maxdepth 1 -name '*.json' -print0 2>/dev/null)
fi

# ── MCP ──
restored_mcp_json=0
restored_plugin_items=0
restored_project_files=0
if [[ ${WITH_MCP} -eq 1 ]]; then
  if [[ -f "${STAGE}/cursor/mcp.json" ]]; then
    mkdir -p "${CURSOR_DIR}"
    aside "${CURSOR_DIR}" cursor mcp.json
    cp -a "${STAGE}/cursor/mcp.json" "${CURSOR_DIR}/mcp.json"
    rewrite_paths "${CURSOR_DIR}/mcp.json"
    restored_mcp_json=1
    while IFS= read -r cmd; do
      [[ "${cmd}" == /* && ! -e "${cmd}" ]] && warn_missing+=("mcp.json: ${cmd}")
    done < <(sed -n 's/^ *"command": *"\([^"]*\)".*/\1/p' "${CURSOR_DIR}/mcp.json")
  fi

  if [[ -d "${STAGE}/plugins" ]]; then
    mkdir -p "${PLUGINS_DIR}"
    for item in "${PLUGIN_ITEMS[@]}"; do
      [[ -e "${STAGE}/plugins/${item}" ]] || continue
      aside "${PLUGINS_DIR}" plugins "${item}"
      cp -a "${STAGE}/plugins/${item}" "${PLUGINS_DIR}/${item}"
      restored_plugin_items=$((restored_plugin_items + 1))
    done
    [[ -f "${PLUGINS_DIR}/runtime/mcp.json" ]] && rewrite_paths "${PLUGINS_DIR}/runtime/mcp.json"
  fi

  if [[ -d "${STAGE}/cursor-projects" ]]; then
    mkdir -p "${CURSOR_PROJECTS_DIR}"
    old_slug=""
    [[ -n "${OLD_HOME}" ]] && old_slug="$(slugify "${OLD_HOME}")"
    new_slug="$(slugify "${HOME}")"
    while IFS= read -r -d '' f; do
      rel="${f#"${STAGE}/cursor-projects/"}"
      dir="$(dirname "${rel}")"
      # Project slugs embed the workspace path; follow a HOME change
      if [[ "${dir}" != "." && -n "${old_slug}" && "${old_slug}" != "${new_slug}" ]]; then
        if [[ "${dir}" == "${old_slug}" || "${dir}" == "${old_slug}-"* ]]; then
          dir="${new_slug}${dir#"${old_slug}"}"
        fi
      fi
      target="${dir}/$(basename "${rel}")"
      [[ "${dir}" == "." ]] && target="$(basename "${rel}")"
      aside "${CURSOR_PROJECTS_DIR}" cursor-projects "${target}"
      mkdir -p "${CURSOR_PROJECTS_DIR}/$(dirname "${target}")"
      cp -a "${f}" "${CURSOR_PROJECTS_DIR}/${target}"
      restored_project_files=$((restored_project_files + 1))
    done < <(find "${STAGE}/cursor-projects" -type f -print0)
  fi
fi

# ── skills (per skill dir; skills not in the archive are left alone) ──
restored_skills=0
if [[ ${WITH_SKILLS} -eq 1 && -d "${STAGE}/cursor/skills" ]]; then
  mkdir -p "${CURSOR_SKILLS_DIR}"
  while IFS= read -r -d '' src; do
    name="$(basename "${src}")"
    if [[ -e "${CURSOR_SKILLS_DIR}/${name}" || -L "${CURSOR_SKILLS_DIR}/${name}" ]]; then
      mkdir -p "${ASIDE}/skills"
      mv "${CURSOR_SKILLS_DIR}/${name}" "${ASIDE}/skills/${name}"
    fi
    cp -a "${src}" "${CURSOR_SKILLS_DIR}/${name}"
    restored_skills=$((restored_skills + 1))
  done < <(find "${STAGE}/cursor/skills" -mindepth 1 -maxdepth 1 -print0)
fi

# ── Cursor accounts (opt-in) ──
restored_accounts=0
restored_config_files=0
if [[ ${WITH_ACCOUNTS} -eq 1 ]]; then
  if [[ -d "${STAGE}/accounts" ]]; then
    mkdir -p "${ACCOUNTS_DIR}"
    while IFS= read -r -d '' acct; do
      name="$(basename "${acct}")"
      mkdir -p "${ACCOUNTS_DIR}/${name}"
      while IFS= read -r -d '' child; do
        aside "${ACCOUNTS_DIR}" accounts "${name}/$(basename "${child}")"
        cp -a "${child}" "${ACCOUNTS_DIR}/${name}/"
      done < <(find "${acct}" -mindepth 1 -maxdepth 1 -print0)
      restored_accounts=$((restored_accounts + 1))
    done < <(find "${STAGE}/accounts" -mindepth 1 -maxdepth 1 -type d -print0)
  fi
  if [[ -d "${STAGE}/config-cursor" ]]; then
    mkdir -p "${CURSOR_LOGIN_DIR}"
    for f in "${CURSOR_CONFIG_FILES[@]}"; do
      [[ -f "${STAGE}/config-cursor/${f}" ]] || continue
      aside "${CURSOR_LOGIN_DIR}" config-cursor "${f}"
      cp -a "${STAGE}/config-cursor/${f}" "${CURSOR_LOGIN_DIR}/${f}"
      restored_config_files=$((restored_config_files + 1))
    done
  fi
  if [[ ${restored_accounts} -eq 0 && ${restored_config_files} -eq 0 ]]; then
    echo "WARNING: --accounts given but the archive has no accounts (it was made without --accounts)" >&2
  fi
fi

rmdir "${ASIDE}"/* "${ASIDE}" 2>/dev/null || true
echo "Restored from ${ARCHIVE}"
echo "  state dir: ${STATE_DIR}"
if [[ ${WITH_APPS} -eq 1 ]]; then echo "  apps (${APPS_DIR}): ${restored_apps} entries"; fi
if [[ ${WITH_MCP} -eq 1 ]]; then
  echo "  mcp.json restored: ${restored_mcp_json}; plugin items: ${restored_plugin_items}; per-workspace mcp files: ${restored_project_files}"
  [[ -f "${STAGE}/MCP-ACTIVE.json" ]] && echo "  active MCP summary was in the archive: MCP-ACTIVE.json (tar -xzOf <archive> ./MCP-ACTIVE.json)"
fi
if [[ ${WITH_SKILLS} -eq 1 ]]; then echo "  skills (${CURSOR_SKILLS_DIR}): ${restored_skills}"; fi
if [[ ${WITH_ACCOUNTS} -eq 1 ]]; then echo "  accounts (${ACCOUNTS_DIR}): ${restored_accounts}; ${CURSOR_LOGIN_DIR} files: ${restored_config_files}"; fi
if [[ ${#warn_missing[@]} -gt 0 ]]; then
  echo "WARNING: these commands do not exist on this machine (reinstall/bootstrap or edit them):" >&2
  printf '  %s\n' "${warn_missing[@]}" >&2
fi
[[ -d "${ASIDE}" ]] && echo "  previous state kept at: ${ASIDE}"
exit 0
