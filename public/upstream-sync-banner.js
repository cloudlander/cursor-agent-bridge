(() => {
  'use strict';

  const POLL_MS = 60_000;
  const SEEN_KEY = 'upstreamSyncBannerSeenId';

  let runInFlight = false;

  function $(id) {
    return document.getElementById(id);
  }

  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (k === 'class') node.className = v;
        else if (k.startsWith('on') && typeof v === 'function') {
          node.addEventListener(k.slice(2), v);
        } else if (v != null) node.setAttribute(k, v);
      }
    }
    for (const c of children) {
      if (c == null) continue;
      node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    }
    return node;
  }

  function dashboardToast(message, kind) {
    const stack = $('toasts');
    if (!stack) return;
    const t = el('div', { class: `toast ${kind || 'ok'}` }, message);
    stack.appendChild(t);
    setTimeout(() => {
      t.style.transition = 'opacity 0.2s';
      t.style.opacity = '0';
      setTimeout(() => t.remove(), 200);
    }, 6000);
  }

  async function dismissBanner() {
    try {
      await fetch(bridgePath('/api/upstream-sync/dismiss'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
    } catch {
      /* ignore */
    }
    await refreshUpstreamSyncBanner();
  }

  async function runCheck() {
    if (runInFlight) return;
    runInFlight = true;
    const runBtn = $('upstream-sync-run-btn');
    if (runBtn) {
      runBtn.disabled = true;
      runBtn.textContent = 'Checking…';
    }
    try {
      const res = await fetch(bridgePath('/api/upstream-sync/run'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = data?.error || `Check failed (HTTP ${res.status})`;
        dashboardToast(msg, 'err');
      }
    } catch (err) {
      dashboardToast(err instanceof Error ? err.message : 'Check failed', 'err');
    } finally {
      runInFlight = false;
      await refreshUpstreamSyncBanner();
    }
  }

  function statusText(state) {
    if (!state) return 'Upstream check has not run yet.';
    if (state.running) return 'Upstream check in progress…';
    if (state.lastOutcome === 'update-available') {
      return `Upstream ${state.upstreamTag || ''} is newer than local ${state.localVersion || '?'} — run the built-in upstream-sync skill.`;
    }
    if (state.lastOutcome === 'up-to-date') {
      return `Upstream is up to date (local ${state.localVersion || '?'}, upstream ${state.upstreamTag || '?'}).`;
    }
    if (state.lastOutcome === 'failure') {
      return `Upstream check failed: ${state.message || state.error || 'unknown error'}`;
    }
    return 'Upstream check has not run yet.';
  }

  function renderBanner(data) {
    const bar = $('upstream-sync-banner');
    if (!bar) return;
    const options = data?.options;
    const banner = data?.banner;
    const state = data?.state;
    if (!options?.enabled) {
      bar.classList.add('hidden');
      bar.hidden = true;
      bar.replaceChildren();
      return;
    }

    bar.classList.remove('hidden');
    bar.hidden = false;
    bar.dataset.kind = banner ? banner.kind : 'info';
    bar.replaceChildren();

    const text = el('div', { class: 'upstream-sync-banner-text' });
    if (banner) {
      text.appendChild(el('strong', {}, banner.title));
      if (banner.detail) {
        text.appendChild(document.createTextNode(` — ${banner.detail}`));
      }
    } else {
      text.appendChild(el('strong', {}, 'Upstream sync'));
      text.appendChild(document.createTextNode(` — ${statusText(state)}`));
    }

    const actions = el('div', { class: 'upstream-sync-banner-actions' });

    const runBtn = el(
      'button',
      { id: 'upstream-sync-run-btn', type: 'button', class: 'btn small' },
      runInFlight ? 'Checking…' : 'Run check',
    );
    runBtn.disabled = runInFlight;
    runBtn.addEventListener('click', () => void runCheck());
    actions.appendChild(runBtn);

    if (banner && banner.href && banner.actionLabel) {
      const link = el(
        'a',
        { type: 'button', class: 'btn small primary', href: typeof bridgePath === 'function' ? bridgePath(banner.href) : banner.href },
        banner.actionLabel,
      );
      actions.appendChild(link);
    }

    if (banner) {
      const dismissBtn = el(
        'button',
        { type: 'button', class: 'btn small' },
        'Dismiss',
      );
      dismissBtn.addEventListener('click', () => void dismissBanner());
      actions.appendChild(dismissBtn);
    }

    bar.appendChild(text);
    bar.appendChild(actions);

    if (banner) {
      try {
        const seen = sessionStorage.getItem(SEEN_KEY);
        if (seen !== banner.id) {
          sessionStorage.setItem(SEEN_KEY, banner.id);
          if ($('toasts')) {
            const kind = banner.kind === 'error' ? 'err' : banner.kind === 'success' ? 'ok' : 'warn';
            dashboardToast(banner.title, kind);
          }
        }
      } catch {
        /* ignore */
      }
    }
  }

  async function refreshUpstreamSyncBanner() {
    try {
      const res = await fetch(bridgePath('/api/upstream-sync'));
      if (!res.ok) return;
      const data = await res.json();
      renderBanner(data);
    } catch {
      /* ignore */
    }
  }

  function start() {
    // Dashboard-only: the script is loaded only by index.html; bail on any
    // other page so the banner never appears on Chat or other routes.
    if (!$('upstream-sync-banner')) return;
    void refreshUpstreamSyncBanner();
    setInterval(() => void refreshUpstreamSyncBanner(), POLL_MS);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();
