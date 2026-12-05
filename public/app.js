(() => {
  'use strict';

  const $ = id => document.getElementById(id);

  const state = {
    paused: false,
    autoscroll: true,
    statusTimer: null,
    logTimer: null,
    logIntervalMs: 3000,
    logIntervalApplyTimer: null,
    statsTimer: null,
    cursorAccountTimer: null,
    lastStatusOk: true,
    agentAuthenticated: false,
    loginPollTimer: null,
    loginSessionId: null,
    dashboardPolling: false,
    appsData: null,
    appsQuery: '',
    appsPage: 0,
  };

  const APPS_PAGE_SIZE = 5;

  function fmtTokens(n) {
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
    if (n >= 10_000) return `${Math.round(n / 1000)}k`;
    return String(n);
  }

  function fmtUsd(amount) {
    if (amount < 0.01) return '< $0.01';
    if (amount < 1) return `$${amount.toFixed(3)}`;
    return `$${amount.toFixed(2)}`;
  }

  function fmtDuration(seconds) {
    if (seconds < 60) return `${seconds}s`;
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    return `${h}h ${m}m`;
  }

  function el(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') node.className = v;
      else if (k === 'html') node.innerHTML = v;
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v);
    }
    for (const c of children) {
      if (c == null) continue;
      node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    }
    return node;
  }

  function toast(message, kind = 'ok', ttl = 3500) {
    const t = el('div', { class: `toast ${kind}` }, message);
    $('toasts').appendChild(t);
    setTimeout(() => {
      t.style.transition = 'opacity 0.2s';
      t.style.opacity = '0';
      setTimeout(() => t.remove(), 200);
    }, ttl);
  }

  function popup({ title, message, okText = 'OK', cancelText = null, danger = false }) {
    return new Promise(resolve => {
      const overlay = el('div', { class: 'popup-overlay' });
      const card = el('div', { class: 'popup-card' });
      const head = el('div', { class: 'popup-head' }, title);
      const body = el('div', { class: 'popup-body' }, message);
      const actions = el('div', { class: 'popup-actions' });
      const okBtn = el('button', { class: `btn small ${danger ? 'danger' : 'primary'}` }, okText);
      let cancelBtn = null;

      function finish(value) {
        document.removeEventListener('keydown', onKeyDown);
        overlay.remove();
        resolve(value);
      }

      function onKeyDown(e) {
        if (e.key === 'Escape') finish(false);
      }

      if (cancelText) {
        cancelBtn = el('button', { class: 'btn small' }, cancelText);
        cancelBtn.addEventListener('click', () => finish(false));
        actions.appendChild(cancelBtn);
      }
      okBtn.addEventListener('click', () => finish(true));
      actions.appendChild(okBtn);

      overlay.addEventListener('click', e => {
        if (e.target === overlay && cancelText) finish(false);
      });
      document.addEventListener('keydown', onKeyDown);

      card.appendChild(head);
      card.appendChild(body);
      card.appendChild(actions);
      overlay.appendChild(card);
      document.body.appendChild(overlay);

      setTimeout(() => {
        if (cancelBtn) cancelBtn.focus();
        else okBtn.focus();
      }, 0);
    });
  }

  function confirmPopup(message, danger = false) {
    return popup({
      title: 'Please confirm',
      message,
      okText: 'Confirm',
      cancelText: 'Cancel',
      danger,
    });
  }

  function alertPopup(message) {
    return popup({
      title: 'Notice',
      message,
      okText: 'OK',
      cancelText: null,
      danger: false,
    });
  }

  async function fetchJSON(url, opts = {}) {
    const r = await fetch(
      typeof bridgePath === "function" ? bridgePath(url) : url,
      opts,
    );
    if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
    return r.json();
  }

  function renderStatus(s) {
    const dot = $('status-dot');
    const summary = $('status-summary');
    if (s.running) {
      dot.classList.remove('down');
      summary.textContent = `v${s.version} · PID ${s.pid} · :${s.port} · up ${fmtDuration(s.uptimeSeconds)}`;
    } else {
      dot.classList.add('down');
      summary.textContent = 'not running';
    }

    const launchdBadge = s.launchdLoaded
      ? el('span', { class: 'badge green' }, 'enabled')
      : el('span', { class: 'badge muted' }, 'disabled');

    const runBadge = s.running
      ? el('span', { class: 'badge green' }, 'running')
      : el('span', { class: 'badge red' }, 'down');

    const cursorKey = s.apiKeyConfigured
      ? el('span', { class: 'badge green' }, 'CURSOR_API_KEY set')
      : el('span', { class: 'badge yellow' }, 'no CURSOR_API_KEY');

    const bridgeKey = s.bridgeApiKeyRequired
      ? el('span', { class: 'badge yellow' }, 'LLM /v1 API key required')
      : el('span', { class: 'badge muted' }, 'no LLM API key gate');

    const kv = el('div', { class: 'kv' },
      el('div', { class: 'k' }, 'Process'), el('div', { class: 'v' }, runBadge, ' ', `PID ${s.pid ?? '—'}`),
      el('div', { class: 'k' }, 'Listening'), el('div', { class: 'v' }, `http://${s.host}:${s.port}`),
      el('div', { class: 'k' }, 'Uptime'), el('div', { class: 'v' }, fmtDuration(s.uptimeSeconds), el('span', { class: 'dim-text' }, `  (since ${new Date(s.startedAt).toLocaleString()})`)),
      el('div', { class: 'k' }, 'Autostart'), el('div', { class: 'v' }, launchdBadge, ' ', el('span', { class: 'dim-text mono' }, (s.plistPath || '').replace(/^.*\//, ''))),
      el('div', { class: 'k' }, 'Cursor auth'), el('div', { class: 'v' }, cursorKey),
      el('div', { class: 'k' }, 'LLM API key'), el('div', { class: 'v' }, bridgeKey),
      el('div', { class: 'k' }, 'Node'), el('div', { class: 'v' }, `${s.node} (${s.platform})`),
      el('div', { class: 'k' }, 'Package'), el('div', { class: 'v mono', style: 'font-size: 11px; word-break: break-all;' }, s.packageRoot),
      el('div', { class: 'k' }, 'Sessions log'), el('div', { class: 'v mono', style: 'font-size: 11px; word-break: break-all;' }, s.sessionsLogPath),
      el('div', { class: 'k' }, 'Service log'), el('div', { class: 'v mono', style: 'font-size: 11px; word-break: break-all;' }, s.serviceLog),
    );

    const publicBlock = [];
    if (s.publicOpenAiApiBase || s.publicCursorApiBase) {
      publicBlock.push(
        el('p', {
          class: 'muted-text',
          style: 'margin: 14px 0 8px; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em;',
        }, 'Public URLs'),
      );
      if (s.publicOpenAiApiBase) {
        publicBlock.push(
          el('div', { class: 'copy-row' },
            el('span', { class: 'label' }, 'OpenAI API'),
            el('code', {}, s.publicOpenAiApiBase),
          ),
          el('div', { class: 'copy-row' },
            el('span', { class: 'label' }, 'OpenAI chat completions'),
            el('code', {}, `${s.publicOpenAiApiBase}/chat/completions`),
          ),
        );
      }
      if (s.publicCursorApiBase) {
        publicBlock.push(
          el('div', { class: 'copy-row' },
            el('span', { class: 'label' }, 'Cursor API'),
            el('code', {}, `${s.publicCursorApiBase}/messages`),
          ),
        );
      }
    }

    const healthRow = el('div', { class: 'copy-row', style: 'margin-top: 10px;' },
      el('span', { class: 'label' }, 'Health (process)'),
      el('code', {}, `curl -s http://${s.host}:${s.port}/healthz`),
    );

    $('status-body').replaceChildren(kv, ...publicBlock, healthRow);
  }

  function dynamicStatusLabel(app) {
    if (app.desired === 'stopped') return 'dynamic · stopped';
    const state = app.online === false ? 'dynamic · offline' : 'dynamic · online';
    return app.managed === false ? `${state} · no launch command` : state;
  }

  async function controlApp(button) {
    const action = button.getAttribute('data-app-action');
    const name = button.getAttribute('data-app-name');
    if (!action || !name) return;
    if (action === 'export') {
      button.disabled = true;
      try {
        await downloadAppExport(name);
        toast(`Exported ${name}`, 'ok');
      } catch (e) {
        toast(`Export failed: ${e.message}`, 'err');
        await alertPopup(`Export failed: ${e.message}`);
      } finally {
        button.disabled = false;
      }
      return;
    }
    const kind = button.getAttribute('data-app-kind');
    const prompts = {
      stop: `Stop ${name}? It stays stopped until you restart it.`,
      delete: kind === 'static'
        ? `Delete ${name}? Its files will be removed from the apps directory.`
        : `Delete ${name}? Its process is stopped and its registration and installed files are removed.`,
      restart: `Restart ${name}?`,
    };
    if (prompts[action] && !(await confirmPopup(prompts[action], action !== 'restart'))) return;
    const method = action === 'delete' ? 'DELETE' : 'POST';
    const path = action === 'delete'
      ? `/api/apps/${encodeURIComponent(name)}`
      : `/api/apps/${encodeURIComponent(name)}/${action}`;
    button.disabled = true;
    try {
      const url = typeof bridgePath === 'function' ? bridgePath(path) : path;
      const res = await fetch(url, { method });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `${res.status} ${res.statusText}`);
      toast(`${action} ${name}`, 'ok');
      await refreshApps();
    } catch (e) {
      toast(`${action} failed: ${e.message}`, 'err');
      await alertPopup(`${action} failed: ${e.message}`);
    } finally {
      button.disabled = false;
    }
  }

  async function downloadAppExport(name) {
    const path = `/api/apps/${encodeURIComponent(name)}/export`;
    const url = typeof bridgePath === 'function' ? bridgePath(path) : path;
    const res = await fetch(url);
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || `${res.status} ${res.statusText}`);
    }
    const blob = await res.blob();
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = `${name}.zip`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1500);
  }

  async function deployAppFile(file) {
    const ok = await confirmPopup(
      `Deploy ${file.name}? An existing app with the same name is replaced. A static app is copied into place. A dynamic app is registered and the supervisor starts it.`,
    );
    if (!ok) return;
    const url = typeof bridgePath === 'function' ? bridgePath('/api/apps/deploy') : '/api/apps/deploy';
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/zip' },
      body: file,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `${res.status} ${res.statusText}`);
    const extra = data.kind === 'dynamic' ? '; the supervisor will start it' : '';
    toast(`Deployed ${data.name || file.name}${extra}`, 'ok');
    await refreshApps();
  }

  function appButton(app, action, label, extra = {}) {
    return el('button', {
      type: 'button',
      class: action === 'delete' ? 'btn small danger' : 'btn small',
      'data-app-action': action,
      'data-app-name': app.name,
      'data-app-kind': app.kind,
      ...extra,
    }, label);
  }

  function appActions(app) {
    const buttons = [appButton(app, 'export', 'Export')];
    if (app.kind === 'dynamic') {
      const unmanaged = app.managed === false;
      const noLaunch = { disabled: 'disabled', title: 'No launch command registered' };
      buttons.push(
        appButton(app, 'restart', 'Restart', unmanaged && app.desired !== 'stopped' ? noLaunch : {}),
        appButton(app, 'stop', 'Stop', unmanaged ? noLaunch : {}),
      );
    }
    buttons.push(appButton(app, 'delete', 'Delete'));
    return el('span', { style: 'display: inline-flex; gap: 6px; margin-left: 8px;' }, ...buttons);
  }

  function renderApps() {
    const body = $('apps-body');
    if (!body) return;
    const data = state.appsData;
    if (!data || !Array.isArray(data.apps)) {
      body.replaceChildren(el('div', { class: 'empty' }, 'No app data.'));
      return;
    }
    if (data.apps.length === 0) {
      body.replaceChildren(
        el('div', { class: 'empty' },
          'No apps yet. Deploy an app zip here, or post it to ',
          el('code', {}, 'POST /api/apps/deploy'),
          '.',
        ),
      );
      return;
    }
    const query = state.appsQuery.trim().toLowerCase();
    const matches = query
      ? data.apps.filter(app => app.name.toLowerCase().includes(query)
        || (app.title || '').toLowerCase().includes(query))
      : data.apps;
    const pages = Math.max(1, Math.ceil(matches.length / APPS_PAGE_SIZE));
    state.appsPage = Math.min(Math.max(state.appsPage, 0), pages - 1);
    const start = state.appsPage * APPS_PAGE_SIZE;
    const list = el('ul', { style: 'margin: 0; padding-left: 0; list-style: none; line-height: 1.8;' });
    for (const app of matches.slice(start, start + APPS_PAGE_SIZE)) {
      const link = el('a', { href: app.shortUrl || app.url, target: '_blank', rel: 'noopener' }, app.title || app.name);
      const kind = app.kind === 'dynamic' ? dynamicStatusLabel(app) : 'static';
      const meta = el(
        'span',
        { class: 'dim-text mono', style: 'font-size: 11px; margin-left: 6px;' },
        `${app.name} · ${kind} · ${app.shortUrl || app.url}`,
      );
      list.appendChild(el('li', {
        style: 'display: flex; flex-wrap: wrap; gap: 6px; align-items: center; justify-content: space-between;',
      }, el('span', {}, link, meta), appActions(app)));
    }
    const content = matches.length === 0
      ? el('div', { class: 'empty' }, `No app name matches "${state.appsQuery.trim()}".`)
      : list;
    const prev = el('button', { type: 'button', class: 'btn small', 'data-apps-page': 'prev' }, 'Prev');
    const next = el('button', { type: 'button', class: 'btn small', 'data-apps-page': 'next' }, 'Next');
    if (state.appsPage === 0) prev.disabled = true;
    if (state.appsPage >= pages - 1) next.disabled = true;
    const total = query ? `${matches.length} of ${data.apps.length} apps` : `${data.apps.length} apps`;
    const pager = el('div', { class: 'apps-pager muted-text' },
      prev,
      el('span', {}, `Page ${state.appsPage + 1} of ${pages} · ${total}`),
      next,
    );
    const dir = el('p', { class: 'muted-text mono', style: 'font-size: 11px; margin: 10px 0 0; word-break: break-all;' },
      data.appsDir || '',
    );
    body.replaceChildren(content, pager, dir);
  }

  async function patchConfig(patch) {
    try {
      const r = await fetch(
        typeof bridgePath === 'function' ? bridgePath('/api/config') : '/api/config',
        {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(patch),
        },
      );
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data.error || `${r.status} ${r.statusText}`);
      toast(`Applied ${data.changed.join(', ')} (next agent run)`, 'ok');
    } catch (e) {
      toast(e.message, 'err');
    }
    await refreshConfig();
  }

  // Dashboard row key -> live setting key (the preamble note's value is never sent to the browser).
  const CONFIG_ROW_SETTING = { contextExtraConfigured: 'contextExtra' };

  function configEditor(setting, v) {
    if (typeof v === 'boolean' && setting !== 'contextExtra') {
      const attrs = { type: 'checkbox', onchange: (ev) => patchConfig({ [setting]: ev.target.checked }) };
      if (v) attrs.checked = 'checked';
      return el('input', attrs);
    }
    if (setting === 'mode') {
      return el('select', { onchange: (ev) => patchConfig({ mode: ev.target.value }) },
        ...['agent', 'ask', 'plan'].map(m =>
          el('option', m === v ? { value: m, selected: 'selected' } : { value: m }, m)));
    }
    const isNum = setting === 'timeoutMs';
    const isNote = setting === 'contextExtra';
    return el('input', {
      type: isNum ? 'number' : 'text',
      class: 'config-input mono',
      value: isNote ? '' : String(v),
      placeholder: isNote
        ? (v ? 'set (hidden); type to replace, empty to clear' : 'optional note, max 400 chars')
        : '',
      onchange: (ev) => {
        const raw = ev.target.value;
        if (isNote && raw === '' && !v) return;
        patchConfig({ [setting]: isNum ? Number(raw) : raw });
      },
    });
  }

  function renderConfig(cfg) {
    const skip = new Set([
      'requiredKey',
      'appSegment',
      'mount',
      'publicBase',
      'externalPathname',
      'liveEditable',
      'overridden',
    ]);
    const editable = new Set(cfg.liveEditable || []);
    const overridden = new Set(cfg.overridden || []);
    const rows = Object.entries(cfg)
      .filter(([k]) => !skip.has(k))
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([k, v]) => {
        const setting = CONFIG_ROW_SETTING[k] || k;
        const live = editable.has(setting);
        const valueCell = live
          ? el('div', { style: 'display: flex; gap: 8px; align-items: center;' },
            configEditor(setting, v),
            overridden.has(setting)
              ? el('button', {
                type: 'button',
                class: 'btn small',
                title: 'Drop the dashboard override and use the startup (env) value',
                onclick: () => patchConfig({ [setting]: null }),
              }, 'Reset')
              : null,
          )
          : (typeof v === 'object' ? JSON.stringify(v) : String(v));
        return el('tr', {},
          el('td', { class: 'mono', style: 'font-size: 12px; color: var(--muted);' }, k),
          el('td', { class: 'model', style: 'font-size: 12px; word-break: break-word;' }, valueCell),
        );
      });
    const tbl = el('table', { class: 'mapping' },
      el('thead', {}, el('tr', {}, el('th', {}, 'Setting'), el('th', {}, 'Value'))),
      el('tbody', {}, ...rows),
    );
    const note = el('p', { class: 'muted-text', style: 'font-size: 11px; margin: 10px 0 0;' },
      'Editable settings apply to the next Cursor/Claude agent run without a restart and are saved to runtime-config.json next to the sessions log. Reset restores the startup value. Other settings need Restart.');
    $('config-body').replaceChildren(tbl, note);
  }

  function isManagedBridgeAccountDir(configDir) {
    const norm = String(configDir).replace(/\\/g, '/');
    const marker = '/.cursor-api-proxy/accounts/';
    const i = norm.lastIndexOf(marker);
    if (i < 0) return false;
    const rest = norm.slice(i + marker.length);
    return rest.length > 0 && !rest.includes('/');
  }

  function renderCursorAccount(data) {
    const summary = $('cursor-account-summary');
    const body = $('cursor-account-body');
    if (!data || !Array.isArray(data.accounts)) {
      summary.textContent = '';
      body.replaceChildren(el('div', { class: 'empty' }, 'No account data.'));
      return;
    }

    const fetched = data.fetchedAt ? new Date(data.fetchedAt).toLocaleString() : '';
    summary.textContent = fetched ? `updated ${fetched}` : '';

    const configuredAccounts = data.accounts.filter(
      a => a && a.configDir && a.name !== '(none)',
    );
    const canDeleteAny = configuredAccounts.length > 1;

    const blocks = data.accounts.map(acc => {
      const headBits = [acc.provider === 'claude' ? `✳ ${acc.name}` : acc.name];
      if (acc.email) headBits.push(acc.email);
      else if (acc.provider === 'claude' && acc.displayName) headBits.push(acc.displayName);
      const canRemove =
        canDeleteAny &&
        acc.configDir &&
        acc.name !== '(none)' &&
        isManagedBridgeAccountDir(acc.configDir);
      const removeBtn = canRemove
        ? el('button', {
          type: 'button',
          class: 'btn small danger',
          title: 'Remove this account from the bridge',
          onclick: () => void removeCursorAccount(acc),
        }, 'Remove')
        : null;
      const settingsBtn = acc.provider === 'claude' && acc.configDir
        ? el('button', {
          type: 'button',
          class: 'btn small',
          title: 'Edit this Claude Code account',
          onclick: () => void openClaudeSettingsDialog(acc),
        }, 'Settings')
        : null;
      const canToggleDisabled = acc.configDir && acc.name !== '(none)';
      const disabledToggle = canToggleDisabled
        ? el('label', {
          class: 'muted-text',
          style: 'display: inline-flex; align-items: center; gap: 4px; font-size: 12px; cursor: pointer;',
          title: 'Disabled accounts are hidden from the Chat account switcher and skipped by the API account pool',
        },
        el('input', {
          type: 'checkbox',
          ...(acc.disabled ? { checked: '' } : {}),
          onchange: (e) => void setCursorAccountDisabled(acc, e.target.checked, e.target),
        }),
        'Disabled')
        : null;
      if (acc.disabled) headBits.push('(disabled)');
      const limit = Number(acc.concurrencyLimit) || 0;
      const concurrencyInput = canToggleDisabled
        ? el('label', {
          class: 'muted-text',
          style: 'display: inline-flex; align-items: center; gap: 4px; font-size: 12px;',
          title: 'Max concurrent API/web requests on this account (0 = unlimited). When full, API requests skip it (429 if every account is full) and web chat waits in a queue.',
        },
        `Running ${acc.activeRequests || 0}${limit ? `/${limit}` : ''}${acc.queuedRequests ? ` · ${acc.queuedRequests} queued` : ''} · Max`,
        el('input', {
          type: 'number',
          min: '0',
          step: '1',
          value: String(limit),
          style: 'width: 56px;',
          onchange: (e) => void setCursorAccountConcurrency(acc, e.target.value, e.target),
        }))
        : null;
      const head = el('div', {
        style: 'display: flex; justify-content: space-between; align-items: flex-start; gap: 10px; margin-bottom: 6px;',
      },
        el('div', { style: 'font-weight: 600;' }, headBits.join(' · ')),
        el('div', { style: 'display: flex; align-items: center; gap: 10px; flex-wrap: wrap; justify-content: flex-end;' }, concurrencyInput, disabledToggle, settingsBtn, removeBtn),
      );

      if (acc.error) {
        return el('div', { style: 'margin-bottom: 16px;' }, head,
          el('div', { class: 'muted-text', style: 'font-size: 12px;' }, acc.error),
        );
      }

      const planLine = acc.planDescription
        ? el('div', { class: 'muted-text', style: 'font-size: 12px; margin-bottom: 8px;' }, acc.planDescription)
        : null;

      const sub = acc.subscription;
      const subUsd = sub && sub.monthlyListPriceUsd != null && !sub.isTeamMember
        ? fmtUsd(sub.monthlyListPriceUsd) + (sub.isYearlyPlan ? '/mo (yearly plan)' : '/mo list')
        : sub && sub.isTeamMember ? 'Team (billed separately)' : null;

      const kv = el('div', { class: 'kv', style: 'margin-bottom: 10px;' });
      if (subUsd) {
        kv.append(el('div', { class: 'k' }, 'Subscription'), el('div', { class: 'v' }, subUsd));
      }
      if (sub && sub.subscriptionStatus) {
        kv.append(el('div', { class: 'k' }, 'Status'), el('div', { class: 'v mono' }, sub.subscriptionStatus));
      }
      const b = acc.billed;
      const periodIso = (b && b.startDate) || (acc.usage && acc.usage.startOfMonth);
      if (periodIso) {
        kv.append(
          el('div', { class: 'k' }, 'Period from'),
          el('div', { class: 'v' }, new Date(periodIso).toLocaleDateString()),
        );
      }
      if (b) {
        kv.append(
          el('div', { class: 'k' }, 'Account tokens'),
          el('div', { class: 'v mono', title: 'input + output + cache write + cache read' }, fmtTokens(b.totalTokens)),
          el('div', { class: 'k' }, 'Input / Output'),
          el('div', { class: 'v mono' }, `${fmtTokens(b.inputTokens)} / ${fmtTokens(b.outputTokens)}`),
          el('div', { class: 'k' }, 'Cache write / read'),
          el('div', { class: 'v mono' }, `${fmtTokens(b.cacheWriteTokens)} / ${fmtTokens(b.cacheReadTokens)}`),
          el('div', { class: 'k' }, 'Charged this period'),
          el('div', { class: 'v' }, fmtUsd(b.costUsd)),
        );
      } else if (acc.usage) {
        kv.append(
          el('div', { class: 'k' }, 'Account tokens'),
          el('div', { class: 'v mono' }, fmtTokens(acc.usage.totalTokens)),
          el('div', { class: 'k' }, 'Requests'),
          el('div', { class: 'v mono' }, String(acc.usage.totalRequests)),
        );
      }

      const children = [head];
      if (planLine) children.push(planLine);
      if (kv.childNodes.length) children.push(kv);

      if (b && b.byModel.length) {
        const models = b.byModel.slice(0, 8);
        const max = Math.max(...models.map(m => m.totalTokens), 1);
        for (const m of models) {
          children.push(el('div', { class: 'stat-row' },
            el('div', { class: 'mono', style: 'font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;' }, m.model),
            el('div', { class: 'bar bar-OTHER' }, el('div', { style: `width: ${Math.round((m.totalTokens / max) * 100)}%` })),
            el('div', {
              class: 'count',
              title: `in ${fmtTokens(m.inputTokens)} · out ${fmtTokens(m.outputTokens)} · cache w ${fmtTokens(m.cacheWriteTokens)} · cache r ${fmtTokens(m.cacheReadTokens)}`,
            }, `${fmtTokens(m.totalTokens)} · ${fmtUsd(m.costUsd)}`),
          ));
        }
      }

      if (acc.usage && acc.usage.pools.some(p => p.numRequests > 0 || p.maxRequestUsage)) {
        const pools = acc.usage.pools.slice(0, 8);
        const maxReq = Math.max(...pools.map(p => p.maxRequestUsage || p.numRequests || 1), 1);
        for (const p of pools) {
          const denom = p.maxRequestUsage && p.maxRequestUsage > 0 ? p.maxRequestUsage : maxReq;
          const pct = Math.round((p.numRequests / denom) * 100);
          children.push(el('div', { class: 'stat-row' },
            el('div', { class: 'mono', style: 'font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;' }, p.label),
            el('div', { class: 'bar bar-OTHER' }, el('div', { style: `width: ${Math.min(100, pct)}%` })),
            el('div', { class: 'count', title: `${fmtTokens(p.numTokens)} tokens` },
              p.maxRequestUsage != null && p.maxRequestUsage > 0
                ? `${p.numRequests}/${p.maxRequestUsage}`
                : `${p.numRequests} req`,
            ),
          ));
        }
      }

      return el('div', { style: 'margin-bottom: 16px;' }, ...children);
    });

    body.replaceChildren(...blocks);
  }

  function renderUsage(usage, windowHours) {
    const summary = $('usage-summary');
    if (!usage || usage.requestCount === 0) {
      summary.textContent = `no LLM completions in ${windowHours}h window`;
      $('usage-body').replaceChildren(
        el('div', { class: 'empty' }, 'No token usage recorded yet. Successful chat/completion/message/responses calls are logged as USAGE lines in the sessions log.'),
      );
      return;
    }

    summary.textContent =
      `${fmtTokens(usage.totalTokens)} tokens · ${fmtUsd(usage.estimatedCostUsd)} est. · ${usage.requestCount} completions (${windowHours}h)`;

    const totals = el('div', { class: 'kv', style: 'margin-bottom: 12px;' },
      el('div', { class: 'k' }, 'Input'), el('div', { class: 'v mono' }, fmtTokens(usage.promptTokens)),
      el('div', { class: 'k' }, 'Output'), el('div', { class: 'v mono' }, fmtTokens(usage.completionTokens)),
      el('div', { class: 'k' }, 'Total'), el('div', { class: 'v mono' }, fmtTokens(usage.totalTokens)),
      el('div', { class: 'k' }, 'Est. cost'), el('div', { class: 'v' }, fmtUsd(usage.estimatedCostUsd)),
    );

    const models = Object.entries(usage.byModel)
      .sort((a, b) => b[1].totalTokens - a[1].totalTokens)
      .slice(0, 8);
    const max = Math.max(...models.map(([, m]) => m.totalTokens), 1);
    const rows = models.map(([name, m]) => el('div', { class: 'stat-row' },
      el('div', { class: 'mono', style: 'font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;' }, name),
      el('div', { class: 'bar bar-OTHER' }, el('div', { style: `width: ${Math.round((m.totalTokens / max) * 100)}%` })),
      el('div', { class: 'count', title: `${m.requestCount} requests` }, `${fmtTokens(m.totalTokens)} · ${fmtUsd(m.estimatedCostUsd)}`),
    ));

    $('usage-body').replaceChildren(totals, el('div', { class: 'muted-text', style: 'font-size: 11px; margin-bottom: 8px;' }, 'By model'), ...rows);
  }

  function renderStats(stats) {
    $('stats-total').textContent = stats.total > 0
      ? `${stats.total} requests · ${stats.errors} errors (${stats.windowHours}h window)`
      : 'no requests in window';

    renderUsage(stats.usage, stats.windowHours);

    if (stats.total === 0) {
      $('stats-body').replaceChildren(el('div', { class: 'empty' }, 'No lines matched in the sessions log for this window.'));
      $('recent-body').replaceChildren(el('div', { class: 'empty' }, 'No requests yet.'));
      return;
    }

    const paths = Object.entries(stats.byPath).sort((a, b) => b[1] - a[1]).slice(0, 8);
    const max = Math.max(...paths.map(([, n]) => n));
    const rows = paths.map(([p, n]) => el('div', { class: 'stat-row' },
      el('div', { class: 'mono', style: 'font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;' }, p),
      el('div', { class: 'bar bar-OTHER' }, el('div', { style: `width: ${max ? Math.round((n / max) * 100) : 0}%` })),
      el('div', { class: 'count' }, String(n)),
    ));
    $('stats-body').replaceChildren(...rows);

    const recentTbl = el('table', { class: 'mapping' },
      el('thead', {}, el('tr', {},
        el('th', {}, 'When'),
        el('th', {}, 'Method'),
        el('th', {}, 'Path'),
        el('th', {}, 'Status'),
      )),
      el('tbody', {}, ...stats.recent.slice(0, 14).map(r => el('tr', {},
        el('td', { class: 'mono', style: 'font-size: 11px;' }, new Date(r.ts).toLocaleTimeString()),
        el('td', { class: 'mono', style: 'font-size: 12px;' }, r.method),
        el('td', { class: 'mono', style: 'font-size: 11px;' }, r.pathname),
        el('td', {}, el('span', { class: r.status >= 400 ? 'badge yellow' : 'badge green' }, String(r.status))),
      ))),
    );
    $('recent-body').replaceChildren(recentTbl);
  }

  function formatLogLine(line) {
    const m = line.match(/^(\S+Z)\s+(.+)$/);
    let tsPart = '';
    let rest = line;
    if (m) {
      tsPart = m[1];
      rest = m[2];
    }
    const wrap = el('div', { class: 'log-line' });
    if (tsPart) {
      const d = new Date(tsPart);
      wrap.appendChild(el('span', { class: 'ts' }, d.toLocaleTimeString() + ' '));
    }
    if (rest.startsWith('USAGE ')) {
      wrap.appendChild(el('span', { class: 'ok' }, rest));
    } else if (rest.includes(' ERROR ')) {
      wrap.appendChild(el('span', { class: 'err' }, rest));
    } else if (/\s(5\d\d)\s*$/.test(rest) || /\s(4\d\d)\s*$/.test(rest)) {
      wrap.appendChild(el('span', { class: 'req' }, rest));
    } else if (/listening on/.test(rest)) {
      wrap.appendChild(el('span', { class: 'ok' }, rest));
    } else {
      wrap.appendChild(document.createTextNode(rest));
    }
    return wrap;
  }

  function renderLog(lines) {
    const viewer = $('log-viewer');
    if (!lines.length) {
      viewer.replaceChildren(el('div', { class: 'empty' }, 'Log is empty.'));
      return;
    }
    viewer.replaceChildren(...lines.map(formatLogLine));
    if (state.autoscroll) viewer.scrollTop = viewer.scrollHeight;
  }

  function restartLogPolling() {
    if (state.logTimer) clearInterval(state.logTimer);
    state.logTimer = setInterval(refreshLog, state.logIntervalMs);
  }

  function applyLogIntervalFromInput() {
    const raw = $('log-interval-input').value.trim();
    const seconds = Number(raw);
    if (!Number.isFinite(seconds) || seconds <= 0) {
      $('log-interval-input').value = String(state.logIntervalMs / 1000);
      toast('Invalid interval. Use a number in seconds.', 'err');
      return;
    }
    const nextMs = Math.max(500, Math.round(seconds * 1000));
    if (nextMs === state.logIntervalMs) return;
    state.logIntervalMs = nextMs;
    restartLogPolling();
  }

  async function refreshStatus() {
    try {
      const s = await fetchJSON('/api/status');
      renderStatus(s);
      state.lastStatusOk = true;
    } catch (e) {
      $('status-dot').classList.add('down');
      $('status-summary').textContent = 'unreachable';
      if (state.lastStatusOk) toast(`Status request failed: ${e.message}`, 'err');
      state.lastStatusOk = false;
    }
  }

  async function refreshApps() {
    try {
      state.appsData = await fetchJSON('/api/apps');
      renderApps();
    } catch (e) {
      const body = $('apps-body');
      if (body) body.replaceChildren(el('div', { class: 'empty' }, `Error: ${e.message}`));
    }
  }

  async function refreshConfig() {
    try {
      const cfg = await fetchJSON('/api/config');
      renderConfig(cfg);
    } catch (e) {
      $('config-body').replaceChildren(el('div', { class: 'empty' }, `Error: ${e.message}`));
    }
  }

  async function refreshStats() {
    try {
      const stats = await fetchJSON('/api/stats?hours=24');
      renderStats(stats);
    } catch (e) {
      $('usage-summary').textContent = '';
      $('usage-body').replaceChildren(el('div', { class: 'empty' }, `Error: ${e.message}`));
      $('stats-body').replaceChildren(el('div', { class: 'empty' }, `Error: ${e.message}`));
    }
  }

  async function refreshCursorAccount() {
    try {
      const data = await fetchJSON('/api/cursor-account');
      renderCursorAccount(data);
    } catch (e) {
      $('cursor-account-summary').textContent = '';
      $('cursor-account-body').replaceChildren(el('div', { class: 'empty' }, `Error: ${e.message}`));
    }
  }

  async function setCursorAccountDisabled(acc, disabled, input) {
    try {
      const r = await fetch(
        typeof bridgePath === 'function' ? bridgePath('/api/cursor-account/disabled') : '/api/cursor-account/disabled',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ configDir: acc.configDir, disabled }),
        },
      );
      if (!r.ok) {
        const data = await r.json().catch(() => ({}));
        throw new Error(data.error || `${r.status} ${r.statusText}`);
      }
      toast(disabled ? 'Account disabled' : 'Account enabled', 'ok');
    } catch (e) {
      if (input) input.checked = !disabled;
      toast(`Update failed: ${e.message}`, 'err');
    }
    await refreshCursorAccount();
  }

  async function setCursorAccountConcurrency(acc, rawValue, input) {
    const limit = Number(rawValue);
    if (!Number.isInteger(limit) || limit < 0) {
      toast('Max concurrent must be a whole number (0 = unlimited)', 'err');
      if (input) input.value = String(Number(acc.concurrencyLimit) || 0);
      return;
    }
    try {
      const r = await fetch(
        typeof bridgePath === 'function' ? bridgePath('/api/cursor-account/concurrency') : '/api/cursor-account/concurrency',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ configDir: acc.configDir, limit }),
        },
      );
      if (!r.ok) {
        const data = await r.json().catch(() => ({}));
        throw new Error(data.error || `${r.status} ${r.statusText}`);
      }
      toast(limit ? `Max concurrent set to ${limit}` : 'Concurrency unlimited', 'ok');
    } catch (e) {
      if (input) input.value = String(Number(acc.concurrencyLimit) || 0);
      toast(`Update failed: ${e.message}`, 'err');
    }
    await refreshCursorAccount();
  }

  async function removeCursorAccount(acc) {
    const label = acc.email || acc.displayName || acc.name || 'this account';
    const msg = `Remove ${label}? Local login data under this bridge will be deleted.`;
    if (!(await confirmPopup(msg, true))) return;
    try {
      await fetchJSON('/api/cursor-account', {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ configDir: acc.configDir }),
      });
      toast('Account removed', 'ok');
      await refreshCursorAccount();
      await refreshStatus();
    } catch (e) {
      toast(`Remove failed: ${e.message}`, 'err');
    }
  }

  async function refreshLog() {
    if (state.paused) return;
    try {
      const data = await fetchJSON('/api/log?lines=80');
      renderLog(data.lines);
    } catch (e) {
      $('log-viewer').replaceChildren(el('div', { class: 'empty' }, `Error: ${e.message}`));
    }
  }

  async function doControl(action) {
    const confirmMsg = {
      stop: 'Stop the proxy? Clients will fail until you restart.',
      restart: 'Restart the proxy? The dashboard will briefly disconnect.',
      enable: null,
      disable: null,
    };
    const msg = confirmMsg[action];
    if (msg && !(await confirmPopup(msg, action === 'stop'))) return;

    try {
      const r = await fetchJSON('/api/control', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      toast(`Scheduled: cursor-api-proxy ${r.action}`, 'ok');
      if (action === 'restart' || action === 'stop') {
        toast('Reconnecting…', 'warn', 6000);
        setTimeout(() => refreshAll(), 1500);
        setTimeout(() => refreshAll(), 3500);
        setTimeout(() => refreshAll(), 5500);
      } else {
        setTimeout(() => refreshAll(), 800);
      }
    } catch (e) {
      toast(`Action failed: ${e.message}`, 'err');
      await alertPopup(`Action failed: ${e.message}`);
    }
  }

  function refreshAll() {
    refreshStatus();
    refreshConfig();
    refreshApps();
    refreshStats();
    refreshCursorAccount();
    refreshLog();
  }

  function showDashboardMain() {
    $('login-gate').classList.add('hidden');
    $('login-gate').setAttribute('aria-hidden', 'true');
    $('dashboard-main').classList.remove('hidden');
  }

  function showLoginGate(message) {
    $('dashboard-main').classList.add('hidden');
    $('login-gate').classList.remove('hidden');
    $('login-gate').setAttribute('aria-hidden', 'false');
    const err = $('login-gate-error');
    if (err) err.textContent = message || '';
  }

  function startDashboardPolling() {
    if (state.dashboardPolling) return;
    state.dashboardPolling = true;
    refreshAll();
    state.statusTimer = setInterval(refreshStatus, 5000);
    restartLogPolling();
    state.statsTimer = setInterval(refreshStats, 15000);
    state.cursorAccountTimer = setInterval(refreshCursorAccount, 60000);
  }

  function stopLoginPoll() {
    if (state.loginPollTimer) {
      clearInterval(state.loginPollTimer);
      state.loginPollTimer = null;
    }
    state.loginSessionId = null;
  }

  function showAgentOAuthDialog(session) {
    const url = session.loginUrl || '';
    $('agent-oauth-hint').textContent =
      'Open the link below and sign in with your Cursor account. This tab will unlock when login completes.';
    const wrap = $('agent-oauth-url-wrap');
    if (url) {
      wrap.style.display = 'block';
      const link = $('agent-oauth-url-link');
      link.href = url;
      link.textContent = url;
      $('agent-oauth-open').onclick = () => window.open(url, '_blank', 'noopener');
      $('agent-oauth-copy').onclick = async () => {
        try {
          await navigator.clipboard.writeText(url);
          toast('Login URL copied', 'ok');
        } catch {
          toast('Could not copy URL', 'err');
        }
      };
    } else {
      wrap.style.display = 'none';
    }
    $('agent-oauth-wait').textContent = 'Waiting for Cursor to confirm sign-in…';
    $('agent-oauth-dialog').showModal();
    if (url) {
      try {
        window.open(url, '_blank', 'noopener');
      } catch {
        /* popup blocked — user can use Open link in the dialog */
      }
    }
  }

  function onAgentLoginTerminal(session) {
    stopLoginPoll();
    $('agent-oauth-dialog').close();
    if (session.status === 'success') {
      state.agentAuthenticated = true;
      showDashboardMain();
      toast(session.email ? `Signed in as ${session.email}` : 'Cursor sign-in complete', 'ok', 5000);
      refreshCursorAccount();
      if (!session.email) {
        toast('Restart the proxy to pick up the new account pool if requests still fail.', 'warn', 8000);
      }
      startDashboardPolling();
      return;
    }
    const msg = session.error || `Login ${session.status}`;
    $('login-gate-error').textContent = msg;
    toast(msg, 'err');
  }

  function pollAgentLoginSession(sessionId) {
    stopLoginPoll();
    state.loginSessionId = sessionId;
    state.loginPollTimer = setInterval(async () => {
      try {
        const session = await fetchJSON(
          `/api/agent-login/status?session=${encodeURIComponent(sessionId)}`,
        );
        if (session.status === 'success' || session.status === 'failed' || session.status === 'cancelled') {
          onAgentLoginTerminal(session);
        }
      } catch (e) {
        if (String(e.message).startsWith('404')) {
          onAgentLoginTerminal({
            status: 'failed',
            error: 'Login session ended (reload the dashboard and try again)',
          });
        } else {
          onAgentLoginTerminal({ status: 'failed', error: e.message || 'Login status check failed' });
        }
      }
    }, 2000);
  }

  async function beginAddCursorAccount() {
    const suggested = `account-${Date.now().toString().slice(-4)}`;
    const raw = window.prompt(
      'Account folder name (letters, numbers, dots, dashes). Cancel to abort.',
      suggested,
    );
    if (raw === null) return;
    await beginAgentOAuthLogin(raw.trim() || undefined);
  }

  async function beginAgentOAuthLogin(accountName) {
    $('login-gate-error').textContent = '';
    const addBtn = $('cursor-account-add-btn');
    if (addBtn) addBtn.disabled = true;
    $('agent-login-btn').disabled = true;
    try {
      const body = accountName ? { accountName } : {};
      const session = await fetchJSON('/api/agent-login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      showAgentOAuthDialog(session);
      pollAgentLoginSession(session.sessionId);
    } catch (e) {
      $('login-gate-error').textContent = e.message;
      toast(`Could not start login: ${e.message}`, 'err');
    } finally {
      $('agent-login-btn').disabled = false;
      const addBtn = $('cursor-account-add-btn');
      if (addBtn) addBtn.disabled = false;
    }
  }


  // ── Claude Code account form ──────────────────────────────────────────
  const CLAUDE_FIELD_LABELS = {
    ANTHROPIC_API_KEY: 'API key',
    ANTHROPIC_BASE_URL: 'Base URL',
    CLAUDE_CODE_OAUTH_TOKEN: 'Subscription token',
    ANTHROPIC_AUTH_TOKEN: 'Auth token',
    ANTHROPIC_CUSTOM_HEADERS: 'Custom headers (one per line)',
    AWS_REGION: 'AWS region',
    AWS_ACCESS_KEY_ID: 'AWS access key ID',
    AWS_SECRET_ACCESS_KEY: 'AWS secret access key',
    AWS_SESSION_TOKEN: 'AWS session token',
    AWS_PROFILE: 'AWS profile',
    AWS_BEARER_TOKEN_BEDROCK: 'Bedrock bearer token',
    ANTHROPIC_BEDROCK_BASE_URL: 'Bedrock base URL',
    CLOUD_ML_REGION: 'Cloud region',
    ANTHROPIC_VERTEX_PROJECT_ID: 'Vertex project ID',
    GOOGLE_APPLICATION_CREDENTIALS: 'Credentials file path',
    ANTHROPIC_VERTEX_BASE_URL: 'Vertex base URL',
  };
  const CLAUDE_MULTILINE = new Set(['ANTHROPIC_CUSTOM_HEADERS']);
  const CLAUDE_STEPS = [
    ['install', 'Install Claude Code runtime'],
    ['verify', 'Verify credentials'],
    ['register', 'Add account'],
  ];

  const claude = {
    options: null,
    values: {},
    pollTimer: null,
    onSuccess: null,
    lastSession: null,
    /** Settings of the account being edited; null while adding one. */
    edit: null,
    addNote: null,
  };

  async function claudeApi(url, opts) {
    const r = await fetch(typeof bridgePath === 'function' ? bridgePath(url) : url, opts);
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      const err = new Error(data.error || `${r.status} ${r.statusText}`);
      err.status = r.status;
      throw err;
    }
    return data;
  }

  function claudeProfile() {
    const id = $('claude-profile').value;
    return claude.options.profiles.find(p => p.id === id);
  }

  function claudeField(key, required) {
    const secret = claude.options.secretKeys.includes(key);
    const id = `claude-env-${key}`;
    const control = CLAUDE_MULTILINE.has(key)
      ? el('textarea', { id, 'data-env': key, spellcheck: 'false', autocomplete: 'off' })
      : el('input', {
        id,
        'data-env': key,
        type: secret ? 'password' : 'text',
        autocomplete: secret ? 'new-password' : 'off',
        spellcheck: 'false',
      });
    control.value = claude.values[key] || '';
    control.addEventListener('input', () => { claude.values[key] = control.value; });
    const edit = claude.edit;
    const masked = edit && secret ? edit.masked[key] : '';
    if (masked) control.placeholder = `Leave blank to keep (${masked})`;
    const clearBox = masked && !required
      ? el('label', {
        class: 'muted-text claude-hint',
        style: 'display: inline-flex; align-items: center; gap: 4px; cursor: pointer;',
      },
      el('input', {
        type: 'checkbox',
        onchange: (e) => {
          if (e.target.checked) edit.clear.add(key);
          else edit.clear.delete(key);
          control.disabled = e.target.checked;
        },
      }),
      'Clear saved value')
      : null;
    return el('div', { class: 'claude-field' },
      el('label', { for: id },
        (CLAUDE_FIELD_LABELS[key] || key) + (required ? ' *' : ''),
        el('span', { class: 'mono' }, key)),
      control,
      clearBox,
    );
  }

  function renderClaudeFields() {
    const profile = claudeProfile();
    $('claude-profile-hint').textContent = profile.hint;
    $('claude-fields').replaceChildren(
      ...profile.required.map(k => claudeField(k, true)),
      ...profile.optional.map(k => claudeField(k, false)),
    );
  }

  function renderClaudeForm() {
    const o = claude.options;
    const edit = claude.edit;
    const select = $('claude-profile');
    const profiles = edit ? o.profiles.filter(p => p.id === edit.profile) : o.profiles;
    select.replaceChildren(...profiles.map(p => el('option', { value: p.id }, p.label)));
    select.disabled = Boolean(edit);
    if (!claude.values.__profile) claude.values.__profile = profiles[0].id;
    select.value = claude.values.__profile;
    $('claude-advanced-fields').replaceChildren(...o.advanced.map(k => claudeField(k, false)));
    $('claude-account-form').querySelector('.claude-advanced').open =
      Boolean(edit) && o.advanced.some(k => edit.values[k] || edit.masked[k]);
    renderClaudeFields();
    $('claude-name').placeholder = o.suggestedName;
    $('claude-name').readOnly = Boolean(edit);
    $('claude-name-hint').classList.toggle('hidden', Boolean(edit));
    $('claude-runtime-note').classList.toggle('hidden', Boolean(edit));
    $('claude-runtime-note').textContent = o.runtime.installed
      ? `Claude Code runtime ${o.runtime.version} is already installed.`
      : `First use downloads the Claude Code runtime ${o.runtime.version} (about 470 MB) into ~/.cursor-api-proxy/runtimes/claude/. This takes a minute or two.`;
    $('claude-dialog-title').textContent = edit ? `Claude Code account settings · ${edit.name}` : 'Add Claude Code account';
    $('claude-submit').textContent = edit ? 'Save' : 'Add account';
    if (claude.addNote == null) claude.addNote = $('claude-verify-note').textContent;
    $('claude-verify-note').textContent = edit
      ? 'The sign-in method cannot be changed. Leave a credential blank to keep the saved value. Changing a sign-in setting sends one short test message to Claude first, and nothing is saved if it fails. Changes apply to the next run.'
      : claude.addNote;
  }

  function showClaudeView(view) {
    $('claude-account-form').classList.toggle('hidden', view !== 'form');
    $('claude-progress').classList.toggle('hidden', view !== 'progress');
  }

  function stopClaudePoll() {
    if (claude.pollTimer) clearInterval(claude.pollTimer);
    claude.pollTimer = null;
  }

  function renderClaudeProgress(session) {
    claude.lastSession = session;
    const at = CLAUDE_STEPS.findIndex(([id]) => id === session.step);
    const rows = CLAUDE_STEPS.map(([id, label], i) => {
      let cls = '';
      let mark = '○';
      let text = label;
      if (session.status === 'success' || i < at) {
        cls = 'done';
        mark = '✓';
      } else if (i === at) {
        cls = session.status === 'failed' ? 'failed' : 'active';
        mark = session.status === 'failed' ? '✕' : '…';
      }
      if (id === 'install' && cls === 'done' && !session.runtimeInstalled) text += ' (already installed)';
      return el('li', { class: cls }, el('span', { class: 'mark' }, mark), text);
    });
    $('claude-steps').replaceChildren(...rows);

    const log = $('claude-log');
    const showLog = session.step === 'install' && session.log.length > 0;
    log.classList.toggle('hidden', !showLog);
    if (showLog) {
      log.textContent = session.log.slice(-12).join('\n');
      log.scrollTop = log.scrollHeight;
    }
    $('claude-progress-note').textContent = session.status !== 'running' ? '' :
      session.step === 'install' && session.runtimeInstalled
        ? 'Downloading about 470 MB. Keep this window open or close it; the install continues.'
        : session.step === 'verify' ? 'Sending a short test message to Claude…' : '';
    $('claude-progress-error').textContent = session.status === 'failed' ? (session.error || 'Failed') : '';
    $('claude-back').classList.toggle('hidden', session.status === 'running');
    $('claude-back').textContent = session.status === 'success' ? 'Done' : 'Back to form';
  }

  function onClaudeSessionDone(session) {
    stopClaudePoll();
    if (session.status !== 'success') return;
    claude.values = {};
    toast(`Claude Code account "${session.accountName}" added`, 'ok', 5000);
    if (claude.onSuccess) claude.onSuccess();
    refreshCursorAccount();
    refreshStatus();
  }

  function pollClaudeSession(sessionId) {
    stopClaudePoll();
    const tick = async () => {
      try {
        const session = await claudeApi(`/api/claude-account/status?session=${encodeURIComponent(sessionId)}`);
        renderClaudeProgress(session);
        if (session.status !== 'running') onClaudeSessionDone(session);
      } catch (e) {
        stopClaudePoll();
        renderClaudeProgress({
          status: 'failed', step: 'install', log: [], runtimeInstalled: false,
          error: e.status === 404 ? 'The add-account session ended. Reload the dashboard and try again.' : e.message,
        });
      }
    };
    claude.pollTimer = setInterval(tick, 1500);
    void tick();
  }

  async function openClaudeAccountDialog(onSuccess) {
    claude.onSuccess = onSuccess || null;
    if (claude.edit) {
      claude.edit = null;
      claude.values = {};
      $('claude-label').value = '';
      $('claude-name').value = '';
    }
    $('claude-form-error').textContent = '';
    try {
      claude.options = await claudeApi('/api/claude-account/options');
    } catch (e) {
      toast(`Could not load Claude Code options: ${e.message}`, 'err');
      return;
    }
    renderClaudeForm();
    showClaudeView('form');
    $('claude-account-dialog').showModal();
    try {
      const active = await claudeApi('/api/claude-account/status');
      if (active.status === 'running') {
        showClaudeView('progress');
        renderClaudeProgress(active);
        pollClaudeSession(active.sessionId);
      }
    } catch {
      /* no add in progress */
    }
  }

  function closeClaudeAccountDialog() {
    // A running add continues on the server; reopening the dialog resumes it.
    stopClaudePoll();
    $('claude-account-dialog').close();
  }

  async function openClaudeSettingsDialog(acc) {
    let settings;
    try {
      [claude.options, settings] = await Promise.all([
        claudeApi('/api/claude-account/options'),
        claudeApi(`/api/claude-account/settings?configDir=${encodeURIComponent(acc.configDir)}`),
      ]);
    } catch (e) {
      toast(`Could not load account settings: ${e.message}`, 'err');
      return;
    }
    stopClaudePoll();
    claude.onSuccess = null;
    claude.edit = { ...settings, clear: new Set() };
    claude.values = { ...settings.values, __profile: settings.profile };
    $('claude-label').value = settings.label;
    $('claude-name').value = settings.name;
    $('claude-form-error').textContent = '';
    renderClaudeForm();
    showClaudeView('form');
    $('claude-account-dialog').showModal();
  }

  async function submitClaudeSettings() {
    const edit = claude.edit;
    const profile = claudeProfile();
    const signInKeys = new Set([...profile.required, ...profile.optional]);
    const secrets = {};
    let verify = false;
    for (const key of [...signInKeys, ...claude.options.advanced]) {
      const value = (claude.values[key] || '').trim();
      if (claude.options.secretKeys.includes(key)) {
        if (!value) continue;
        secrets[key] = value;
        if (signInKeys.has(key)) verify = true;
      } else {
        secrets[key] = value;
        if (signInKeys.has(key) && value !== (edit.values[key] || '')) verify = true;
      }
    }
    const clear = [...edit.clear];
    if (clear.some(k => signInKeys.has(k))) verify = true;
    const missing = profile.required.find(k => !secrets[k] && !edit.masked[k]);
    if (missing) {
      $('claude-form-error').textContent = `${CLAUDE_FIELD_LABELS[missing] || missing} is required`;
      return;
    }
    $('claude-form-error').textContent = '';
    const submit = $('claude-submit');
    submit.disabled = true;
    submit.textContent = verify ? 'Verifying…' : 'Saving…';
    try {
      const result = await claudeApi('/api/claude-account/settings', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          configDir: edit.configDir,
          label: $('claude-label').value.trim() || undefined,
          secrets,
          clear,
        }),
      });
      toast(
        result.verified
          ? `Saved "${edit.name}"; the new credentials work. Applies to the next run.`
          : `Saved "${edit.name}". Applies to the next run.`,
        'ok',
        5000,
      );
      closeClaudeAccountDialog();
      refreshCursorAccount();
    } catch (e) {
      $('claude-form-error').textContent = e.message;
    } finally {
      submit.disabled = false;
      submit.textContent = 'Save';
    }
  }

  async function submitClaudeAccount(event) {
    event.preventDefault();
    if (claude.edit) return submitClaudeSettings();
    const profile = claudeProfile();
    const keys = [...profile.required, ...profile.optional, ...claude.options.advanced];
    const secrets = {};
    for (const key of keys) {
      const value = (claude.values[key] || '').trim();
      if (value) secrets[key] = value;
    }
    const missing = profile.required.find(k => !secrets[k]);
    if (missing) {
      $('claude-form-error').textContent = `${CLAUDE_FIELD_LABELS[missing] || missing} is required`;
      return;
    }
    $('claude-form-error').textContent = '';
    $('claude-submit').disabled = true;
    try {
      const session = await claudeApi('/api/claude-account', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          profile: profile.id,
          label: $('claude-label').value.trim() || undefined,
          name: $('claude-name').value.trim() || undefined,
          secrets,
        }),
      });
      showClaudeView('progress');
      renderClaudeProgress(session);
      pollClaudeSession(session.sessionId);
    } catch (e) {
      $('claude-form-error').textContent = e.message;
    } finally {
      $('claude-submit').disabled = false;
    }
  }

  function bindClaudeAccountForm() {
    $('claude-profile').addEventListener('change', (e) => {
      claude.values.__profile = e.target.value;
      renderClaudeFields();
    });
    $('claude-account-form').addEventListener('submit', (e) => void submitClaudeAccount(e));
    $('claude-account-close').addEventListener('click', closeClaudeAccountDialog);
    $('claude-account-dialog').addEventListener('close', stopClaudePoll);
    $('claude-back').addEventListener('click', () => {
      if (claude.lastSession && claude.lastSession.status === 'success') closeClaudeAccountDialog();
      else showClaudeView('form');
    });
    $('claude-account-add-btn').addEventListener('click', () => void openClaudeAccountDialog());
    $('claude-account-gate-btn').addEventListener('click', () => void openClaudeAccountDialog(async () => {
      await ensureAgentAuth();
      startDashboardPolling();
    }));
  }

  async function ensureAgentAuth() {
    try {
      const auth = await fetchJSON('/api/agent-auth');
      state.agentAuthenticated = Boolean(auth.authenticated);
      if (auth.authenticated) {
        showDashboardMain();
        return true;
      }
      showLoginGate();
      const signedIn = Array.isArray(auth.accounts) && auth.accounts.some((a) => a.authenticated);
      if (!signedIn) void beginAgentOAuthLogin();
      return false;
    } catch (e) {
      showLoginGate(`Could not check Cursor auth: ${e.message}`);
      return false;
    }
  }

  function bind() {
    $('refresh-btn').addEventListener('click', refreshAll);
    const appsBody = $('apps-body');
    if (appsBody) {
      appsBody.addEventListener('click', (event) => {
        const pageButton = event.target.closest('[data-apps-page]');
        if (pageButton) {
          state.appsPage += pageButton.getAttribute('data-apps-page') === 'next' ? 1 : -1;
          renderApps();
          return;
        }
        const button = event.target.closest('[data-app-action]');
        if (!button) return;
        void controlApp(button);
      });
    }
    $('apps-search')?.addEventListener('input', (event) => {
      state.appsQuery = event.target.value;
      state.appsPage = 0;
      renderApps();
    });
    $('apps-import-btn')?.addEventListener('click', () => {
      $('apps-import-file')?.click();
    });
    $('apps-import-file')?.addEventListener('change', async (event) => {
      const file = event.target.files && event.target.files[0];
      event.target.value = '';
      if (!file) return;
      try {
        await deployAppFile(file);
      } catch (e) {
        toast(`Deploy failed: ${e.message}`, 'err');
        await alertPopup(`Deploy failed: ${e.message}`);
      }
    });
    $('pause-btn').addEventListener('click', () => {
      state.paused = !state.paused;
      $('pause-btn').textContent = state.paused ? 'Resume' : 'Pause';
    });
    $('clear-btn').addEventListener('click', async () => {
      if (!(await confirmPopup('Clear and archive current sessions log?', true))) return;
      try {
        const r = await fetchJSON('/api/log/clear', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        });
        toast(`Archived log to ${r.archivePath}`, 'ok', 5000);
        refreshAll();
      } catch (e) {
        toast(`Clear failed: ${e.message}`, 'err');
        await alertPopup(`Clear failed: ${e.message}`);
      }
    });
    $('log-interval-input').addEventListener('input', () => {
      if (state.logIntervalApplyTimer) clearTimeout(state.logIntervalApplyTimer);
      state.logIntervalApplyTimer = setTimeout(() => {
        applyLogIntervalFromInput();
        state.logIntervalApplyTimer = null;
      }, 1000);
    });
    $('autoscroll').addEventListener('change', e => {
      state.autoscroll = e.target.checked;
    });
    for (const btn of document.querySelectorAll('[data-action]')) {
      btn.addEventListener('click', () => doControl(btn.dataset.action));
    }
    $('agent-login-btn').addEventListener('click', () => beginAgentOAuthLogin());
    const addAcctBtn = $('cursor-account-add-btn');
    if (addAcctBtn) {
      addAcctBtn.addEventListener('click', () => void beginAddCursorAccount());
    }
    bindClaudeAccountForm();
    $('agent-oauth-close').addEventListener('click', () => {
      $('agent-oauth-dialog').close();
    });
  }

  async function start() {
    bind();
    const ok = await ensureAgentAuth();
    if (ok) startDashboardPolling();
  }

  document.addEventListener('DOMContentLoaded', start);
})();
