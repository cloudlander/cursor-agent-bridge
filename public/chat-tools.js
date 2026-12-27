(() => {
  'use strict';

  const POLL_MS = 20000;
  const CHECKING_POLL_MS = 3000;
  const STALE_ON_OPEN_MS = 60000;

  const $ = id => document.getElementById(id);
  const shell = $('chat-shell');
  const toggle = $('chat-tools-toggle');
  const label = $('chat-tools-toggle-label');
  const view = $('chat-tools-view');
  if (!shell || !toggle || !label || !view) return;

  const state = {
    open: false,
    data: null,
    editor: null,
    pollTimer: null,
    error: '',
    openGroups: new Set(),
    closedGroups: new Set(),
    /** Account the page shows (set by chat-app.js); MCP status is per account. */
    account: window.chatActiveAccount || null,
    /** Last data per account dir, so switching shows something at once. */
    cache: new Map(),
  };

  const accountDir = () => state.account?.configDir || '';
  const isClaude = () => state.account?.provider === 'claude';

  function api(path, init) {
    const url = typeof bridgePath === 'function' ? bridgePath(path) : path;
    return fetch(url, init);
  }

  async function call(path, method, body) {
    const init = { method };
    if (body !== undefined) {
      init.headers = { 'content-type': 'application/json' };
      init.body = JSON.stringify(body);
    }
    const r = await api(path, init);
    let data = null;
    try { data = await r.json(); } catch { /* empty body */ }
    if (!r.ok) throw new Error(data?.error || `HTTP ${r.status}`);
    return data;
  }

  function h(tag, attrs, ...children) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') n.className = v;
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
      else n.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children) {
      if (c == null) continue;
      n.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    }
    return n;
  }

  // ───────────────────────── toggle button ─────────────────────────

  function syncToggle() {
    const overall = state.data?.summary?.overall;
    const bad = overall === 'unavailable';
    toggle.classList.toggle('bad', bad);
    toggle.classList.toggle('ok', overall === 'ok');
    toggle.setAttribute('aria-pressed', state.open ? 'true' : 'false');
    label.textContent = state.open ? 'Sessions' : 'Tools';
    const names = state.data?.summary?.unavailable || [];
    const authNames = state.data?.summary?.authRequired || [];
    toggle.title = state.open
      ? 'Back to sessions'
      : bad
        ? [
            names.length ? `Unavailable MCP: ${names.join(', ')}` : '',
            authNames.length ? `Authentication required: ${authNames.join(', ')}` : '',
          ]
            .filter(Boolean)
            .join('; ')
        : 'Tools: MCP servers and skills';
  }

  function setOpen(open) {
    if (state.open === open) return;
    state.open = open;
    shell.classList.toggle('tools-mode', open);
    view.hidden = !open;
    syncToggle();
    if (open) {
      render({ editor: true });
      const at = state.data?.summary?.checkedAt;
      if (!at || Date.now() - at > STALE_ON_OPEN_MS) void checkNow();
      else void refresh();
    }
  }

  // ───────────────────────── data ─────────────────────────

  function schedulePoll() {
    clearTimeout(state.pollTimer);
    const checking = state.data?.summary?.checking || state.data?.summary?.deploying?.length;
    state.pollTimer = setTimeout(
      () => void refresh(),
      checking ? CHECKING_POLL_MS : POLL_MS,
    );
  }

  /** `dir` is the account the data was requested for; a late answer for another account is dropped. */
  function apply(data, dir = accountDir()) {
    if (!data || dir !== accountDir()) return;
    state.data = { ...state.data, ...data };
    state.cache.set(dir, state.data);
    state.error = '';
    syncToggle();
    if (state.open) render();
  }

  async function refresh() {
    const dir = accountDir();
    try {
      apply(await call(`/api/tools${dir ? `?configDir=${encodeURIComponent(dir)}` : ''}`, 'GET'), dir);
    } catch (err) {
      if (dir === accountDir()) {
        state.error = err.message || String(err);
        if (state.open) render();
      }
    }
    schedulePoll();
  }

  async function checkNow() {
    const dir = accountDir();
    try {
      apply(await call('/api/tools/check', 'POST', dir ? { configDir: dir } : {}), dir);
    } catch (err) {
      if (dir === accountDir()) {
        state.error = err.message || String(err);
        if (state.open) render();
      }
    }
    schedulePoll();
  }

  async function setEnabled(name, enabled) {
    const dir = accountDir();
    try {
      apply(await call('/api/tools/mcp/enabled', 'POST', { name, enabled, ...(dir ? { configDir: dir } : {}) }), dir);
    } catch (err) {
      if (dir === accountDir()) {
        state.error = err.message || String(err);
        render();
      }
    }
    schedulePoll();
  }

  /** Switching account shows that account's MCP status: the Claude and Cursor agents differ. */
  window.addEventListener('chat-account-change', e => {
    state.account = e.detail || null;
    state.data = state.cache.get(accountDir()) || null;
    state.error = '';
    syncToggle();
    render();
    void refresh();
  });

  // ───────────────────────── skills editor ─────────────────────────

  function parseFrontmatter(text) {
    const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
    if (!m) return null;
    const out = {};
    for (const line of m[1].split(/\r?\n/)) {
      const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
      if (kv) out[kv[1]] = kv[2].trim().replace(/^(["'])(.*)\1$/, '$2');
    }
    return out;
  }

  function slugify(raw) {
    return String(raw || '')
      .toLowerCase()
      .replace(/\.[a-z0-9]+$/, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64);
  }

  function openEditor(init) {
    state.editor = {
      name: '',
      description: '',
      content: '',
      isNew: true,
      readOnly: false,
      busy: false,
      message: '',
      ...init,
    };
    render({ editor: true });
    view.querySelector('.chat-tools-editor')?.scrollIntoView({ block: 'nearest' });
  }

  async function editSkill(skill) {
    try {
      const data = await call(`/api/tools/skills/${encodeURIComponent(skill.name)}`, 'GET');
      openEditor({
        name: skill.name,
        description: skill.description || '',
        content: data.content,
        isNew: false,
        readOnly: !data.editable,
      });
    } catch (err) {
      state.error = err.message || String(err);
      render();
    }
  }

  function loadUploadedFile(file) {
    const reader = new FileReader();
    reader.onload = () => {
      const text = String(reader.result || '');
      const fm = parseFrontmatter(text) || {};
      const base = /^skill\.md$/i.test(file.name) ? '' : file.name;
      openEditor({
        name: fm.name ? slugify(fm.name) : slugify(base),
        description: fm.description || '',
        content: text,
        message: 'Review the name, then Save.',
      });
    };
    reader.onerror = () => {
      state.error = 'Cannot read file';
      render();
    };
    reader.readAsText(file);
  }

  async function saveEditor() {
    const ed = state.editor;
    if (!ed || ed.busy) return;
    ed.name = slugify(ed.name);
    if (!ed.name) {
      ed.message = 'Enter a skill name (lowercase letters, digits, hyphens).';
      render({ editor: true });
      return;
    }
    ed.busy = true;
    ed.message = '';
    render({ editor: true });
    try {
      const data = await call(`/api/tools/skills/${encodeURIComponent(ed.name)}`, 'PUT', {
        content: ed.content,
        description: ed.description,
      });
      state.editor = null;
      apply({ skills: data.skills });
      render({ editor: true });
      void refresh();
    } catch (err) {
      ed.busy = false;
      ed.message = err.message || String(err);
      render({ editor: true });
    }
  }

  async function deleteSkill(skill) {
    if (!confirm(`Delete skill "${skill.name}"?`)) return;
    try {
      const data = await call(`/api/tools/skills/${encodeURIComponent(skill.name)}`, 'DELETE');
      if (state.editor?.name === skill.name) state.editor = null;
      apply({ skills: data.skills });
      render({ editor: true });
    } catch (err) {
      state.error = err.message || String(err);
      render();
    }
  }

  // ───────────────────────── rendering ─────────────────────────

  const STATUS_TEXT = {
    ok: 'OK',
    unavailable: 'Unavailable',
    auth_required: 'Authentication Required',
    disabled: 'Not approved',
    deploying: 'Deploying…',
    unknown: 'Unknown',
  };

  function statusPill(m, checking) {
    const text = checking && m.status === 'unknown' ? 'Checking…' : STATUS_TEXT[m.status] || 'Unknown';
    const pill = h('span', { class: `chat-tools-pill ${m.status}` }, text);
    if (m.statusDetail) pill.title = m.statusDetail;
    return pill;
  }

  function mcpRow(m, checking) {
    const sw = h('input', {
      type: 'checkbox',
      class: 'chat-tools-switch',
      'aria-label': `${m.enabled ? 'Revoke approval of' : 'Approve'} ${m.name}`,
      title: m.enabled ? 'Approved: checked and available to the agent' : 'Not approved: not checked, not loaded by the agent',
    });
    sw.checked = m.enabled;
    sw.addEventListener('change', () => void setEnabled(m.name, sw.checked));
    return h(
      'li',
      { class: `chat-tools-row${m.enabled ? '' : ' off'}` },
      h(
        'div',
        { class: 'chat-tools-row-main' },
        h(
          'div',
          { class: 'chat-tools-row-title' },
          h('span', { class: 'chat-tools-name' }, m.name),
          h('span', { class: 'chat-tools-tag' }, m.source === 'plugin' ? 'plugin' : m.transport),
        ),
        h('div', { class: 'chat-tools-detail mono' }, m.detail || ''),
        (m.status === 'unavailable' || m.status === 'auth_required' || m.status === 'deploying') && m.statusDetail
          ? h('div', { class: 'chat-tools-reason' }, m.statusDetail)
          : null,
      ),
      statusPill(m, checking),
      sw,
    );
  }

  const SKILL_SOURCE_TEXT = { user: 'custom', plugin: 'plugin', cursor: 'Cursor', external: 'installed', builtin: 'built-in' };

  function skillRow(s) {
    return h(
      'li',
      { class: 'chat-tools-row' },
      h(
        'div',
        { class: 'chat-tools-row-main' },
        h(
          'div',
          { class: 'chat-tools-row-title' },
          h('span', { class: 'chat-tools-name' }, s.name),
          h('span', { class: 'chat-tools-tag' }, SKILL_SOURCE_TEXT[s.source] || s.source),
        ),
        s.description ? h('div', { class: 'chat-tools-detail' }, s.description) : null,
      ),
      h('button', { type: 'button', class: 'btn small', onclick: () => void editSkill(s) }, s.editable ? 'Edit' : 'View'),
      s.editable
        ? h('button', { type: 'button', class: 'btn small danger', onclick: () => void deleteSkill(s) }, 'Delete')
        : null,
    );
  }

  /** Custom (editable) skills first, then families sharing a name prefix (aws-, azure-, …), then the rest. */
  function groupSkills(skills) {
    const prefixCount = new Map();
    for (const s of skills) {
      if (s.editable) continue;
      const p = s.name.split('-')[0];
      prefixCount.set(p, (prefixCount.get(p) || 0) + 1);
    }
    const buckets = new Map();
    for (const s of skills) {
      const p = s.name.split('-')[0];
      const key = s.editable ? '' : prefixCount.get(p) > 1 ? p : '\uffff';
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(s);
    }
    return [...buckets.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, items]) => ({
        id: key,
        title: key === '' ? 'Custom' : key === '\uffff' ? 'Other' : key,
        items,
      }));
  }

  function skillGroups(skills, loaded) {
    if (!skills.length) {
      return h('ul', { class: 'chat-tools-list' }, loaded ? h('li', { class: 'chat-tools-empty' }, 'No skills installed.') : null);
    }
    const box = h('div', { class: 'chat-tools-groups' });
    for (const g of groupSkills(skills)) {
      const open = state.openGroups.has(g.id) || (g.id === '' && !state.closedGroups.has(g.id));
      const details = h(
        'details',
        { class: 'chat-tools-group', open },
        h('summary', { class: 'chat-tools-group-title' }, h('span', null, g.title), h('span', { class: 'chat-tools-group-count' }, String(g.items.length))),
        h('ul', { class: 'chat-tools-list' }, ...g.items.map(skillRow)),
      );
      details.addEventListener('toggle', () => {
        if (details.open) {
          state.openGroups.add(g.id);
          state.closedGroups.delete(g.id);
        } else {
          state.openGroups.delete(g.id);
          state.closedGroups.add(g.id);
        }
      });
      box.appendChild(details);
    }
    return box;
  }

  function editorPanel() {
    const ed = state.editor;
    if (!ed) return null;
    const input = (key, placeholder, extra) => {
      const i = h('input', { type: 'text', class: 'chat-tools-input', placeholder, ...extra });
      i.value = ed[key];
      i.addEventListener('input', () => { ed[key] = i.value; });
      return i;
    };
    const nameInput = input('name', 'skill-name', { 'aria-label': 'Skill name', disabled: !ed.isNew || ed.readOnly });
    const descInput = input('description', 'Description (used when the content has no frontmatter)', {
      'aria-label': 'Skill description',
      disabled: ed.readOnly,
    });
    const area = h('textarea', {
      class: 'chat-tools-textarea mono',
      rows: '14',
      spellcheck: 'false',
      placeholder: '---\nname: my-skill\ndescription: When to use this skill\n---\n\n# Instructions…',
      'aria-label': 'SKILL.md content',
      readonly: ed.readOnly,
    });
    area.value = ed.content;
    area.addEventListener('input', () => {
      ed.content = area.value;
      const fm = parseFrontmatter(area.value);
      if (fm && ed.isNew) {
        if (fm.name && !nameInput.value) { nameInput.value = ed.name = slugify(fm.name); }
        if (fm.description && !descInput.value) { descInput.value = ed.description = fm.description; }
      }
    });
    return h(
      'div',
      { class: 'chat-tools-editor' },
      h('div', { class: 'chat-tools-editor-title' }, ed.readOnly ? `Skill: ${ed.name} (read-only)` : ed.isNew ? 'New skill' : `Edit skill: ${ed.name}`),
      nameInput,
      descInput,
      area,
      ed.message ? h('div', { class: 'chat-tools-reason' }, ed.message) : null,
      h(
        'div',
        { class: 'chat-tools-editor-actions' },
        ed.readOnly
          ? null
          : h('button', { type: 'button', class: 'btn small primary', disabled: ed.busy, onclick: () => void saveEditor() }, ed.busy ? 'Saving…' : 'Save'),
        h('button', { type: 'button', class: 'btn small', onclick: () => { state.editor = null; render({ editor: true }); } }, ed.readOnly ? 'Close' : 'Cancel'),
      ),
    );
  }

  function checkedText(summary) {
    if (summary?.checking) return isClaude() ? 'Checking MCP servers with Claude Code…' : 'Checking MCP servers…';
    if (!summary?.checkedAt) return 'Not checked yet';
    const secs = Math.max(0, Math.round((Date.now() - summary.checkedAt) / 1000));
    const ago = secs < 60 ? `${secs}s` : `${Math.round(secs / 60)}m`;
    return `Checked ${ago} ago${summary.error ? ` · ${summary.error}` : ''}`;
  }

  /**
   * First thing to check when an MCP login/OAuth fails ("MCP login did not print a URL yet",
   * "Unexpected end of JSON input"): the CLI's token file was truncated.
   */
  function brokenAuthBanner(files) {
    if (!files || !files.length) return null;
    const rm = `rm ${files.map(f => f.file).join(' ')}`;
    return h(
      'div',
      { class: 'chat-tools-error' },
      h('strong', null, 'MCP OAuth token file is corrupt. '),
      'The CLI cannot log in to any MCP server (OAuth) until it is removed: `mcp login` fails with "Unexpected end of JSON input" and no URL is printed. The file only holds tokens that cannot be read anyway, so deleting it loses nothing. Delete it, then log in again.',
      h('ul', null, ...files.map(f => h('li', { class: 'mono' }, `${f.file} (${f.reason === 'empty' ? 'empty' : 'invalid JSON'})`))),
      h('pre', { class: 'mono' }, rm),
    );
  }

  let lists = null;
  let editorHost = null;
  let fileInput = null;

  function ensureSkeleton() {
    if (lists && lists.isConnected) return false;
    fileInput = h('input', { type: 'file', accept: '.md,.markdown,.txt,text/markdown,text/plain', hidden: true });
    fileInput.addEventListener('change', () => {
      const f = fileInput.files?.[0];
      if (f) loadUploadedFile(f);
      fileInput.value = '';
    });
    lists = h('div', { class: 'chat-tools-lists' });
    editorHost = h('div', { class: 'chat-tools-editor-host' });
    view.replaceChildren(h('div', { class: 'chat-tools-scroll' }, lists, editorHost, fileInput));
    return true;
  }

  function renderEditor() {
    editorHost.replaceChildren(...[editorPanel()].filter(Boolean));
  }

  function renderLists() {
    const data = state.data;
    const summary = data?.summary;
    const mcpList = h('ul', { class: 'chat-tools-list' });
    const mcp = data?.mcp || [];
    if (!data) mcpList.appendChild(h('li', { class: 'chat-tools-empty' }, 'Loading…'));
    else if (!mcp.length) mcpList.appendChild(h('li', { class: 'chat-tools-empty' }, 'No MCP servers configured.'));
    for (const m of mcp) mcpList.appendChild(mcpRow(m, !!summary?.checking));

    const skills = data?.skills || [];
    const skillList = skillGroups(skills, !!data);

    lists.replaceChildren(...[
      h(
        'div',
        { class: 'chat-tools-head' },
        h('h2', { class: 'chat-tools-heading' }, 'Tools'),
        state.account
          ? h('span', { class: 'chat-tools-tag', title: state.account.label || '' }, `${isClaude() ? 'Claude Code' : 'Cursor'}${state.account.label ? ` · ${state.account.label}` : ''}`)
          : null,
        h('span', { class: 'chat-tools-meta muted-text' }, checkedText(summary)),
        h('button', { type: 'button', class: 'btn small', disabled: !!summary?.checking, onclick: () => void checkNow() }, 'Check now'),
      ),
      state.error ? h('div', { class: 'chat-tools-error' }, state.error) : null,
      brokenAuthBanner(summary?.brokenAuthFiles),
      h('h3', { class: 'chat-tools-section' }, `MCP servers (${mcp.length})`),
      h(
        'p',
        { class: 'chat-tools-hint muted-text' },
        isClaude()
          ? 'Status is what Claude Code reports for this account (claude mcp list). Checked servers are loaded by the agent; unchecked servers are not checked and not loaded. A server that needs authentication is signed in from the Plugins page: Configure, then choose this Claude account.'
          : 'Checked servers are approved and loaded by the agent. Unchecked servers are not approved, not checked and not loaded. If an MCP OAuth login fails, first check for a corrupt ~/.cursor/projects/<project>/mcp-auth.json (a warning appears above); delete it and log in again.',
      ),
      mcpList,
      h(
        'div',
        { class: 'chat-tools-section-head' },
        h('h3', { class: 'chat-tools-section' }, `Skills (${skills.length})`),
        h('button', { type: 'button', class: 'btn small', onclick: () => fileInput.click() }, 'Upload file'),
        h('button', { type: 'button', class: 'btn small', onclick: () => openEditor({}) }, 'New skill'),
      ),
      skillList,
    ].filter(Boolean));
  }

  /** The list part is rebuilt on every poll; the editor only when asked, so typing is never interrupted. */
  function render(opts) {
    if (!state.open) return;
    const fresh = ensureSkeleton();
    renderLists();
    if (fresh || opts?.editor) renderEditor();
  }

  // ───────────────────────── wiring ─────────────────────────

  toggle.addEventListener('click', () => setOpen(!state.open));
  // Picking a session or starting a chat returns to the normal view.
  $('chat-thread-list')?.addEventListener('click', () => setOpen(false), true);
  $('chat-new')?.addEventListener('click', () => setOpen(false), true);
  $('chat-active-filter')?.addEventListener('click', () => setOpen(false), true);
  $('chat-source-filter')?.addEventListener('click', () => setOpen(false), true);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void refresh();
  });

  void refresh();
})();
