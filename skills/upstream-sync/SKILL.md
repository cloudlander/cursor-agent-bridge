---
name: upstream-sync
description: "Sync this repo with a newer upstream cursor-api-proxy release: version check, branch, merge (bridge-only files preserved), typecheck/test/build, commit, PR."
---

# Upstream sync (cursor-api-proxy)

This repo is a bridge fork of [anyrobert/cursor-api-proxy](https://github.com/anyrobert/cursor-api-proxy). The bridge's dashboard banner prompts for this skill when a newer upstream tag exists. **The bridge never syncs by itself** — only a human, or an agent following this skill, does the sync.

## 1. Pre-flight

- `git status --porcelain` — the tree must be clean of sync-relevant work. If it shows scratch files that are not part of a sync (`.claude.json`, `.nfs*`, `.vim/`, `teaching/`, `zdesk.*`, `node_modules.stale-*`, `.upstream-sync*/`, unrelated untracked scripts), stop and ask the user — never stage or commit them.
- Do not sync on a dirty feature branch. Start from `main`: `git checkout main && git pull --ff-only`.
- Create a fresh branch: `git checkout -b chore/upstream-sync-<tag>` (e.g. `chore/upstream-sync-v1.9.0`).

## 2. Version check

The bridge polls the upstream tags itself (`/api/upstream-sync` shows `upstreamTag`, `localVersion`, `needsSync`). Confirm independently:

```bash
git ls-remote --tags --refs https://github.com/anyrobert/cursor-api-proxy.git 'v*'
```

Pick the highest semver tag. If upstream ≤ the local `package.json` version, stop — nothing to do.

## 3. Clone and merge

```bash
UPSTREAM=$(mktemp -d)
git clone --depth 1 --branch <tag> https://github.com/anyrobert/cursor-api-proxy.git "$UPSTREAM"
```

Copy upstream files into this repo. **Never use `rsync --delete` or any mirror that deletes bridge-only files** — the old auto-sync did exactly that and broke the repo. Copy file-by-file instead:

```bash
rsync -a "$UPSTREAM/src/" src/
rsync -a "$UPSTREAM/public/" public/
rsync -a "$UPSTREAM/docs/" docs/
rsync -a "$UPSTREAM/examples/" examples/
```

`rsync -a` without `--delete` adds/overwrites upstream files and leaves bridge-only files untouched. Then review deletions by hand: a file that upstream deleted and that is NOT bridge-only may be removed — a bridge-only file must never be deleted, even if upstream removed it.

## 4. Bridge-only files — never overwritten, never deleted

Derive the authoritative list from the clone (files that exist here but not in upstream):

```bash
git ls-files | sort > /tmp/bridge-files.txt
git -C "$UPSTREAM" ls-files | sort > /tmp/upstream-files.txt
comm -23 /tmp/bridge-files.txt /tmp/upstream-files.txt > /tmp/bridge-only.txt
```

Then review `git status --porcelain` and `git diff`:

- Bridge-only files (in the derived list) must be untouched. If a same-path copy overwrote one (it should not — same path only), `git checkout -- <file>` to restore it.
- Upstream-modified files that carry bridge behavior must be reconciled by hand — re-apply the bridge hunks, not the whole file: `src/lib/server.ts` (keepalive, plugins/tools startup), `src/lib/env.ts` (CDSW sections), `src/lib/bridge-api-auth.ts` (CDSW inbound key), `src/lib/request-listener.ts` (bridge routes), `src/lib/admin-dashboard.ts`, `src/lib/handlers/*` (bridge routing), `src/lib/upstream-sync.ts` (this repo's check-only sync). The AGENTS.md "Bridge-only vs upstream (merge contract)" table is the reference; when unsure, keep the bridge hunk.
- `package.json`: bump `version` to the upstream tag, keeping the bridge package name (`cursor-agent-bridge`) and the `cursor-api-proxy` bin. Refresh the lock (`npm install --package-lock-only`) and check new/changed `dependencies`.
- `AGENTS.md`: update the "Upstream @ **X.Y.Z** baseline" row.
- Test files: upstream ships new/changed tests. Bridge test files may be replaced, but bridge-adapted tests (e.g. `await startBridgeServer`, extra config fields like `verboseFull`, `appSegment`, `cdswBypassAuthentication`) must be re-applied — do not silently drop bridge behavior.
- New upstream handlers (e.g. `handlers/agent-turn.ts`, `handlers/agent-failure.ts`): wire them into the bridge handlers, keeping bridge features (claude routing, `pickV1Account`, `resolveAgentWorkspace`, `recordProxyUsage`, `verboseFull`).

## 5. Build and test

```bash
npm install
npm run typecheck
npm test
npm run build
```

Fix fallout, not unrelated code. Document pre-existing failures in the PR. Known flaky timing tests: `acp-tool-session.test.ts` (TTL), parts of `client-tool-bridge.test.ts`. `acp-model-api.test.ts` is `describe.skip` by design.

## 6. Commit and PR

- Stage **only** files touched by the sync (plus the version bump files) — never `git add -A`. Never stage scratch files.
- Commit message: `chore: sync cursor-api-proxy @ vX.Y.Z` (this repo's convention).
- Push the branch and open a PR (Summary + Test plan; call out bridge-only vs upstream-aligned changes). Do not push to `main` directly.
- Merge the PR once CI is green. Do not delete the branch until the user confirms.

## 7. After merge

`main` now carries the sync. The dashboard banner prompts again only for the NEXT newer upstream tag — that is expected.

## Pitfalls

- Do not replicate the old auto-sync: it used `--delete` with a narrow exclude list, committed scratch files, and wiped uncommitted work.
- `git checkout -- .` as a fallback revert is destructive to unrelated work — only revert files the sync itself touched.
