(() => {
  'use strict';

  const _fetch = globalThis.fetch.bind(globalThis);
  /** Show the toolbar spinner only after an RPC has been pending this long. */
  const RPC_SPINNER_DELAY_MS = 2000;
  let rpcSlowCount = 0;

  function pageLoadOverlayVisible() {
    const overlay = document.getElementById('chat-page-load');
    if (!overlay) return false;
    return !overlay.hidden && !overlay.classList.contains('hidden');
  }

  function syncRpcSpinner() {
    const node = document.getElementById('chat-rpc-spinner');
    if (!node) return;
    const show = rpcSlowCount > 0 && !pageLoadOverlayVisible();
    node.hidden = !show;
    node.setAttribute('aria-hidden', show ? 'false' : 'true');
  }

  function trackSlowRpc(promise) {
    let slow = false;
    const timer = setTimeout(() => {
      slow = true;
      rpcSlowCount += 1;
      syncRpcSpinner();
    }, RPC_SPINNER_DELAY_MS);
    const done = () => {
      clearTimeout(timer);
      if (!slow) return;
      rpcSlowCount = Math.max(0, rpcSlowCount - 1);
      syncRpcSpinner();
    };
    Promise.resolve(promise).then(done, done);
  }

  function trackedFetch(input, init) {
    const pending = _fetch(input, init);
    trackSlowRpc(pending);
    return pending;
  }

  function apiFetch(input, init) {
    if (
      typeof input === "string" &&
      input.startsWith("/") &&
      !input.startsWith("//") &&
      typeof bridgePath === "function"
    ) {
      return trackedFetch(bridgePath(input), init);
    }
    return trackedFetch(input, init);
  }

  globalThis.fetch = trackedFetch;

  const _xhrSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (...args) {
    const xhr = this;
    let finish = () => {};
    trackSlowRpc(new Promise((resolve) => {
      finish = () => resolve();
      xhr.addEventListener('loadend', finish, { once: true });
    }));
    try {
      return _xhrSend.apply(xhr, args);
    } catch (err) {
      finish();
      throw err;
    }
  };

  const THREADS_KEY = 'cursor-bridge-chat-threads';
  const ACTIVE_KEY = 'cursor-bridge-chat-active';
  const THEME_KEY = 'cursor-bridge-chat-theme';
  /** Built-in workspace the Archive action moves chats to; the server creates it on first use. */
  const ARCHIVE_WORKSPACE_ID = 'ws_a4c41e0000000000';
  const SIDEBAR_KEY = 'cursor-bridge-chat-sidebar';
  const SIDEBAR_WIDTH_KEY = 'cursor-bridge-chat-sidebar-width';
  const SIDEBAR_WIDTH_MIN = 200;
  const SIDEBAR_WIDTH_MAX = 520;
  const SIDEBAR_WIDTH_DEFAULT = 280;
  const MIGRATED_KEY = 'cursor-bridge-chat-migrated';
  const INTERRUPTED_DETAIL = 'Interrupted — the generation stopped before it finished.';
  const FOLDS_KEY = 'cursor-bridge-chat-folds';
  const CURRENT_WS_KEY = 'cursor-bridge-chat-workspace';
  const SHOW_ARCHIVED_KEY = 'cursor-bridge-chat-show-archived';
  const GROUP_ORDER = ['Pinned', 'Today', 'Yesterday', 'Previous 7 days', 'Previous 30 days', 'Older'];

  const SOURCE_LABELS = {
    web: 'Web',
    api: 'API',
    cli: 'CLI',
    acp: 'ACP',
  };

  const STARTER_PROMPTS = [
    { icon: '🧭', text: 'Summarize the project structure and main entry points.' },
    { icon: '🐞', text: 'Find bugs or risky patterns in the codebase.' },
    { icon: '📖', text: 'Explain how cursor-api-proxy routes agent requests.' },
    { icon: '🧪', text: 'Suggest tests that are missing and sketch them.' },
  ];

  /** Poll interval for multi-endpoint session sync (API / CLI / ACP / other tabs). */
  const CONFIRM_REPLY_TEXT = 'OK';
  const SESSION_SYNC_MS = 4000;

  const ACCOUNT_USAGE_POLL_MS = 60_000;

  const state = {
    config: null,
    models: [],
    /** Modes the selected account's agent supports (from /api/agent/models). */
    modelModes: null,
    /** Effort/fast selects the selected account's agent reports (capabilities.options). */
    modelChoices: [],
    /** Cursor account rows from GET /api/cursor-account */
    accounts: [],
    accountSnapshotAt: null,
    accountRefreshTimer: null,
    /** Editable web threads only (persisted on server). */
    threads: [],
    /** Sidebar entries: web + api + cli + acp (from server catalog). */
    sessionCatalog: [],
    workspaces: [],
    /** Workspace that /v1 API requests run in. */
    apiWorkspaceId: 'default',
    currentWorkspaceId: 'default',
    loadedWorkspaces: new Set(),
    /** Workspace ids whose session list is still being fetched. */
    loadingWorkspaces: new Set(),
    /** workspaceId -> in-flight pullWorkspace promise. */
    workspaceLoads: new Map(),
    /** First-load failures; avoids treating a failed fetch as an empty workspace. */
    workspaceLoadFailed: new Set(),
    activeByWorkspace: {},
    folds: { workspaces: {}, expanded: {}, groups: {} },
    /** threadId -> workspaceId for generations started before that workspace is loaded. */
    generationWorkspaces: new Map(),
    activeId: null,
    /** threadId -> AbortController */
    streams: new Map(),
    searchQuery: '',
    recentOnly: false,
    showArchived: (() => { try { return localStorage.getItem(SHOW_ARCHIVED_KEY) === '1'; } catch { return false; } })(),
    sourceFilter: '',
    stickToBottom: true,
    paintScheduled: false,
    editingIdx: null,
    threadsLoaded: false,
    persistTimer: null,
    /** Web thread ids with local metadata edits to push (not full history sync). */
    dirtyThreadIds: new Set(),
    dirtyActiveId: false,
    dirtyActiveWorkspaceId: null,
    loadingSessionId: null,
    /** Pending uploads before send: { name, mimeType, path, url, previewUrl? } */
    pendingAttachments: [],
    /** Selected index in the pending-attachments preview carousel. */
    pendingPreviewIndex: 0,
    /** Background poll handle for cross-client session sync. */
    sessionSyncTimer: null,
    sessionSyncBusy: false,
    /** Count of open rename inputs (thread or workspace); background sync pauses while > 0. */
    renameCount: 0,
    networkDown: false,
    networkFailStreak: 0,
    recoveryAttempts: new Map(),
    statusPollTimer: null,
    /** threadId -> { updatedAt, messageCount } last seen from server/local. */
    sessionSnapshots: new Map(),
    searchDebounce: null,
    /** Bumped on each loadModels(); stale responses are ignored. */
    modelsLoadSeq: 0,
    modelsLoadProgressTimer: null,
  };

  const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
  /** Compress images above this size before upload (bytes). */
  const IMAGE_COMPRESS_MIN_BYTES = 512 * 1024;
  const IMAGE_MAX_EDGE_PX = 2048;
  const IMAGE_JPEG_QUALITY = 0.85;

  let markedReady = false;
  let mermaidReady = false;
  let mermaidActiveTheme = null;
  let mermaidIdSeq = 0;
  /** Max Mermaid source characters per diagram (client render). */
  const MAX_MERMAID_CHARS = 12_000;
  /** Max diagrams rendered per assistant message. */
  const MAX_MERMAID_PER_MESSAGE = 16;
  const mermaidUtils = window.ChatMermaidUtils || {};
  const MERMAID_HEAD_RE = /^(flowchart|graph)\s+(TB|BT|RL|LR|TD|DT)\b/i;

  // ───────────────────────── helpers ─────────────────────────

  const $ = id => document.getElementById(id);

  function el(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === 'class') node.className = v;
      else if (k === 'html') node.innerHTML = v;
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children) {
      if (c == null) continue;
      node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    }
    return node;
  }

  function uuid() {
    if (crypto.randomUUID) return crypto.randomUUID();
    return `t-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const ta = el('textarea', { style: 'position:fixed;opacity:0' });
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch { /* ignore */ }
      ta.remove();
      return ok;
    }
  }

  function flash(btn, label = 'Copied') {
    const prev = btn.textContent;
    btn.textContent = label;
    setTimeout(() => { btn.textContent = prev; }, 1400);
  }

  /** `action` is `{ label, onClick }`; a toast with an action stays longer. */
  function toast(msg, action) {
    const t = el('div', { class: 'chat-toast' }, msg);
    const dismiss = () => {
      t.classList.remove('show');
      setTimeout(() => t.remove(), 250);
    };
    if (action) {
      t.appendChild(el('button', {
        type: 'button',
        class: 'chat-toast-action',
        onclick: () => { dismiss(); action.onClick(); },
      }, action.label));
    }
    document.body.appendChild(t);
    requestAnimationFrame(() => t.classList.add('show'));
    setTimeout(dismiss, action ? 7000 : 2200);
  }

  // ───────────────────────── markdown ─────────────────────────

  function pathBasename(p) {
    const s = String(p || '').replace(/\\/g, '/');
    const i = s.lastIndexOf('/');
    return i >= 0 ? s.slice(i + 1) : s;
  }

  /** Map agent filesystem paths to the proxy file endpoint. */
  function toWorkspaceFileUrl(raw) {
    const p = String(raw || '').trim();
    const b64At = p.indexOf('/api/workspace-file/b64/');
    if (b64At >= 0) return b64At === 0 && typeof bridgePath === "function" ? bridgePath(p) : p;
    if (!p || /^https?:\/\//i.test(p) || p.startsWith('/api/workspace-file')) return p;
    if (/^data:image\//i.test(p)) return p;
    let path = p;
    if (path.startsWith('file://')) {
      try {
        path = decodeURIComponent(path.slice('file://'.length));
      } catch {
        return p;
      }
    }
    if (path.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(path)) {
      const q = `/api/workspace-file?path=${encodeURIComponent(path)}`;
      return typeof bridgePath === "function" ? bridgePath(q) : q;
    }
    return p;
  }

  /** 'video' | 'audio' for media links (b64 URLs carry kind=, plain paths use the extension). */
  function mediaKindOf(raw) {
    const p = String(raw || '').trim();
    const k = /[?&]kind=(video|audio)\b/.exec(p);
    if (k) return k[1];
    if (p.includes('/api/workspace-file/b64/')) return '';
    let target = p;
    const q = /[?&]path=([^&#]+)/.exec(p);
    if (q) {
      try {
        target = decodeURIComponent(q[1]);
      } catch {
        return '';
      }
    }
    const m = /\.(mp4|webm|mov|ogv|mp3|wav|ogg|m4a)(?:[?#].*)?$/i.exec(target);
    if (!m) return '';
    return /^(mp3|wav|ogg|m4a)$/i.test(m[1]) ? 'audio' : 'video';
  }

  function isLocalFilesystemPath(raw) {
    const p = String(raw || '').trim();
    if (!p || /^https?:\/\//i.test(p) || p.startsWith('/api/')) return false;
    if (p.startsWith('file://')) return true;
    return p.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(p);
  }

  function workspaceDownloadUrl(raw) {
    const base = toWorkspaceFileUrl(raw);
    const ws = typeof bridgePath === "function" ? bridgePath("/api/workspace-file") : "/api/workspace-file";
    if (!base.includes("/api/workspace-file") && !base.startsWith(ws)) return base;
    return base.includes('?') ? `${base}&download=1` : `${base}?download=1`;
  }

  function workspaceInlinePdfUrl(raw) {
    const base = toWorkspaceFileUrl(raw);
    const ws = typeof bridgePath === "function" ? bridgePath("/api/workspace-file") : "/api/workspace-file";
    if (!base.includes("/api/workspace-file") && !base.startsWith(ws)) return base;
    return base.includes('?') ? `${base}&inline=1` : `${base}?inline=1`;
  }

  function resolveAttachmentUrl(att) {
    if (att?.path) return toWorkspaceFileUrl(att.path);
    const url = String(att?.url || '').trim();
    if (url && !url.startsWith('blob:')) return url;
    return '';
  }

  function rehydrateThreadAttachments(thread) {
    for (const m of thread?.messages || []) {
      if (!Array.isArray(m.attachments)) continue;
      for (const a of m.attachments) {
        if (a.path) a.url = toWorkspaceFileUrl(a.path);
      }
    }
  }

  function isImageAttachment(a) {
    return (a?.mimeType || '').startsWith('image/');
  }

  function isPdfAttachment(a) {
    const mime = a?.mimeType || '';
    const name = a?.name || '';
    return mime === 'application/pdf' || /\.pdf$/i.test(name);
  }

  function openMermaidLightbox(diagramEl) {
    const svg = diagramEl?.querySelector?.('svg');
    if (!svg) return;
    const existing = document.getElementById('chat-mermaid-lightbox');
    if (existing) existing.remove();
    const backdrop = el('div', {
      id: 'chat-mermaid-lightbox',
      class: 'chat-mermaid-lightbox',
      role: 'dialog',
      'aria-label': 'Diagram preview',
    });
    let onResize;
    const close = () => {
      if (onResize) window.removeEventListener('resize', onResize);
      backdrop.remove();
      document.removeEventListener('keydown', onKey);
    };
    const onKey = e => {
      if (e.key === 'Escape') close();
    };
    backdrop.addEventListener('click', e => {
      if (e.target === backdrop) close();
    });
    document.addEventListener('keydown', onKey);
    const diagramHost = el('div', { class: 'chat-mermaid-lightbox-diagram' });
    diagramHost.appendChild(svg.cloneNode(true));
    const scrollEl = el('div', { class: 'chat-mermaid-lightbox-scroll' }, diagramHost);
    const layoutLightbox = () => {
      if (typeof mermaidUtils.layoutMermaidLightbox === 'function') {
        mermaidUtils.layoutMermaidLightbox(diagramHost, scrollEl);
      }
    };
    onResize = () => layoutLightbox();
    const panel = el('div', { class: 'chat-mermaid-lightbox-panel' },
      el('button', {
        type: 'button',
        class: 'chat-mermaid-lightbox-close',
        title: 'Close',
        'aria-label': 'Close',
        onclick: close,
      }, '×'),
      scrollEl,
    );
    panel.addEventListener('click', e => e.stopPropagation());
    backdrop.appendChild(panel);
    document.body.appendChild(backdrop);
    window.addEventListener('resize', onResize);
    requestAnimationFrame(() => {
      layoutLightbox();
      requestAnimationFrame(layoutLightbox);
    });
  }

  function wireMermaidZoomButtons(root) {
    if (!root) return;
    root.querySelectorAll('.chat-mermaid-zoom').forEach(btn => {
      if (btn.dataset.wired) return;
      btn.dataset.wired = '1';
      btn.addEventListener('click', e => {
        e.stopPropagation();
        const diagramEl = btn.closest('.chat-mermaid-diagram-wrap')?.querySelector('.chat-mermaid-diagram');
        if (diagramEl) openMermaidLightbox(diagramEl);
      });
    });
  }

  const FILE_PREVIEW_MAX_BYTES = 512 * 1024;

  /** First `max` bytes of a response as text (the rest is not downloaded). */
  async function readTextCapped(url, max) {
    const res = await fetch(url, { credentials: 'same-origin', cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    let truncated = false;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.length;
      if (total > max) {
        truncated = true;
        await reader.cancel();
        break;
      }
    }
    const all = new Uint8Array(Math.min(total, max + 1));
    let off = 0;
    for (const c of chunks) {
      if (off >= all.length) break;
      all.set(c.subarray(0, all.length - off), off);
      off += c.length;
    }
    return { text: new TextDecoder().decode(all.subarray(0, max)), truncated: truncated || total > max };
  }

  /** Small window showing a file linked from a reply; the download link stays in its header. */
  function openFilePreview({ kind, name, lang, url, downloadUrl }) {
    document.getElementById('chat-file-preview')?.remove();
    const body = el('div', { class: `chat-file-preview-body chat-file-preview-${kind}` });
    const failed = () => {
      body.replaceChildren(el('p', { class: 'muted-text' }, 'Cannot preview this file. Use Download instead.'));
    };
    if (kind === 'image') {
      body.appendChild(el('img', { src: url, alt: name, onerror: failed }));
    } else if (kind === 'video' || kind === 'audio') {
      body.appendChild(el(kind, { controls: true, autoplay: true, preload: 'metadata', playsinline: true, src: url, onerror: failed }));
    } else if (kind === 'pdf') {
      body.appendChild(el('iframe', { src: url, title: name }));
    } else {
      body.appendChild(el('p', { class: 'muted-text' }, 'Loading…'));
      readTextCapped(url, FILE_PREVIEW_MAX_BYTES).then(({ text, truncated }) => {
        const content = kind === 'markdown'
          ? el('div', { class: 'chat-bubble', html: renderMarkdown(text) })
          : kind === 'mermaid'
            ? el('div', { class: 'chat-bubble', html: mermaidBlockHtml(text) })
            : el('pre', {}, el('code', { class: 'hljs', html: highlightCode(text, lang) }));
        body.replaceChildren(content);
        wireCopyButtons(content);
        if (kind === 'markdown' || kind === 'mermaid') wireMermaidDiagrams(content);
        if (truncated) {
          body.appendChild(el('p', { class: 'muted-text' }, `Showing the first ${FILE_PREVIEW_MAX_BYTES / 1024} KB. Download for the full file.`));
        }
      }).catch(failed);
    }
    const backdrop = el('div', { id: 'chat-file-preview', class: 'chat-file-preview-backdrop', role: 'dialog', 'aria-label': `Preview ${name}` });
    const close = () => {
      backdrop.remove();
      document.removeEventListener('keydown', onKey);
    };
    const onKey = e => {
      if (e.key === 'Escape') close();
    };
    document.addEventListener('keydown', onKey);
    backdrop.addEventListener('click', e => {
      if (e.target === backdrop) close();
    });
    const panel = el('div', { class: 'chat-file-preview-panel' });
    const expandBtn = el('button', { type: 'button', class: 'btn small', 'aria-label': 'Enlarge' }, '⤢');
    const toggleExpand = () => {
      const on = panel.classList.toggle('expanded');
      expandBtn.textContent = on ? '⤡' : '⤢';
      expandBtn.title = on ? 'Shrink' : 'Enlarge';
      expandBtn.setAttribute('aria-label', expandBtn.title);
    };
    expandBtn.title = 'Enlarge';
    expandBtn.addEventListener('click', toggleExpand);
    if (kind === 'image') body.addEventListener('click', e => {
      if (e.target instanceof HTMLImageElement) toggleExpand();
    });
    const head = el('div', { class: 'chat-file-preview-head' },
      el('span', { class: 'chat-file-preview-name mono', title: name }, name),
      expandBtn,
      el('a', { class: 'btn small chat-workspace-download', href: downloadUrl, target: '_blank', rel: 'noopener noreferrer' }, 'Download'),
      el('button', { type: 'button', class: 'btn small', title: 'Close', 'aria-label': 'Close', onclick: close }, '×'),
    );
    panel.append(head, body);
    backdrop.appendChild(panel);
    document.body.appendChild(backdrop);
  }

  document.addEventListener('click', e => {
    const btn = e.target instanceof Element ? e.target.closest('.chat-file-preview') : null;
    if (!btn) return;
    e.preventDefault();
    openFilePreview({
      kind: btn.dataset.previewKind,
      name: btn.dataset.previewName,
      lang: btn.dataset.previewLang,
      url: btn.dataset.previewUrl,
      downloadUrl: btn.dataset.previewDownload,
    });
  });

  function attachmentPreviewSrc(att) {
    if (!att) return '';
    return att.previewUrl || resolveAttachmentUrl(att);
  }

  function openAttachmentGallery(attachments, startIndex = 0) {
    const list = (attachments || []).filter(Boolean);
    if (!list.length) return;
    let index = Math.max(0, Math.min(startIndex, list.length - 1));
    const existing = document.getElementById('chat-image-lightbox');
    if (existing) existing.remove();
    const backdrop = el('div', {
      id: 'chat-image-lightbox',
      class: 'chat-image-lightbox',
      role: 'dialog',
      'aria-label': 'Attachment preview',
    });
    const close = () => {
      document.removeEventListener('keydown', onKey);
      backdrop.remove();
    };
    const onKey = e => {
      if (e.key === 'Escape') close();
      if (list.length < 2) return;
      if (e.key === 'ArrowLeft') go(-1);
      if (e.key === 'ArrowRight') go(1);
    };
    document.addEventListener('keydown', onKey);
    backdrop.addEventListener('click', e => {
      if (e.target === backdrop) close();
    });

    const viewport = el('div', { class: 'chat-image-lightbox-viewport' });
    const counter = el('span', { class: 'chat-image-lightbox-counter mono' });
    const caption = el('span', { class: 'chat-image-lightbox-caption' });

    const renderSlide = () => {
      const att = list[index];
      const name = att.name || 'attachment';
      const url = attachmentPreviewSrc(att);
      viewport.replaceChildren();
      caption.textContent = name;
      counter.textContent = list.length > 1 ? `${index + 1} / ${list.length}` : '';
      if (isImageAttachment(att) && url) {
        viewport.appendChild(el('img', {
          src: url,
          alt: name,
          class: 'chat-image-lightbox-img',
        }));
      } else {
        viewport.appendChild(el('div', { class: 'chat-image-lightbox-file' },
          el('span', { class: 'chat-image-lightbox-file-icon' }, isPdfAttachment(att) ? '📄' : '📎'),
          el('span', { class: 'chat-image-lightbox-file-name' }, name),
          el('button', {
            type: 'button',
            class: 'btn small',
            onclick: () => openAttachment(att, { skipGallery: true }),
          }, isPdfAttachment(att) ? 'Open PDF' : 'Download'),
        ));
      }
    };

    const go = delta => {
      index = (index + delta + list.length) % list.length;
      renderSlide();
    };

    const navPrev = el('button', {
      type: 'button',
      class: 'chat-image-lightbox-nav chat-image-lightbox-nav-prev',
      title: 'Previous attachment',
      'aria-label': 'Previous attachment',
      hidden: list.length < 2,
      onclick: e => { e.stopPropagation(); go(-1); },
    }, '‹');
    const navNext = el('button', {
      type: 'button',
      class: 'chat-image-lightbox-nav chat-image-lightbox-nav-next',
      title: 'Next attachment',
      'aria-label': 'Next attachment',
      hidden: list.length < 2,
      onclick: e => { e.stopPropagation(); go(1); },
    }, '›');

    const panel = el('div', { class: 'chat-image-lightbox-panel' },
      el('button', {
        type: 'button',
        class: 'chat-image-lightbox-close',
        title: 'Close',
        'aria-label': 'Close',
        onclick: close,
      }, '×'),
      navPrev,
      el('div', { class: 'chat-image-lightbox-stage' },
        viewport,
        el('div', { class: 'chat-image-lightbox-meta' }, caption, counter),
      ),
      navNext,
    );
    panel.addEventListener('click', e => e.stopPropagation());
    backdrop.appendChild(panel);
    document.body.appendChild(backdrop);
    renderSlide();
  }

  function openAttachment(att, opts = {}) {
    const url = resolveAttachmentUrl(att);
    if (!url && !att?.previewUrl) return;
    if (!opts.skipGallery) {
      const pending = state.pendingAttachments;
      const inPending = pending.indexOf(att);
      if (inPending >= 0 && pending.length > 1) {
        openAttachmentGallery(pending, inPending);
        return;
      }
    }
    if (!url) return;
    if (isImageAttachment(att)) {
      openAttachmentGallery([att], 0);
      return;
    }
    if (isPdfAttachment(att)) {
      window.open(workspaceInlinePdfUrl(att.path || url), '_blank', 'noopener,noreferrer');
      return;
    }
    const dl = workspaceDownloadUrl(att.path || url);
    window.open(dl, '_blank', 'noopener,noreferrer');
  }

  const BRIDGE_FILE_TAG_RE = /<bridge-file>\s*([^<\n]+?)\s*<\/bridge-file>/g;

  function bridgeFileB64Url(fullPath) {
    const bytes = new TextEncoder().encode(fullPath);
    let bin = '';
    for (const b of bytes) bin += String.fromCharCode(b);
    const token = btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    return `/api/workspace-file/b64/${token}?download=1`;
  }

  /**
   * `<bridge-file>/abs/path</bridge-file>` left in stored replies (API, internal jobs) becomes
   * a download link; inside code it becomes the plain path. Web chat replies arrive already rewritten.
   */
  function rewriteBridgeFileTags(text) {
    if (!text.includes('<bridge-file>')) return text;
    const plain = (s) => s.replace(BRIDGE_FILE_TAG_RE, (_, p) => p);
    let fence = false;
    return text.split('\n').map(line => {
      if (/^\s*(```|~~~)/.test(line)) {
        fence = !fence;
        return line;
      }
      if (fence) return plain(line);
      return line.split(/(`[^`]*`)/).map((part, idx) => idx % 2 ? plain(part) : part.replace(BRIDGE_FILE_TAG_RE, (_, raw) => {
        const p = raw.replace(/^file:\/\//, '');
        if (!p.startsWith('/')) return raw;
        const label = p.replace(/([\\`*_[\]<>])/g, '\\$1');
        return `[${label}](${bridgeFileB64Url(p)})`;
      })).join('');
    }).join('\n');
  }

  function rewriteLocalPathsInMarkdown(text) {
    let out = rewriteBridgeFileTags(String(text || '')).replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (match, alt, url) => {
      const next = toWorkspaceFileUrl(url);
      return next === url ? match : `![${alt}](${next})`;
    });
    out = out.replace(/(?<!!)\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (match, label, url) => {
      if (!isLocalFilesystemPath(url)) return match;
      const next = workspaceDownloadUrl(url);
      return `[${label}](${next})`;
    });
    return out;
  }

  function isMermaidCodeLang(lang) {
    return String(lang || '').trim().toLowerCase() === 'mermaid';
  }

  /** Detect Mermaid when the model omits the ```mermaid fence language. */
  function looksLikeMermaidSource(text) {
    const t = String(text || '').trimStart();
    if (!t) return false;
    if (/^(sequenceDiagram|classDiagram|stateDiagram-v?\d|erDiagram|gantt\b|pie\b|gitGraph\b|journey\b|timeline\b|mindmap\b|quadrantChart\b|xychart-beta\b|sankey-beta\b|block-beta\b|C4Context\b)/i.test(t)) {
      return true;
    }
    return MERMAID_HEAD_RE.test(t) && /(-->|-\.->|---)/.test(t);
  }

  function mermaidDiagramContinues(line) {
    const t = String(line || '').trim();
    if (!t) return true;
    if (MERMAID_HEAD_RE.test(t)) return true;
    if (/^subgraph\b/i.test(t)) return true;
    if (/^end\s*$/i.test(t)) return true;
    if (/^(classDef|class|style|linkStyle)\b/i.test(t)) return true;
    if (/(-->|-\.->|---)/.test(t)) return true;
    if (/^[\w][\w0-9-]*\s*[\[({"]/.test(t)) return true;
    return false;
  }

  /** Wrap bare flowchart blocks so marked runs them through the Mermaid renderer. */
  function promoteBareMermaidFences(md) {
    if (/```\s*mermaid\b/i.test(md)) return md;
    const lines = String(md || '').split('\n');
    const out = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (MERMAID_HEAD_RE.test(line.trim())) {
        const chunk = [line];
        i += 1;
        while (i < lines.length) {
          const next = lines[i];
          if (!mermaidDiagramContinues(next)) break;
          chunk.push(next);
          i += 1;
        }
        if (chunk.length >= 2 && /(-->|-\.->|---)/.test(chunk.join('\n'))) {
          out.push('```mermaid', ...chunk, '```');
          continue;
        }
        out.push(...chunk);
        continue;
      }
      out.push(line);
      i += 1;
    }
    return out.join('\n');
  }

  function prepareMermaidSource(source) {
    if (typeof mermaidUtils.prepareMermaidSource === 'function') {
      return mermaidUtils.prepareMermaidSource(source);
    }
    return String(source || '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/\r\n/g, '\n');
  }

  function mermaidBlockHtml(text) {
    return (
      `<div class="chat-mermaid-block" data-mermaid-pending="1">` +
      `<div class="chat-code-head">` +
      `<span class="chat-code-lang mono">mermaid</span>` +
      `<button type="button" class="chat-code-copy" data-copy="1">Copy</button>` +
      `</div>` +
      `<pre class="chat-mermaid-src" hidden>${escapeHtml(text)}</pre>` +
      `<div class="chat-mermaid-diagram-wrap">` +
      `<div class="chat-mermaid-diagram" aria-busy="true" role="img" aria-label="Diagram"></div>` +
      `<button type="button" class="chat-mermaid-zoom" title="Enlarge diagram" aria-label="Enlarge diagram">⤢</button>` +
      `</div>` +
      `<div class="chat-mermaid-fallback" hidden>` +
      `<pre><code class="mono">${escapeHtml(text)}</code></pre>` +
      `</div>` +
      `</div>`
    );
  }

  function highlightCode(text, lang) {
    if (typeof hljs === 'undefined') return escapeHtml(text);
    try {
      if (lang && hljs.getLanguage(lang)) {
        return hljs.highlight(text, { language: lang }).value;
      }
      return hljs.highlightAuto(text).value;
    } catch {
      return escapeHtml(text);
    }
  }

  function initMarked() {
    if (markedReady || typeof marked === 'undefined') return;
    marked.setOptions({ gfm: true, breaks: true });
    marked.use({
      renderer: {
        // marked v12 calls code(code, infostring, escaped) — not { text, lang }.
        code(code, infostring) {
          const text =
            typeof code === 'string'
              ? code
              : typeof code?.text === 'string'
                ? code.text
                : '';
          const lang =
            typeof code === 'object' && code != null && code.lang != null
              ? code.lang
              : infostring;
          const language = (lang || '').split(/\s+/)[0];
          if (isMermaidCodeLang(language) || (!language && looksLikeMermaidSource(text))) {
            return mermaidBlockHtml(text);
          }
          const inner = highlightCode(text, language);
          return (
            `<div class="chat-code-block">` +
            `<div class="chat-code-head">` +
            `<span class="chat-code-lang mono">${escapeHtml(language || 'text')}</span>` +
            `<button type="button" class="chat-code-copy" data-copy="1">Copy</button>` +
            `</div>` +
            `<pre><code class="hljs language-${escapeHtml(language || 'plaintext')}">${inner}</code></pre>` +
            `</div>`
          );
        },
        image(href, title, text) {
          const src = toWorkspaceFileUrl(href);
          const alt = escapeHtml(text || '');
          const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
          const media = mediaKindOf(href);
          if (media) {
            const playSrc =
              src.includes('/api/workspace-file') && !/[?&]inline=1\b/.test(src)
                ? `${src}${src.includes('?') ? '&' : '?'}inline=1`
                : src;
            const attrs = media === 'video' ? ' playsinline' : '';
            return `<${media} class="chat-media" controls preload="metadata"${attrs} src="${escapeHtml(playSrc)}"${titleAttr}></${media}>`;
          }
          return `<img src="${escapeHtml(src)}" alt="${alt}"${titleAttr}>`;
        },
        link(href, title, text) {
          const raw = String(href || '');
          const mapped = isLocalFilesystemPath(raw)
            ? workspaceDownloadUrl(raw)
            : toWorkspaceFileUrl(raw);
          // marked passes `text` already rendered as HTML (escaped, may contain <code>).
          const label = text || escapeHtml(pathBasename(raw) || 'Download');
          const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
          const cls =
            mapped.includes('/api/workspace-file') && mapped.includes('download=1')
              ? ' class="chat-workspace-download"'
              : '';
          const anchor = `<a href="${escapeHtml(mapped)}"${cls}${titleAttr}>${label}</a>`;
          const info = window.ChatFilePreview?.previewInfo(mapped);
          if (!info) return anchor;
          return (
            `${anchor}<button type="button" class="chat-file-preview" title="Preview ${escapeHtml(info.name)}" ` +
            `data-preview-kind="${info.kind}" data-preview-lang="${escapeHtml(info.lang)}" ` +
            `data-preview-name="${escapeHtml(info.name)}" data-preview-url="${escapeHtml(info.previewUrl)}" ` +
            `data-preview-download="${escapeHtml(info.downloadUrl)}">👁 Preview</button>`
          );
        },
      },
    });
    markedReady = true;
  }

  const BLOCKED_TAGS = 'script,style,iframe,object,embed,link,meta,form,base,frame,frameset';

  /** Strip active content from rendered markdown (model output is untrusted). */
  function sanitizeHtml(html) {
    const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
    doc.body.querySelectorAll(BLOCKED_TAGS).forEach(n => n.remove());
    doc.body.querySelectorAll('*').forEach(n => {
      for (const attr of [...n.attributes]) {
        const name = attr.name.toLowerCase();
        const val = attr.value.trim().toLowerCase();
        if (name.startsWith('on') || name === 'srcdoc' || name === 'style') {
          n.removeAttribute(attr.name);
        } else if (['href', 'src', 'xlink:href', 'action'].includes(name)) {
          const safeData = n.tagName === 'IMG' && /^data:image\/(png|jpe?g|gif|webp);/.test(val);
          if (/^(javascript|vbscript|data):/.test(val) && !safeData) n.removeAttribute(attr.name);
        }
      }
      if (n.tagName === 'A') {
        n.setAttribute('target', '_blank');
        n.setAttribute('rel', 'noopener noreferrer');
      }
      if (n.tagName === 'IMG' && n.hasAttribute('src')) {
        const next = toWorkspaceFileUrl(n.getAttribute('src'));
        if (next !== n.getAttribute('src')) n.setAttribute('src', next);
      }
    });
    return doc.body.innerHTML;
  }

  function renderMarkdown(text) {
    initMarked();
    const normalized = promoteBareMermaidFences(rewriteLocalPathsInMarkdown(text || ''));
    if (markedReady && marked.parse) {
      try {
        return sanitizeHtml(marked.parse(normalized));
      } catch {
        /* fall through */
      }
    }
    return escapeHtml(normalized).replace(/\n/g, '<br>');
  }

  function currentMermaidTheme() {
    return document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'default';
  }

  function initMermaid(force) {
    if (typeof mermaid === 'undefined') return false;
    const theme = currentMermaidTheme();
    if (!force && mermaidReady && mermaidActiveTheme === theme) return true;
    try {
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        htmlLabels: false,
        maxTextSize: 50_000,
        maxEdges: 200,
        theme,
        fontFamily: 'var(--sans, system-ui, sans-serif)',
      });
      mermaidReady = true;
      mermaidActiveTheme = theme;
    } catch {
      mermaidReady = false;
      mermaidActiveTheme = null;
    }
    return mermaidReady;
  }

  function chatMessagesRoot() {
    return $('chat-messages') || document;
  }

  async function refreshMermaidDiagramsForTheme() {
    if (typeof mermaid === 'undefined') return;
    const root = chatMessagesRoot();
    const done = root.querySelectorAll('.chat-mermaid-block.chat-mermaid-done');
    if (!done.length) {
      mermaidReady = false;
      mermaidActiveTheme = null;
      initMermaid(true);
      return;
    }
    if (!initMermaid(true)) return;
    done.forEach(block => {
      block.classList.remove('chat-mermaid-done', 'chat-mermaid-error', 'chat-mermaid-too-large');
      const diagramEl = block.querySelector('.chat-mermaid-diagram');
      const fallback = block.querySelector('.chat-mermaid-fallback');
      if (diagramEl) {
        diagramEl.innerHTML = '';
        diagramEl.setAttribute('aria-busy', 'true');
      }
      if (fallback) fallback.hidden = true;
      block.setAttribute('data-mermaid-pending', '1');
    });
    await renderMermaidInRoot(root);
  }

  /** Strip active content from Mermaid-generated SVG before inline display. */
  function sanitizeMermaidSvg(svg) {
    if (typeof mermaidUtils.sanitizeMermaidSvg === 'function') {
      return mermaidUtils.sanitizeMermaidSvg(svg);
    }
    return svg || '';
  }

  function isMeaningfulMermaidSvg(svg) {
    if (typeof mermaidUtils.isMeaningfulMermaidSvg === 'function') {
      return mermaidUtils.isMeaningfulMermaidSvg(svg);
    }
    return !!svg && svg.length > 80;
  }

  function showMermaidFallback(block, diagramEl, fallback, message) {
    block.classList.add('chat-mermaid-error');
    if (fallback) fallback.hidden = false;
    if (diagramEl) {
      if (message) {
        diagramEl.innerHTML = `<p class="chat-mermaid-load-hint muted-text">${escapeHtml(message)}</p>`;
      } else {
        diagramEl.innerHTML = '';
      }
      diagramEl.removeAttribute('aria-busy');
    }
    block.removeAttribute('data-mermaid-pending');
  }

  async function renderMermaidInRoot(root) {
    if (typeof mermaid === 'undefined') {
      root.querySelectorAll('.chat-mermaid-block[data-mermaid-pending="1"]').forEach(block => {
        showMermaidFallback(
          block,
          block.querySelector('.chat-mermaid-diagram'),
          block.querySelector('.chat-mermaid-fallback'),
          'Mermaid failed to load. Hard-refresh or check /static/vendor/mermaid.min.js.',
        );
      });
      return;
    }
    if (!initMermaid()) {
      root.querySelectorAll('.chat-mermaid-block[data-mermaid-pending="1"]').forEach(block => {
        showMermaidFallback(
          block,
          block.querySelector('.chat-mermaid-diagram'),
          block.querySelector('.chat-mermaid-fallback'),
          null,
        );
      });
      return;
    }
    const blocks = [...root.querySelectorAll('.chat-mermaid-block[data-mermaid-pending="1"]')];
    let rendered = 0;
    for (const block of blocks) {
      const srcEl = block.querySelector('.chat-mermaid-src');
      const diagramEl = block.querySelector('.chat-mermaid-diagram');
      const fallback = block.querySelector('.chat-mermaid-fallback');
      if (!srcEl || !diagramEl) {
        block.removeAttribute('data-mermaid-pending');
        continue;
      }
      const source = prepareMermaidSource(srcEl.textContent || '').trim();
      if (!source) {
        block.removeAttribute('data-mermaid-pending');
        continue;
      }
      if (rendered >= MAX_MERMAID_PER_MESSAGE || source.length > MAX_MERMAID_CHARS) {
        block.classList.add('chat-mermaid-too-large');
        if (fallback) fallback.hidden = false;
        diagramEl.innerHTML = '';
        diagramEl.removeAttribute('aria-busy');
        block.removeAttribute('data-mermaid-pending');
        continue;
      }
      rendered += 1;
      const id = `chat-mmd-${++mermaidIdSeq}`;
      try {
        const out = await mermaid.render(id, source);
        const clean = sanitizeMermaidSvg(out.svg);
        if (!clean || !isMeaningfulMermaidSvg(clean)) throw new Error('empty_svg');
        diagramEl.innerHTML = clean;
        if (typeof out.bindFunctions === 'function') {
          try {
            out.bindFunctions(diagramEl.querySelector('svg'));
          } catch {
            /* non-interactive diagrams */
          }
        }
        if (fallback) fallback.hidden = true;
        block.classList.add('chat-mermaid-done');
      } catch (err) {
        showMermaidFallback(block, diagramEl, fallback, null);
        if (typeof console !== 'undefined' && console.debug) {
          console.debug('[chat-mermaid]', err?.message || err, source.slice(0, 120));
        }
      }
      diagramEl.removeAttribute('aria-busy');
      block.removeAttribute('data-mermaid-pending');
    }
    wireMermaidZoomButtons(root);
  }

  function wireMermaidDiagrams(root) {
    wireMermaidZoomButtons(root);
    if (!root?.querySelector?.('.chat-mermaid-block[data-mermaid-pending="1"]')) return;
    void renderMermaidInRoot(root);
  }

  /** Cheap live preview while tokens stream (full markdown runs once on completion). */
  function renderStreamingBubbleHtml(text) {
    return escapeHtml(text || '').replace(/\n/g, '<br>');
  }

  function wireCopyButtons(root) {
    root.querySelectorAll('.chat-code-copy[data-copy]').forEach(btn => {
      if (btn.dataset.wired) return;
      btn.dataset.wired = '1';
      btn.addEventListener('click', async () => {
        const block = btn.closest('.chat-code-block, .chat-mermaid-block');
        const code =
          block?.querySelector('code') ??
          block?.querySelector('.chat-mermaid-src');
        const ok = await copyText(code?.textContent ?? '');
        flash(btn, ok ? 'Copied' : 'Failed');
      });
    });
  }

  // ───────────────────────── threads ─────────────────────────

  function activeThread() {
    return state.threads.find(t => t.id === state.activeId) ?? null;
  }

  function formatContextTokens(n) {
    if (!Number.isFinite(n) || n < 0) return '—';
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`;
    if (n >= 10_000) return `${Math.round(n / 1000)}k`;
    if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
    return String(Math.round(n));
  }

  /**
   * `live` readings arrive while a turn runs and only drive the label; the bar
   * shows the saved usage and takes the last live reading when the turn ends.
   */
  function applyContextUsageToThread(thread, usage, live = false) {
    if (!thread || !usage) return;
    let used = Number(usage.used);
    const size = Number(usage.size);
    if (!Number.isFinite(used) || !Number.isFinite(size)) return;
    const saved = thread.contextWindowUsage;
    const prev = live ? thread.liveContextUsage || saved : saved;
    // ACP announces the window with used=0 when each turn's session starts.
    if (used === 0 && prev?.used > 0) used = prev.used;
    const next = {
      used,
      size,
      cost: Number.isFinite(Number(usage.cost)) ? Number(usage.cost) : undefined,
      updatedAt: usage.updatedAt || Date.now(),
      source: usage.source === 'acp' ? 'acp' : usage.source === 'estimate' ? 'estimate' : prev?.source,
    };
    if (live) thread.liveContextUsage = next;
    else thread.contextWindowUsage = next;
  }

  function commitLiveContextUsage(thread) {
    if (!thread?.liveContextUsage) return;
    thread.contextWindowUsage = thread.liveContextUsage;
    delete thread.liveContextUsage;
    if (thread.id === state.activeId) renderContextUsage();
  }

  function contextUsagePct(usage) {
    if (!usage || !(usage.size > 0)) return 0;
    return Math.min(100, Math.max(0, (usage.used / usage.size) * 100));
  }

  function renderContextUsage() {
    const wrap = $('chat-context-usage');
    const fill = $('chat-context-usage-fill');
    const label = $('chat-context-usage-label');
    if (!wrap || !fill || !label) return;
    const thread = activeThread();
    const saved = thread?.contextWindowUsage;
    const live = isBusy(thread) ? thread?.liveContextUsage : null;
    const shown = live || saved;
    if (!shown || !shown.size) {
      wrap.classList.add('hidden');
      wrap.hidden = true;
      return;
    }
    fill.style.width = `${contextUsagePct(saved).toFixed(1)}%`;
    const pct = contextUsagePct(shown);
    const approx = shown.source === 'estimate' ? '~' : '';
    label.textContent = `Context ${approx}${formatContextTokens(shown.used)} / ${formatContextTokens(shown.size)} · ${pct.toFixed(1)}%`;
    wrap.classList.remove('hidden');
    wrap.hidden = false;
    wrap.title = live
      ? 'Label: live usage reported by the CLI for the running turn. Bar: saved session usage; it catches up when the turn ends.'
      : shown.source === 'estimate'
        ? 'Estimated from conversation size (Cursor CLI does not yet send ACP usage_update). Replaced automatically when the CLI reports usage.'
        : 'Model-reported context window usage for this session';
  }

  function isBusy(thread = activeThread()) {
    return !!thread && state.streams.has(thread.id);
  }

  /** Option groups: runs of consecutive candidate replies to one prompt. */
  function candidateGroups(thread) {
    const groups = [];
    let cur = null;
    for (const m of thread?.messages || []) {
      if (m.role === 'assistant' && m.candidate) {
        if (!cur) groups.push((cur = []));
        cur.push(m);
      } else {
        cur = null;
      }
    }
    return groups;
  }

  /** Regenerate options: a group that has no picked option yet blocks sending. */
  function hasPendingPick(thread = activeThread()) {
    return candidateGroups(thread).some(g => !g.some(m => m.picked));
  }

  /** A lone option has nothing to be compared with, so it becomes a normal reply. */
  function settleCandidates(thread) {
    for (const g of candidateGroups(thread)) {
      if (g.length > 1 || g.some(m => m.streaming)) continue;
      for (const m of g) {
        delete m.candidate;
        delete m.picked;
      }
    }
  }

  /** Unpicked options stay in the thread (and store) but are not sent to the model as history. */
  function isUnpickedCandidate(m) {
    return !!m.candidate && !m.picked;
  }

  /** True when `m` is the final message once unpicked options are ignored (a picked option may precede dimmed ones). */
  function isLastLiveReply(thread, m) {
    for (let i = thread.messages.length - 1; i >= 0; i--) {
      if (!isUnpickedCandidate(thread.messages[i])) return thread.messages[i] === m;
    }
    return false;
  }

  /** Continue the conversation with `chosen`; the other options are kept, dimmed, until deleted. */
  function pickCandidate(chosen) {
    const thread = activeThread();
    if (!thread || isBusy(thread) || !chosen?.candidate) return;
    const group = candidateGroups(thread).find(g => g.includes(chosen));
    if (!group) return;
    for (const m of group) delete m.picked;
    chosen.picked = true;
    touch(thread);
    markThreadDirty(thread.id);
    renderMessages();
    renderComposerState();
    $('chat-input')?.focus();
  }

  function deleteCandidate(target) {
    const thread = activeThread();
    if (!thread || isBusy(thread) || !target?.candidate) return;
    const idx = thread.messages.indexOf(target);
    if (idx < 0) return;
    thread.messages.splice(idx, 1);
    settleCandidates(thread);
    touch(thread);
    markThreadDirty(thread.id);
    renderMessages();
    renderComposerState();
  }

  function warnPendingPick(thread) {
    if (!hasPendingPick(thread)) return false;
    toast('Choose a response with ✓ before continuing');
    return true;
  }

  function finalizeInterruptedMessages(threads, activeGenerationIds = new Set()) {
    for (const t of threads) {
      if (activeGenerationIds.has(t.id)) continue;
      for (const m of t.messages || []) {
        if (m.streaming) {
          m.streaming = false;
          delete m.queuePosition;
          m.error = true;
          m.errorDetail = INTERRUPTED_DETAIL;
          if (!m.content) m.content = '(interrupted)';
        }
      }
    }
  }

  /**
   * Stored `streaming` messages that no live generation backs (any workspace, any load time).
   * Returns the thread's running generation when one exists but this page has no stream for it.
   */
  async function finalizeOrphanedStreams(thread) {
    if (state.streams.has(thread.id) || !(thread.messages || []).some(m => m.streaming)) return null;
    const active = await fetchActiveGenerations();
    for (const gen of active) noteGenerationWorkspace(gen);
    finalizeInterruptedMessages([thread], new Set(active.map(g => g.threadId)));
    return active.find(g => g.threadId === thread.id && g.status === 'running') ?? null;
  }

  /** Reconnect races can mark a successful reply with errorDetail "not_found". */
  function isBenignGenerationError(detail) {
    return String(detail || '').trim() === 'not_found';
  }

  function sanitizeAssistantMessage(m) {
    if (m?.role !== 'assistant') return false;
    const detail = (m.errorDetail || '').trim();
    if (m.error && isBenignGenerationError(detail) && m.content?.trim()) {
      m.error = false;
      delete m.errorDetail;
      return true;
    }
    return false;
  }

  function sanitizeThreadMessages(thread) {
    let changed = false;
    for (const m of thread?.messages || []) {
      if (sanitizeAssistantMessage(m)) changed = true;
    }
    return changed;
  }

  async function fetchActiveGenerations() {
    try {
      const r = await apiFetch('/api/chat/generations');
      if (!r.ok) return [];
      const data = await r.json();
      return Array.isArray(data.active) ? data.active : [];
    } catch {
      return [];
    }
  }

  function catalogEntry(id) {
    return state.sessionCatalog.find(s => s.id === id) ?? null;
  }

  function isReadOnlySession(id = state.activeId) {
    const entry = catalogEntry(id);
    return !!entry && entry.readOnly;
  }

  function activeSessionMeta() {
    return catalogEntry(state.activeId);
  }

  async function migrateLocalThreadsIfNeeded() {
    try {
      if (localStorage.getItem(MIGRATED_KEY)) return;
      const raw = localStorage.getItem(THREADS_KEY);
      if (!raw) {
        localStorage.setItem(MIGRATED_KEY, '1');
        return;
      }
      const threads = JSON.parse(raw);
      if (!Array.isArray(threads) || !threads.length) {
        localStorage.setItem(MIGRATED_KEY, '1');
        return;
      }
      const r = await apiFetch('/api/chat/migrate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ threads }),
      });
      if (r.ok) {
        const data = await r.json();
        if (data.merged > 0) toast(`Imported ${data.merged} chat(s) from this browser`);
      }
      localStorage.setItem(MIGRATED_KEY, '1');
    } catch {
      /* ignore migration errors */
    }
  }

  function loadFolds() {
    try {
      const raw = JSON.parse(localStorage.getItem(FOLDS_KEY) || '{}');
      return {
        workspaces: raw.workspaces && typeof raw.workspaces === 'object' ? raw.workspaces : {},
        expanded: raw.expanded && typeof raw.expanded === 'object' ? raw.expanded : {},
        groups: raw.groups && typeof raw.groups === 'object' ? raw.groups : {},
      };
    } catch {
      return { workspaces: {}, expanded: {}, groups: {} };
    }
  }

  function saveFolds() {
    try { localStorage.setItem(FOLDS_KEY, JSON.stringify(state.folds)); } catch { /* ignore */ }
  }

  function isWorkspaceCollapsed(id) {
    if (state.searchQuery.trim() || state.sourceFilter) return false;
    if (state.folds.workspaces[id]) return true;
    if (state.folds.expanded[id]) return false;
    return id !== state.currentWorkspaceId;
  }

  function setWorkspaceCollapsed(id, collapsed) {
    if (collapsed) {
      state.folds.workspaces[id] = true;
      delete state.folds.expanded[id];
    } else {
      delete state.folds.workspaces[id];
      state.folds.expanded[id] = true;
    }
    saveFolds();
  }

  function groupKey(workspaceId, label) {
    return `${workspaceId}:${label}`;
  }

  function isGroupCollapsed(workspaceId, label) {
    if (state.searchQuery.trim() || state.sourceFilter) return false;
    return !!state.folds.groups[groupKey(workspaceId, label)];
  }

  function noteGenerationWorkspace(gen) {
    if (gen?.threadId && gen.workspaceId) state.generationWorkspaces.set(gen.threadId, gen.workspaceId);
  }

  const BUSY_TITLES = { generating: 'Generating…', reviewing: 'Reviewing…' };

  /** 'generating' while a reply streams, 'reviewing' while a review of one of its replies runs, else null. */
  function threadBusyKind(threadId) {
    if (state.streams.has(threadId)) return 'generating';
    for (const meta of reviewPending.values()) if (meta.threadId === threadId) return 'reviewing';
    return null;
  }

  function threadWorkspaceId(threadId) {
    return state.threads.find(t => t.id === threadId)?.workspaceId
      || state.generationWorkspaces.get(threadId)
      || state.sessionCatalog.find(s => s.id === threadId)?.workspaceId;
  }

  /** Busiest kind among the given thread ids; generating wins over reviewing. */
  function aggregateBusyKind(threadIds) {
    let kind = null;
    for (const id of threadIds) {
      const k = threadBusyKind(id);
      if (k === 'generating') return k;
      if (k) kind = k;
    }
    return kind;
  }

  function workspaceBusyKind(id) {
    const ids = [...state.streams.keys(), ...[...reviewPending.values()].map(meta => meta.threadId)];
    return aggregateBusyKind(ids.filter(threadId => threadWorkspaceId(threadId) === id));
  }

  function busyDotClass(kind, extra) {
    return 'chat-thread-busy' + (kind === 'reviewing' ? ' reviewing' : '') + (extra ? ' ' + extra : '');
  }

  function sessionsForWorkspace(id) {
    return state.sessionCatalog.filter(s => s.workspaceId === id);
  }

  function applyWorkspacePayload(id, data) {
    const compactList = data.compact === true;
    const sessions = (Array.isArray(data.sessions) ? data.sessions : [])
      .map(s => ({ ...s, workspaceId: id }));
    const serverIds = new Set(sessions.map(s => s.id));
    const localOnly = state.sessionCatalog.filter(s =>
      s.workspaceId === id && !serverIds.has(s.id) && !s.readOnly && (s.id === state.activeId || state.dirtyThreadIds.has(s.id)),
    );
    state.sessionCatalog = state.sessionCatalog.filter(s => s.workspaceId !== id).concat(sessions, localOnly);
    const incoming = Array.isArray(data.threads) ? data.threads : [];
    const incomingIds = new Set(incoming.map(t => t.id));
    // Read-only API/CLI sessions are never in `data.threads`; their messages are fetched on demand, so keep them loaded.
    const readOnlyIds = new Set(sessions.filter(s => s.readOnly).map(s => s.id));
    state.threads = state.threads.filter(t =>
      t.workspaceId !== id || incomingIds.has(t.id) || readOnlyIds.has(t.id)
        || state.dirtyThreadIds.has(t.id) || state.streams.has(t.id),
    );
    for (const raw of incoming) {
      if (state.streams.has(raw.id) || state.dirtyThreadIds.has(raw.id)) {
        const existing = state.threads.find(t => t.id === raw.id);
        if (existing) existing.workspaceId = id;
        continue;
      }
      mergeServerWebThread({ ...raw, workspaceId: id }, compactList, id);
    }
    state.threads.forEach(t => {
      if (t.workspaceId !== id) return;
      rehydrateThreadAttachments(t);
      sanitizeThreadMessages(t);
    });
    state.activeByWorkspace[id] = data.activeId ?? null;
    state.loadedWorkspaces.add(id);
  }

  async function pullWorkspace(id) {
    const inflight = state.workspaceLoads.get(id);
    if (inflight) return inflight;
    const firstLoad = !state.loadedWorkspaces.has(id);
    if (firstLoad) {
      state.workspaceLoadFailed.delete(id);
      state.loadingWorkspaces.add(id);
    }
    const task = (async () => {
      try {
        const r = await apiFetch(`/api/chat/threads?compact=1&workspaceId=${encodeURIComponent(id)}`);
        if (!r.ok) throw new Error(String(r.status));
        const data = await r.json();
        applyWorkspacePayload(id, data);
        return data;
      } catch (err) {
        if (firstLoad) state.workspaceLoadFailed.add(id);
        throw err;
      } finally {
        state.workspaceLoads.delete(id);
        if (firstLoad) state.loadingWorkspaces.delete(id);
      }
    })();
    state.workspaceLoads.set(id, task);
    return task;
  }

  /** Start a first load if this expanded workspace has no session list yet. */
  function queueWorkspaceLoad(id) {
    if (state.loadedWorkspaces.has(id) || state.loadingWorkspaces.has(id) || state.workspaceLoadFailed.has(id)) return;
    void pullWorkspace(id).then(() => renderThreadList()).catch(() => renderThreadList());
  }

  function workspaceLoadingItem() {
    return el('li', { class: 'chat-thread-empty chat-thread-loading' },
      el('progress', { class: 'loading-spinner', 'aria-label': 'Loading chats' }),
    );
  }

  async function loadUnloadedWorkspaces() {
    const missing = state.workspaces.filter(w => !state.loadedWorkspaces.has(w.id));
    await Promise.all(missing.map(w => pullWorkspace(w.id).catch(() => undefined)));
  }

  async function loadThreads() {
    try {
      state.folds = loadFolds();
      await migrateLocalThreadsIfNeeded();
      const [wsRes, activeGens] = await Promise.all([
        apiFetch('/api/workspaces'),
        fetchActiveGenerations(),
      ]);
      if (!wsRes.ok) throw new Error(String(wsRes.status));
      const wsData = await wsRes.json();
      state.workspaces = Array.isArray(wsData.workspaces) && wsData.workspaces.length
        ? wsData.workspaces
        : [{ id: 'default', name: 'Default', dirName: null, isDefault: true }];
      state.apiWorkspaceId = typeof wsData.apiWorkspaceId === 'string' ? wsData.apiWorkspaceId : 'default';
      let current = localStorage.getItem(CURRENT_WS_KEY) || 'default';
      if (!state.workspaces.some(w => w.id === current)) current = 'default';
      state.currentWorkspaceId = current;
      try { localStorage.setItem(CURRENT_WS_KEY, current); } catch { /* ignore */ }
      for (const gen of activeGens) noteGenerationWorkspace(gen);
      await pullWorkspace(current);
      const activeIds = new Set(activeGens.map(g => g.threadId));
      finalizeInterruptedMessages(state.threads, activeIds);
      for (const gen of activeGens) applyGenerationSnapshot(gen);
      const inWorkspace = state.sessionCatalog.filter(s => s.workspaceId === current);
      state.activeId = state.activeByWorkspace[current]
        || state.threads.find(t => t.workspaceId === current)?.id
        || inWorkspace[0]?.id
        || null;
      state.threadsLoaded = true;
      for (const t of state.threads) updateSessionSnapshot(t.id);
      if (state.activeId) updateSessionSnapshot(state.activeId);
      return activeGens;
    } catch {
      state.sessionCatalog = [];
      state.threads = [];
      state.activeId = null;
      state.threadsLoaded = true;
      toast('Could not load chats from server');
      return [];
    }
  }

  function applyGenerationSnapshot(gen) {
    const thread = state.threads.find(t => t.id === gen.threadId);
    if (!thread) return;
    let msg = thread.messages[thread.messages.length - 1];
    if (!msg || msg.role !== 'assistant') {
      msg = { role: 'assistant', content: '', streaming: true };
      thread.messages.push(msg);
    }
    msg.content = gen.content || msg.content || '';
    if (gen.reasoning) msg.reasoning = gen.reasoning;
    msg.streaming = gen.status === 'running';
    if (gen.status === 'error') {
      msg.error = true;
      if (gen.error) msg.errorDetail = gen.error;
      if (!msg.content?.trim()) msg.content = gen.error || 'Generation failed';
    }
    if (gen.contextWindowUsage) {
      applyContextUsageToThread(thread, gen.contextWindowUsage, gen.status === 'running');
    }
    setQueuePosition(msg, gen.queuePosition);
  }

  /** Web chat waits in the account's concurrency queue; 0/undefined = running. */
  function setQueuePosition(msg, position) {
    if (position > 0) msg.queuePosition = position;
    else delete msg.queuePosition;
  }

  function markThreadDirty(id) {
    if (!id || isReadOnlySession(id)) return;
    state.dirtyThreadIds.add(id);
    schedulePersistThreads();
  }

  function markActiveIdDirty() {
    state.dirtyActiveId = true;
    state.dirtyActiveWorkspaceId = state.currentWorkspaceId || 'default';
    schedulePersistThreads();
  }

  function schedulePersistThreads() {
    if (state.persistTimer) clearTimeout(state.persistTimer);
    state.persistTimer = setTimeout(() => {
      state.persistTimer = null;
      void persistThreads();
    }, 400);
  }

  function dirtyThreadsByWorkspace() {
    const groups = new Map();
    for (const thread of state.threads) {
      if (thread.readOnly || !state.dirtyThreadIds.has(thread.id)) continue;
      const id = thread.workspaceId || state.currentWorkspaceId || 'default';
      if (!groups.has(id)) groups.set(id, []);
      const { liveContextUsage: _live, ...saved } = thread;
      groups.get(id).push({
        ...saved,
        source: 'web',
        title: explicitTitle(thread.title) || null,
      });
    }
    if (state.dirtyActiveId) {
      const id = state.dirtyActiveWorkspaceId || state.currentWorkspaceId || 'default';
      if (!groups.has(id)) groups.set(id, []);
    }
    return groups;
  }

  /** Push only UI metadata / active selection — message bodies come from server + agent chat. */
  async function persistThreads() {
    const groups = dirtyThreadsByWorkspace();
    if (!groups.size) return;
    try {
      for (const [workspaceId, threads] of groups) {
        const body = { workspaceId, threads };
        if (state.dirtyActiveId && workspaceId === (state.dirtyActiveWorkspaceId || state.currentWorkspaceId)) {
          body.activeId = state.activeByWorkspace[workspaceId] ?? state.activeId;
        }
        await apiFetch('/api/chat/threads', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        for (const t of threads) state.dirtyThreadIds.delete(t.id);
      }
      state.dirtyActiveId = false;
      state.dirtyActiveWorkspaceId = null;
    } catch {
      toast('Failed to save chat to server');
    }
  }

  async function refreshSessionCatalog() {
    if (state.renameCount) return;
    try {
      const ids = state.loadedWorkspaces.size
        ? [...state.loadedWorkspaces]
        : [state.currentWorkspaceId || 'default'];
      for (const id of ids) await pullWorkspace(id);
      renderThreadList();
    } catch {
      /* ignore */
    }
  }

  function mergeServerWebThread(serverThread, compact = false, workspaceId = state.currentWorkspaceId) {
    if (!serverThread?.id || state.streams.has(serverThread.id)) return false;
    const idx = state.threads.findIndex(t => t.id === serverThread.id);
    const entry = catalogEntry(serverThread.id);
    const local = idx >= 0 ? state.threads[idx] : null;

    if (compact) {
      if (!local) {
        const stub = {
          id: serverThread.id,
          source: 'web',
          workspaceId,
          title: explicitTitle(serverThread.title) || explicitTitle(entry?.title) || null,
          pinned: serverThread.pinned ?? entry?.pinned ?? false,
          createdAt: serverThread.createdAt ?? entry?.createdAt ?? Date.now(),
          updatedAt: serverThread.updatedAt ?? entry?.updatedAt ?? Date.now(),
          model: serverThread.model ?? entry?.model ?? '',
          mode: serverThread.mode ?? entry?.mode ?? '',
          messages: [],
          readOnly: false,
          contextWindowUsage: serverThread.contextWindowUsage,
        };
        state.threads.push(stub);
        if (entry && serverThread.updatedAt) entry.updatedAt = serverThread.updatedAt;
        return true;
      }
      if ((local.updatedAt ?? 0) > (serverThread.updatedAt ?? 0)) {
        return repairAutoTitle(local, entry);
      }
      local.workspaceId = workspaceId;
      const incomingTitle = explicitTitle(serverThread.title);
      if (incomingTitle) local.title = incomingTitle;
      else if (!explicitTitle(local.title)) local.title = null;
      local.pinned = serverThread.pinned ?? local.pinned;
      local.model = serverThread.model ?? local.model;
      local.mode = serverThread.mode ?? local.mode;
      local.updatedAt = Math.max(local.updatedAt ?? 0, serverThread.updatedAt ?? 0);
      if (entry) {
        const next = explicitTitle(local.title) || explicitTitle(entry.title) || titleFromThreadMessages(local);
        if (next) entry.title = next;
        entry.pinned = local.pinned;
        if (serverThread.updatedAt) entry.updatedAt = serverThread.updatedAt;
      }
      return true;
    }

    if (local && (local.updatedAt ?? 0) > (serverThread.updatedAt ?? 0)) {
      return repairAutoTitle(local, entry);
    }

    const merged = {
      ...serverThread,
      source: 'web',
      workspaceId,
      readOnly: false,
      messages: Array.isArray(serverThread.messages) ? serverThread.messages : [],
    };
    if (!explicitTitle(merged.title)) merged.title = null;
    if (idx >= 0) state.threads[idx] = merged;
    else state.threads.push(merged);
    rehydrateThreadAttachments(merged);
    sanitizeThreadMessages(merged);

    if (entry) {
      entry.updatedAt = merged.updatedAt;
      entry.messageCount = countStableMessages(merged.messages);
      const title = explicitTitle(merged.title) || explicitTitle(entry.title) || titleFromThreadMessages(merged);
      if (title) entry.title = title;
    }
    return true;
  }

  function mergeServerWebThreads(serverThreads, compact = false, workspaceId = state.currentWorkspaceId) {
    let changed = false;
    for (const t of serverThreads || []) {
      if (mergeServerWebThread(t, compact, workspaceId)) changed = true;
    }
    return changed;
  }

  async function fetchAndApplySession(id) {
    const entry = catalogEntry(id);
    try {
      const r = await apiFetch(`/api/chat/threads/${encodeURIComponent(id)}`);
      if (!r.ok) return false;
      const body = await r.json();
      const session = body.session;
      if (!session) return false;

      const messages = session.messages || [];
      const thread = {
        id,
        source: entry?.source || session.source || 'web',
        workspaceId: entry?.workspaceId || state.currentWorkspaceId,
        title: explicitTitle(session.title) || null,
        pinned: entry?.pinned ?? session.pinned ?? false,
        createdAt: entry?.createdAt ?? session.createdAt ?? Date.now(),
        updatedAt: session.updatedAt ?? entry?.updatedAt ?? Date.now(),
        model: entry?.model ?? session.model ?? '',
        mode: entry?.mode ?? session.mode ?? '',
        messages,
        readOnly: entry?.readOnly ?? session.readOnly ?? true,
        contextWindowUsage: session.contextWindowUsage,
      };

      const runningGen = thread.readOnly ? null : await finalizeOrphanedStreams(thread);
      const idx = state.threads.findIndex(t => t.id === id);
      const existing = idx >= 0 ? state.threads[idx] : null;
      if (existing && state.streams.has(id)) {
        // runGenerationStream holds the existing thread and its last message; keep both objects.
        const live = existing.messages[existing.messages.length - 1];
        if (live?.role === 'assistant' && live.streaming) {
          if (messages[messages.length - 1]?.role === 'assistant') messages[messages.length - 1] = live;
          else messages.push(live);
        }
        Object.assign(existing, thread);
        rehydrateThreadAttachments(existing);
      } else {
        if (existing) state.threads[idx] = thread;
        else state.threads.push(thread);
        rehydrateThreadAttachments(thread);
        if (runningGen) void reconnectActiveGenerations([runningGen]);
      }

      if (entry) {
        entry.updatedAt = thread.updatedAt;
        entry.messageCount = countStableMessages(messages);
        const title = explicitTitle(thread.title) || explicitTitle(entry.title) || titleFromThreadMessages(thread);
        if (title) entry.title = title;
      }
      updateSessionSnapshot(id);
      return true;
    } catch {
      return false;
    }
  }

  async function syncActiveSession(data, compact = false) {
    const id = state.activeId;
    if (!id || state.streams.has(id) || state.editingIdx != null || state.persistTimer) return;

    const entry = (data.sessions || []).find(s => s.id === id) ?? catalogEntry(id);
    const serverThread = (data.threads || []).find(t => t.id === id);
    const local = state.threads.find(t => t.id === id);
    const snap = state.sessionSnapshots.get(id);
    const serverHasMessages = !!serverThread && Array.isArray(serverThread.messages);

    const serverUpdatedAt = Math.max(serverThread?.updatedAt ?? 0, entry?.updatedAt ?? 0);
    const serverMsgCount = serverHasMessages && !compact
      ? countStableMessages(serverThread.messages)
      : (entry?.messageCount ?? (serverHasMessages ? countStableMessages(serverThread.messages) : 0));

    const localUpdatedAt = Math.max(snap?.updatedAt ?? 0, local?.updatedAt ?? 0);
    const localMsgCount = snap?.messageCount ?? countStableMessages(local?.messages);

    const stale =
      serverUpdatedAt > localUpdatedAt ||
      (serverUpdatedAt === localUpdatedAt && serverMsgCount !== localMsgCount);
    if (!stale) return;

    let changed = false;
    if (entry?.readOnly || !serverThread) {
      changed = await fetchAndApplySession(id);
    } else if (compact || !serverHasMessages) {
      changed = await fetchAndApplySession(id);
    } else {
      changed = mergeServerWebThread(serverThread, false);
    }

    if (changed) {
      updateSessionSnapshot(id);
      renderMessages();
      renderToolbar();
      renderThreadList();
    }
  }

  /** Drop every client-side trace of a workspace that no longer exists on the server. */
  function forgetWorkspaceLocally(id) {
    for (const t of state.threads) {
      if (t.workspaceId === id) state.streams.get(t.id)?.abort();
    }
    state.workspaces = state.workspaces.filter(w => w.id !== id);
    state.threads = state.threads.filter(t => t.workspaceId !== id);
    state.sessionCatalog = state.sessionCatalog.filter(s => s.workspaceId !== id);
    state.loadedWorkspaces.delete(id);
    delete state.activeByWorkspace[id];
    delete state.folds.workspaces[id];
    delete state.folds.expanded[id];
    saveFolds();
  }

  /**
   * Pick up workspaces created, renamed or deleted by other clients.
   * Returns true when the sidebar list changed.
   */
  async function refreshWorkspaceList() {
    const idsBefore = new Set(state.workspaces.map(w => w.id));
    const r = await apiFetch('/api/workspaces');
    if (!r.ok) throw new Error(String(r.status));
    const data = await r.json();
    const incoming = Array.isArray(data.workspaces) ? data.workspaces : [];
    let changed = false;
    const known = new Map(state.workspaces.map(w => [w.id, w]));
    // Only forget workspaces we already knew before the request, so one created locally mid-flight survives.
    const incomingIds = new Set(incoming.map(w => w.id));
    let removedCurrent = false;
    for (const id of idsBefore) {
      if (incomingIds.has(id) || id === 'default') continue;
      if (id === state.currentWorkspaceId) removedCurrent = true;
      forgetWorkspaceLocally(id);
      known.delete(id);
      changed = true;
    }
    for (const ws of incoming) {
      const cur = known.get(ws.id);
      if (!cur) {
        state.workspaces.push(ws);
        changed = true;
      } else {
        if (cur.name !== ws.name) {
          cur.name = ws.name;
          changed = true;
        }
        if (!!cur.archived !== !!ws.archived) {
          cur.archived = !!ws.archived;
          changed = true;
        }
      }
    }
    if (typeof data.apiWorkspaceId === 'string' && data.apiWorkspaceId !== state.apiWorkspaceId) {
      state.apiWorkspaceId = data.apiWorkspaceId;
      changed = true;
    }
    if (removedCurrent) {
      toast('Workspace was deleted elsewhere');
      await activateWorkspace('default');
    }
    return changed;
  }

  async function pollSessionUpdates() {
    if (state.sessionSyncBusy || document.hidden || state.renameCount) return;
    state.sessionSyncBusy = true;
    let ok = false;
    try {
      const workspacesChanged = await refreshWorkspaceList();
      const prevCatalog = state.sessionCatalog;
      const activeGens = await fetchActiveGenerations();
      for (const gen of activeGens) noteGenerationWorkspace(gen);
      const ids = state.loadedWorkspaces.size
        ? [...state.loadedWorkspaces]
        : [state.currentWorkspaceId || 'default'];
      let catalogChanged = false;
      let threadsChanged = false;
      let currentData = null;
      for (const id of ids) {
        const r = await apiFetch(`/api/chat/threads?compact=1&workspaceId=${encodeURIComponent(id)}`);
        if (!r.ok) {
          noteNetworkFailure();
          return;
        }
        const data = await r.json();
        const nextSessions = (Array.isArray(data.sessions) ? data.sessions : [])
          .map(s => ({ ...s, workspaceId: id }));
        const prevSlice = prevCatalog.filter(s => s.workspaceId === id);
        if (sessionCatalogDiffers(prevSlice, nextSessions)) catalogChanged = true;
        applyWorkspacePayload(id, data);
        if (mergeServerWebThreads(data.threads || [], data.compact === true, id)) threadsChanged = true;
        if (id === state.currentWorkspaceId) currentData = data;
      }

      // A rename may have opened while this request was in flight; skip re-rendering so its input survives.
      if (!state.renameCount) {
        if (workspacesChanged || catalogChanged || threadsChanged) renderThreadList();
        if (currentData) await syncActiveSession(currentData, currentData.compact === true);
      }
      await reconnectActiveGenerations(activeGens);
      void refreshReviewJobs();
      ok = true;
    } catch {
      noteNetworkFailure();
    } finally {
      state.sessionSyncBusy = false;
      if (ok) noteNetworkRecovery();
    }
  }

  function onSessionSyncVisibility() {
    if (!document.hidden) void pollSessionUpdates();
  }

  function startSessionSync() {
    if (state.sessionSyncTimer) return;
    state.sessionSyncTimer = setInterval(() => void pollSessionUpdates(), SESSION_SYNC_MS);
    document.addEventListener('visibilitychange', onSessionSyncVisibility);
  }

  function stopSessionSync() {
    if (state.sessionSyncTimer) {
      clearInterval(state.sessionSyncTimer);
      state.sessionSyncTimer = null;
    }
    document.removeEventListener('visibilitychange', onSessionSyncVisibility);
  }

  async function ensureExternalSessionLoaded(id) {
    const entry = catalogEntry(id);
    if (!entry) return;
    if (state.loadingSessionId === id) return;
    const existing = state.threads.find(t => t.id === id);
    const localCount = countStableMessages(existing?.messages);
    const expectCount = entry.messageCount ?? 0;
    if (localCount > 0 && (!expectCount || localCount >= expectCount)) return;
    if (!entry.readOnly && !expectCount && localCount === 0) return;
    state.loadingSessionId = id;
    try {
      const ok = await fetchAndApplySession(id);
      if (!ok) throw new Error('missing session');
      if (state.activeId === id) {
        renderMessages();
        setChatTitle(threadTitle(id));
      }
      renderThreadList();
    } catch {
      toast('Could not load session messages');
    } finally {
      state.loadingSessionId = null;
    }
  }

  function createThread() {
    const now = Date.now();
    const thread = {
      id: uuid(),
      source: 'web',
      workspaceId: state.currentWorkspaceId || 'default',
      title: null,
      pinned: false,
      createdAt: now,
      updatedAt: now,
      model: '',
      mode: '',
      accountConfigDir: activeAccountConfigDir() || '',
      messages: [],
    };
    state.threads.unshift(thread);
    state.sessionCatalog.unshift({
      id: thread.id,
      source: 'web',
      workspaceId: thread.workspaceId,
      title: 'New chat',
      pinned: false,
      createdAt: now,
      updatedAt: now,
      messageCount: 0,
      readOnly: false,
    });
    return thread;
  }

  function ensureActiveThread() {
    if (activeThread()) return activeThread();
    // Reuse an existing empty web thread instead of piling up blanks.
    const blank = state.threads.find(t =>
      t.workspaceId === state.currentWorkspaceId && !t.readOnly && !t.messages.length,
    );
    const t = blank ?? createThread();
    state.activeId = t.id;
    markThreadDirty(t.id);
    markActiveIdDirty();
    return t;
  }

  const PLACEHOLDER_TITLE = 'New chat';

  /** Explicit rename. The sidebar placeholder is not a stored title. */
  function explicitTitle(title) {
    const t = typeof title === 'string' ? title.trim() : '';
    if (!t || t === PLACEHOLDER_TITLE) return '';
    return t;
  }

  function titleFromThreadMessages(thread) {
    const first = thread?.messages?.find(m => m.role === 'user');
    const raw = first?.content?.trim() || first?.attachments?.[0]?.name || '';
    if (!raw) return '';
    const t = raw.replace(/\s+/g, ' ');
    return t.length > 48 ? `${t.slice(0, 48)}…` : t;
  }

  function applyAutoTitle(thread) {
    const entry = catalogEntry(thread?.id);
    if (!thread || !entry || explicitTitle(thread.title) || explicitTitle(entry.title)) return;
    const derived = titleFromThreadMessages(thread);
    if (derived) entry.title = derived;
  }

  /** Drop a sticky placeholder so a newer local copy cannot hide the real title. */
  function repairAutoTitle(thread, entry) {
    let changed = false;
    if (thread && !explicitTitle(thread.title) && thread.title) {
      thread.title = null;
      changed = true;
    }
    if (entry && !explicitTitle(entry.title)) {
      const next = explicitTitle(thread?.title) || titleFromThreadMessages(thread);
      if (next) {
        entry.title = next;
        changed = true;
      }
    }
    return changed;
  }

  function setChatTitle(text) {
    const titleEl = $('chat-title');
    if (!titleEl) return;
    titleEl.textContent = text;
    titleEl.title = text;
  }

  function threadTitle(threadOrId) {
    const thread = typeof threadOrId === 'string'
      ? state.threads.find(t => t.id === threadOrId)
      : threadOrId;
    const entry = typeof threadOrId === 'string' ? catalogEntry(threadOrId) : catalogEntry(thread?.id);
    const custom = explicitTitle(thread?.title);
    if (custom) return custom;
    const fromEntry = explicitTitle(entry?.title);
    if (fromEntry) return fromEntry;
    const fromMessages = titleFromThreadMessages(thread);
    if (fromMessages) return fromMessages;
    return PLACEHOLDER_TITLE;
  }

  function threadMatchesSearch(entry, q) {
    if (!q) return true;
    const needle = q.toLowerCase();
    const title = threadTitle(entry.id);
    if (title.toLowerCase().includes(needle)) return true;
    const thread = state.threads.find(t => t.id === entry.id);
    return thread?.messages?.some(
      m => typeof m.content === 'string' && m.content.toLowerCase().includes(needle),
    );
  }

  function workspaceMatchesSearch(ws, q) {
    if (!q) return false;
    const needle = q.toLowerCase();
    return [ws.name, ws.id].some(
      value => typeof value === 'string' && value.toLowerCase().includes(needle),
    );
  }

  /** Plain string, or string parts with the query wrapped in <mark>. */
  function highlightedText(text, q) {
    const hay = String(text ?? '');
    const needle = q.trim();
    if (!needle) return [hay];
    const lowerNeedle = needle.toLowerCase();
    if (lowerNeedle.length !== needle.length) return [hay];
    const lowerHay = hay.toLowerCase();
    const parts = [];
    let from = 0;
    while (from < hay.length) {
      const idx = lowerHay.indexOf(lowerNeedle, from);
      if (idx < 0) break;
      const end = idx + needle.length;
      if (hay.slice(idx, end).toLowerCase() !== lowerNeedle) break;
      if (idx > from) parts.push(hay.slice(from, idx));
      parts.push(el('mark', { class: 'chat-search-hit' }, hay.slice(idx, end)));
      from = end;
    }
    if (from < hay.length) parts.push(hay.slice(from));
    return parts.length ? parts : [hay];
  }

  function selectThread(id) {
    const entry = catalogEntry(id);
    const thread = state.threads.find(t => t.id === id);
    const workspaceId = entry?.workspaceId || thread?.workspaceId || state.currentWorkspaceId;
    if (workspaceId && workspaceId !== state.currentWorkspaceId) {
      state.currentWorkspaceId = workspaceId;
      try { localStorage.setItem(CURRENT_WS_KEY, workspaceId); } catch { /* ignore */ }
    }
    setWorkspaceCollapsed(workspaceId, false);
    const activityAt = entry?.updatedAt ?? entry?.createdAt ?? thread?.updatedAt ?? Date.now();
    const label = entry?.pinned || thread?.pinned ? 'Pinned' : dayBucket(activityAt);
    delete state.folds.groups[groupKey(workspaceId, label)];
    saveFolds();
    state.activeId = id;
    state.activeByWorkspace[workspaceId] = id;
    state.stickToBottom = true;
    state.editingIdx = null;
    markActiveIdDirty();
    renderAll();
    requestAnimationFrame(() => {
      const node = document.querySelector(`[data-thread-id="${CSS.escape(id)}"]`);
      node?.scrollIntoView({ block: 'nearest' });
    });
    void ensureExternalSessionLoaded(id).then(() => updateSessionSnapshot(id));
    if (isMobileChatLayout()) setSidebar(false);
  }

  function newChat() {
    state.editingIdx = null;
    setWorkspaceCollapsed(state.currentWorkspaceId, false);
    delete state.folds.groups[groupKey(state.currentWorkspaceId, 'Today')];
    saveFolds();
    const t = createThread();
    state.activeId = t.id;
    state.activeByWorkspace[t.workspaceId] = t.id;
    state.stickToBottom = true;
    markThreadDirty(t.id);
    markActiveIdDirty();
    renderAll();
    $('chat-input')?.focus();
    if (isMobileChatLayout()) setSidebar(false);
  }

  async function deleteThread(id) {
    const entry = catalogEntry(id);
    if (entry?.readOnly) {
      toast('External sessions are read-only');
      return;
    }
    const t = state.threads.find(x => x.id === id);
    if (!t) return;
    if (t.messages.length && !confirm(`Delete "${threadTitle(t)}"?`)) return;
    const workspaceId = t.workspaceId || state.currentWorkspaceId;
    const streaming = state.streams.has(id);
    const steps = [
      ...(streaming ? ['Stopping the running generation'] : []),
      'Deleting the chat and its files on the server',
      'Updating the chat list',
    ];
    const progress = showOperationProgress({
      title: 'Deleting chat…',
      hint: `"${threadTitle(t)}" is being removed. This cannot be undone.`,
      steps,
    });
    let stepIdx = 0;
    try {
      await withSessionSyncPaused(async () => {
        if (streaming) {
          progress.step(stepIdx++);
          state.streams.get(id)?.abort();
        }
        progress.step(stepIdx++);
        const qs = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : '';
        const r = await apiFetch(`/api/chat/threads/${encodeURIComponent(id)}${qs}`, { method: 'DELETE' });
        // 404: the chat never reached the server, so only local state needs clearing.
        if (!r.ok && r.status !== 404) throw new Error('Failed to delete on server');

        progress.step(stepIdx++);
        state.threads = state.threads.filter(x => x.id !== id);
        state.sessionCatalog = state.sessionCatalog.filter(x => x.id !== id);
        state.sessionSnapshots.delete(id);
        state.dirtyThreadIds.delete(id);
        if (state.activeId === id) {
          state.activeId = state.sessionCatalog.find(s => s.workspaceId === workspaceId)?.id ?? null;
          state.activeByWorkspace[workspaceId] = state.activeId;
          if (!state.activeId) ensureActiveThread();
        }
        markActiveIdDirty();
        renderAll();
      });
    } catch (e) {
      toast(e.message || 'Failed to delete on server');
    } finally {
      progress.close();
    }
  }

  function syncActiveFilterButton() {
    const btn = $('chat-active-filter');
    if (!btn) return;
    const on = state.recentOnly;
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    const count = state.streams.size;
    let label = btn.querySelector('.chat-foot-btn-label');
    if (!label) {
      btn.textContent = '';
      label = el('span', { class: 'chat-foot-btn-label' });
      btn.appendChild(label);
    }
    label.textContent = on ? 'All' : 'Recent';
    let dot = btn.querySelector('.chat-thread-busy');
    if (count > 0 && !dot) {
      dot = el('span', { class: 'chat-thread-busy chat-foot-btn-dot' });
      btn.insertBefore(dot, label);
    } else if (count === 0 && dot) {
      dot.remove();
    }
    if (dot) dot.title = `${count} active session${count === 1 ? '' : 's'}`;
    btn.classList.toggle('has-active', count > 0);
    btn.title = on
      ? 'Show all sessions'
      : 'Show only sessions from today (workspaces stay visible)';
  }

  function syncShowArchivedButton() {
    const btn = $('chat-show-archived');
    if (!btn) return;
    const on = state.showArchived;
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    btn.title = on ? 'Hide archived workspaces' : 'Show archived workspaces';
    btn.setAttribute('aria-label', btn.title);
  }

  function toggleShowArchived() {
    state.showArchived = !state.showArchived;
    try { localStorage.setItem(SHOW_ARCHIVED_KEY, state.showArchived ? '1' : '0'); } catch { /* ignore */ }
    syncShowArchivedButton();
    renderThreadList();
    if (state.showArchived) void loadUnloadedWorkspaces().then(renderThreadList);
  }

  function toggleActiveFilter() {
    state.recentOnly = !state.recentOnly;
    syncActiveFilterButton();
    renderThreadList();
  }

  function syncSourceFilterButton() {
    const btn = $('chat-source-filter');
    if (!btn) return;
    const f = state.sourceFilter;
    btn.textContent = f ? SOURCE_LABELS[f] : 'Web/API';
    btn.setAttribute('aria-pressed', f ? 'true' : 'false');
    btn.title = f
      ? `Showing only ${SOURCE_LABELS[f]} sessions (click to switch)`
      : 'Filter sessions by source: Web or API (click to cycle)';
  }

  function toggleSourceFilter() {
    state.sourceFilter = state.sourceFilter === '' ? 'web' : state.sourceFilter === 'web' ? 'api' : '';
    syncSourceFilterButton();
    renderThreadList();
  }

  function togglePin(id) {
    if (isReadOnlySession(id)) return;
    const t = state.threads.find(x => x.id === id);
    if (!t) return;
    t.pinned = !t.pinned;
    const entry = catalogEntry(id);
    if (entry) entry.pinned = t.pinned;
    markThreadDirty(id);
    renderThreadList();
  }

  /** Push the finished rename now, then let background sync resume (otherwise it merges the old title back). */
  async function endRename() {
    if (state.persistTimer) {
      clearTimeout(state.persistTimer);
      state.persistTimer = null;
    }
    try {
      await persistThreads();
    } finally {
      state.renameCount = Math.max(0, state.renameCount - 1);
    }
  }

  function startRename(id, titleNode) {
    const t = state.threads.find(x => x.id === id);
    if (!t) return;
    const input = el('input', {
      class: 'chat-thread-rename',
      type: 'text',
      value: threadTitle(t),
      maxlength: '100',
    });
    let done = false;
    state.renameCount++;
    const finish = save => {
      if (done) return;
      done = true;
      if (save) {
        const v = input.value.trim();
        t.title = explicitTitle(v) || null;
        const entry = catalogEntry(id);
        if (entry) entry.title = t.title || titleFromThreadMessages(t) || PLACEHOLDER_TITLE;
        markThreadDirty(id);
      }
      renderThreadList();
      renderToolbar();
      void endRename();
    };
    input.addEventListener('click', e => e.stopPropagation());
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter') finish(true);
      else if (e.key === 'Escape') finish(false);
    });
    input.addEventListener('blur', () => finish(true));
    titleNode.replaceWith(input);
    input.focus();
    input.select();
  }

  function dayBucket(ts) {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const day = 86400000;
    const diff = start.getTime() - ts;
    if (ts >= start.getTime()) return 'Today';
    if (diff <= day) return 'Yesterday';
    if (diff <= 7 * day) return 'Previous 7 days';
    if (diff <= 30 * day) return 'Previous 30 days';
    return 'Older';
  }

  function renderThreadList() {
    syncActiveFilterButton();
    syncSourceFilterButton();
    const list = $('chat-thread-list');
    if (!list) return;
    const q = state.searchQuery.trim();
    const activityAt = s => s.updatedAt ?? s.createdAt ?? 0;
    const todayStart = new Date().setHours(0, 0, 0, 0);
    const nodes = [];
    let anyMatch = false;
    // While a search or the Web/API source filter is active, workspaces/groups are forced open so matches stay visible;
    // the fold controls are disabled rather than dead buttons that write ignored fold state.
    const filtering = !!(q || state.sourceFilter);

    for (const ws of state.workspaces) {
      // Archived workspaces only appear while searching, when "show archived" is on, or while one is open.
      if (ws.archived && !q && !state.showArchived && ws.id !== state.currentWorkspaceId) continue;
      const loaded = state.loadedWorkspaces.has(ws.id);
      const workspaceHit = workspaceMatchesSearch(ws, q);
      const sessions = sessionsForWorkspace(ws.id)
        .filter(s => (s.messageCount > 0 || s.id === state.activeId) && (workspaceHit || threadMatchesSearch(s, q)))
        .filter(s => !state.recentOnly || activityAt(s) >= todayStart)
        .filter(s => !state.sourceFilter || (s.source || 'web') === state.sourceFilter)
        .sort((a, b) => activityAt(b) - activityAt(a));
      if (loaded && !sessions.length && (state.sourceFilter || (q && !workspaceHit))) continue;
      anyMatch = true;
      const collapsed = isWorkspaceCollapsed(ws.id);
      const count = loaded ? sessions.length : null;
      const busy = workspaceBusyKind(ws.id);
      const workspaceTitle = ws.name && ws.name !== ws.id ? `${ws.id}\n${ws.name}` : ws.id;
      const nameBtn = el('button', {
        type: 'button',
        class: 'chat-workspace-name',
        title: workspaceTitle,
        onclick: e => { e.stopPropagation(); void activateWorkspace(ws.id); },
      }, ...highlightedText(ws.name, q));
      const actions = el('span', { class: 'chat-thread-actions' },
        el('button', {
          type: 'button',
          class: 'chat-thread-btn',
          title: 'Rename workspace',
          onclick: e => { e.stopPropagation(); startWorkspaceRename(ws, nameBtn); },
        }, '✎'),
        el('button', {
          type: 'button',
          class: 'chat-thread-btn',
          title: 'Edit workspace (AGENTS.md, API target, review settings)',
          'aria-label': 'Edit workspace',
          onclick: e => { e.stopPropagation(); void editWorkspace(ws); },
        }, '📝'),
        ws.isDefault ? null : el('button', {
          type: 'button',
          class: 'chat-thread-btn',
          title: ws.archived ? 'Unarchive workspace' : 'Archive workspace',
          'aria-label': ws.archived ? 'Unarchive workspace' : 'Archive workspace',
          onclick: e => { e.stopPropagation(); void setWorkspaceArchived(ws, !ws.archived); },
        }, ws.archived ? '📤' : '📦'),
        ws.isDefault || ws.id === ARCHIVE_WORKSPACE_ID ? null : el('button', {
          type: 'button',
          class: 'chat-thread-btn danger',
          title: 'Delete workspace',
          onclick: e => { e.stopPropagation(); void deleteWorkspace(ws.id); },
        }, '×'),
      );
      const row = el('div', {
        class: `chat-workspace-row${ws.id === state.currentWorkspaceId ? ' current' : ''}${busy && collapsed ? ' generating' : ''}${workspaceHit ? ' search-hit' : ''}`,
        'data-workspace-id': ws.id,
        'data-collapsed': collapsed ? '1' : '0',
        title: workspaceTitle,
      },
        el('button', {
          type: 'button',
          class: 'chat-fold',
          title: filtering ? 'Always expanded while filtering' : collapsed ? 'Expand workspace' : 'Collapse workspace',
          'aria-expanded': collapsed ? 'false' : 'true',
          disabled: filtering || undefined,
          onclick: e => { e.stopPropagation(); void toggleWorkspaceFold(ws.id); },
        }, collapsed ? '▶' : '▼'),
        busy && collapsed ? el('button', {
          type: 'button',
          class: busyDotClass(busy, 'chat-fold-busy'),
          title: BUSY_TITLES[busy],
          onclick: e => { e.stopPropagation(); void expandWorkspace(ws.id); },
        }) : null,
        nameBtn,
        ws.id === state.apiWorkspaceId
          ? el('span', { class: 'chat-workspace-api-badge', title: 'API requests run in this workspace' }, 'API')
          : null,
        ws.archived ? el('span', { class: 'chat-workspace-api-badge chat-workspace-archived-badge', title: 'Archived workspace' }, 'Archived') : null,
        count == null ? null : el('span', { class: 'chat-fold-count' }, String(count)),
        actions,
      );
      const body = [];
      if (!collapsed) {
        if (!loaded) queueWorkspaceLoad(ws.id);
        const loadingSessions = !loaded && (state.loadingWorkspaces.has(ws.id) || !state.workspaceLoadFailed.has(ws.id));
        if (loadingSessions) {
          body.push(workspaceLoadingItem());
        } else if (!sessions.length) {
          body.push(el('li', { class: 'chat-thread-empty muted-text' },
            !loaded ? 'Could not load chats' : (state.recentOnly && !q ? 'No chats today' : (q && !workspaceHit) || state.sourceFilter ? 'No matching chats' : 'No chats yet')));
        } else {
          const groups = new Map();
          for (const s of sessions) {
            const label = s.pinned ? 'Pinned' : dayBucket(activityAt(s));
            if (!groups.has(label)) groups.set(label, []);
            groups.get(label).push(s);
          }
          for (const label of GROUP_ORDER) {
            const items = groups.get(label);
            if (!items) continue;
            const groupCollapsed = isGroupCollapsed(ws.id, label);
            const groupBusy = aggregateBusyKind(items.map(s => s.id));
            body.push(el('li', {
              class: `chat-group-row${groupBusy && groupCollapsed ? ' generating' : ''}`,
              'data-group-key': groupKey(ws.id, label),
              onclick: () => { if (!filtering) toggleGroupFold(ws.id, label); },
            },
              el('button', {
                type: 'button',
                class: 'chat-fold',
                title: filtering ? 'Always expanded while filtering' : groupCollapsed ? 'Expand group' : 'Collapse group',
                'aria-expanded': groupCollapsed ? 'false' : 'true',
                disabled: filtering || undefined,
                onclick: e => { e.stopPropagation(); toggleGroupFold(ws.id, label); },
              }, groupCollapsed ? '▶' : '▼'),
              groupBusy && groupCollapsed ? el('button', {
                type: 'button',
                class: busyDotClass(groupBusy, 'chat-fold-busy'),
                title: BUSY_TITLES[groupBusy],
                onclick: e => {
                  e.stopPropagation();
                  delete state.folds.groups[groupKey(ws.id, label)];
                  saveFolds();
                  renderThreadList();
                },
              }) : null,
              el('button', {
                type: 'button',
                class: 'chat-group-label',
                title: filtering ? 'Always expanded while filtering' : undefined,
                disabled: filtering || undefined,
                onclick: e => { e.stopPropagation(); toggleGroupFold(ws.id, label); },
              }, label),
              el('span', { class: 'chat-fold-count' }, String(items.length)),
            ));
            if (!groupCollapsed) {
              for (const s of items) body.push(buildThreadItem(s));
            }
          }
        }
      }
      nodes.push(el('li', { class: 'chat-workspace' },
        row,
        body.length ? el('ul', { class: 'chat-workspace-sessions' }, ...body) : null,
      ));
    }

    if (!nodes.length) {
      list.replaceChildren(el('li', { class: 'chat-thread-empty muted-text' },
        q ? 'No matching chats or workspaces' : state.sourceFilter ? 'No matching chats' : 'No chats yet'));
      return;
    }
    if (q && !anyMatch) {
      list.replaceChildren(el('li', { class: 'chat-thread-empty muted-text' }, 'No matching chats or workspaces'));
      return;
    }
    list.replaceChildren(...nodes);
  }

  async function toggleWorkspaceFold(id) {
    if (state.searchQuery.trim() || state.sourceFilter) return;
    const collapsed = isWorkspaceCollapsed(id);
    setWorkspaceCollapsed(id, !collapsed);
    if (collapsed) state.workspaceLoadFailed.delete(id);
    renderThreadList();
    if (collapsed && !state.loadedWorkspaces.has(id)) {
      const pending = state.workspaceLoads.get(id);
      try { if (pending) await pending; } catch { toast('Could not load workspace'); }
    }
  }

  async function expandWorkspace(id) {
    setWorkspaceCollapsed(id, false);
    state.workspaceLoadFailed.delete(id);
    renderThreadList();
    if (!state.loadedWorkspaces.has(id)) {
      const pending = state.workspaceLoads.get(id);
      try { if (pending) await pending; } catch { toast('Could not load workspace'); }
    }
  }

  async function activateWorkspace(id) {
    if (isWorkspaceCollapsed(id)) setWorkspaceCollapsed(id, false);
    state.workspaceLoadFailed.delete(id);
    if (!state.loadedWorkspaces.has(id)) {
      renderThreadList();
      const pending = state.workspaceLoads.get(id);
      try {
        if (pending) await pending;
        else await pullWorkspace(id);
      } catch {
        toast('Could not load workspace');
        renderThreadList();
        return;
      }
    }
    state.currentWorkspaceId = id;
    try { localStorage.setItem(CURRENT_WS_KEY, id); } catch { /* ignore */ }
    state.activeId = state.activeByWorkspace[id] || null;
    if (!state.activeId) ensureActiveThread();
    renderAll();
    if (state.activeId) void ensureExternalSessionLoaded(state.activeId);
  }

  function toggleGroupFold(workspaceId, label) {
    if (state.searchQuery.trim() || state.sourceFilter) return;
    const key = groupKey(workspaceId, label);
    if (state.folds.groups[key]) delete state.folds.groups[key];
    else state.folds.groups[key] = true;
    saveFolds();
    renderThreadList();
  }

  function startWorkspaceRename(ws, nameNode) {
    const input = el('input', {
      class: 'chat-thread-rename',
      type: 'text',
      value: ws.name,
      maxlength: '64',
    });
    let done = false;
    state.renameCount++;
    const finish = async save => {
      if (done) return;
      done = true;
      const next = input.value.replace(/[\u0000-\u001F\u007F]/g, '').trim();
      try {
        if (save && next && next !== ws.name) {
          const r = await apiFetch(`/api/workspaces/${encodeURIComponent(ws.id)}`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: next }),
          });
          const data = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(data?.error?.message || 'Rename failed');
          ws.name = data.workspace?.name || next;
        }
      } catch (e) {
        toast(e.message || 'Rename failed');
      } finally {
        state.renameCount = Math.max(0, state.renameCount - 1);
      }
      renderThreadList();
    };
    input.addEventListener('click', e => e.stopPropagation());
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter') void finish(true);
      else if (e.key === 'Escape') void finish(false);
    });
    input.addEventListener('blur', () => void finish(true));
    nameNode.replaceWith(input);
    input.focus();
    input.select();
  }

  /**
   * Assigning a long value leaves the caret at the end, so the editor opens on the
   * bottom-right of the file. Pin the caret and both layers (textarea + highlight) to the top-left.
   * Repeated after layout because browsers apply that caret scroll on a later frame.
   */
  function pinMdEditorOrigin(area, pre) {
    let settled = false;
    const stop = () => { settled = true; };
    area.addEventListener('pointerdown', stop, { once: true });
    area.addEventListener('keydown', stop, { once: true });
    const pin = () => {
      if (settled) return;
      if (!area.disabled) {
        try { area.setSelectionRange(0, 0); } catch { /* not focusable yet */ }
      }
      area.scrollTop = 0;
      area.scrollLeft = 0;
      pre.scrollTop = 0;
      pre.scrollLeft = 0;
    };
    pin();
    requestAnimationFrame(() => { pin(); requestAnimationFrame(pin); });
    setTimeout(pin, 0);
  }

  /**
   * Markdown-highlighted textarea (same overlay technique as the AGENTS.md editor) for short prompts.
   * `area` keeps the textarea API; set programmatically with `setValue` so the highlight follows.
   */
  function buildMdPromptEditor(attrs, height) {
    const pre = el('pre', { class: 'chat-md-editor-hl hljs', 'aria-hidden': 'true' });
    const code = el('code', { class: 'language-markdown' });
    pre.appendChild(code);
    const area = el('textarea', { ...attrs, class: 'chat-md-editor-input', spellcheck: 'false', wrap: 'off', autocomplete: 'off' });
    const box = el('div', { class: 'chat-md-editor-box chat-md-prompt-box' }, pre, area);
    box.style.height = height;
    const render = () => { code.innerHTML = highlightCode(area.value, 'markdown') + '\n'; };
    area.addEventListener('input', render);
    area.addEventListener('scroll', () => { pre.scrollTop = area.scrollTop; pre.scrollLeft = area.scrollLeft; });
    const setValue = v => { area.value = v; render(); };
    return { box, area, setValue };
  }

  /**
   * Modal editor for a workspace: its AGENTS.md (a transparent textarea over a highlight.js-rendered <pre>)
   * and whether /v1 API requests run the agent in it.
   */
  async function editWorkspace(ws) {
    const url = `/api/workspaces/${encodeURIComponent(ws.id)}/agents-md`;
    let original = '';
    let backdrop;
    let saving = false;
    const apiOriginal = state.apiWorkspaceId === ws.id;

    const pre = el('pre', { class: 'chat-md-editor-hl hljs', 'aria-hidden': 'true' });
    const code = el('code', { class: 'language-markdown' });
    pre.appendChild(code);
    const area = el('textarea', {
      class: 'chat-md-editor-input',
      spellcheck: 'false',
      wrap: 'off',
      autocomplete: 'off',
      'aria-label': 'AGENTS.md content',
      disabled: true,
      placeholder: 'Loading…',
    });
    const pathNote = el('span', { class: 'chat-md-editor-path mono muted-text' }, '');
    const status = el('span', { class: 'chat-md-editor-status muted-text' }, '');
    const saveBtn = el('button', { type: 'button', class: 'btn small primary', disabled: true }, 'Save');
    const cancelBtn = el('button', { type: 'button', class: 'btn small' }, 'Cancel');
    // The default workspace is the fallback, so it can only be left by picking another workspace.
    const lockedOn = ws.isDefault && apiOriginal;
    const apiLocked = lockedOn || ws.id === ARCHIVE_WORKSPACE_ID;
    const apiCheck = el('input', { type: 'checkbox', class: 'chat-md-editor-api-check', disabled: apiLocked || undefined });
    apiCheck.checked = apiOriginal;
    const apiRow = el('label', { class: 'chat-md-editor-api' },
      apiCheck,
      el('span', {}, 'Use this workspace for API requests'),
      el('span', { class: 'chat-md-editor-hint muted-text' },
        lockedOn
          ? 'Default is used until another workspace is selected'
          : apiLocked
            ? 'Archived Chats cannot be used for API requests'
            : 'Applies to /v1/* calls without an X-Cursor-Workspace header'),
    );

    const render = () => {
      // The trailing newline keeps the last (possibly empty) line the same height as in the textarea.
      code.innerHTML = highlightCode(area.value, 'markdown') + '\n';
    };
    let frame = 0;
    const scheduleRender = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => { frame = 0; render(); });
    };
    const syncScroll = () => {
      pre.scrollTop = area.scrollTop;
      pre.scrollLeft = area.scrollLeft;
    };
    const mdDirty = () => area.value !== original;
    const apiDirty = () => apiCheck.checked !== apiOriginal;
    const rvPane = buildReviewSettingsPane(ws);
    const dirty = () => mdDirty() || apiDirty() || rvPane.isDirty();
    const updateStatus = () => { status.textContent = dirty() ? 'Unsaved changes' : ''; };

    const close = () => {
      document.removeEventListener('keydown', onKey, true);
      if (frame) cancelAnimationFrame(frame);
      backdrop.remove();
    };
    const requestClose = () => {
      if (saving) return;
      if (dirty() && !confirm('Discard unsaved changes to this workspace?')) return;
      close();
    };
    const save = async () => {
      if (saving || area.disabled) return;
      if (!dirty()) { close(); return; }
      saving = true;
      saveBtn.disabled = true;
      apiCheck.disabled = true;
      area.readOnly = true;
      status.textContent = 'Saving…';
      const saved = [];
      try {
        if (mdDirty()) {
          const r = await apiFetch(url, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ content: area.value }),
          });
          const data = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(data?.error?.message || 'Save failed');
          original = area.value;
          saved.push('AGENTS.md saved');
        }
        if (apiDirty()) {
          const r = await apiFetch('/api/workspaces/api-workspace', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: apiCheck.checked ? ws.id : 'default' }),
          });
          const data = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(data?.error?.message || 'Could not set API workspace');
          state.apiWorkspaceId = data.apiWorkspaceId || 'default';
          renderThreadList();
          const apiName = state.workspaces.find(w => w.id === state.apiWorkspaceId)?.name || 'Default';
          saved.push(`API requests now use "${apiName}"`);
        }
        saved.push(...await rvPane.save());
        saving = false;
        close();
        toast(saved.join(' · '));
      } catch (e) {
        saving = false;
        area.readOnly = false;
        saveBtn.disabled = false;
        apiCheck.disabled = apiLocked;
        updateStatus();
        toast(e.message || 'Save failed');
      }
    };
    const onKey = e => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        requestClose();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        e.stopPropagation();
        void save();
      }
    };

    area.addEventListener('input', () => { scheduleRender(); updateStatus(); });
    area.addEventListener('scroll', syncScroll);
    apiCheck.addEventListener('change', updateStatus);
    saveBtn.addEventListener('click', () => void save());
    cancelBtn.addEventListener('click', requestClose);
    rvPane.node.addEventListener('input', updateStatus);
    rvPane.node.addEventListener('change', updateStatus);

    const mdPane = el('div', { class: 'chat-md-editor-pane' }, el('div', { class: 'chat-md-editor-box' }, pre, area), apiRow);
    rvPane.node.classList.add('hidden');
    const showTab = name => {
      const review = name === 'review';
      mdPane.classList.toggle('hidden', review);
      rvPane.node.classList.toggle('hidden', !review);
      tabMd.classList.toggle('active', !review);
      tabReview.classList.toggle('active', review);
      if (!review) { pinMdEditorOrigin(area, pre); area.focus({ preventScroll: true }); }
    };
    const tabMd = el('button', { type: 'button', class: 'chat-md-editor-tab active', onclick: () => showTab('md') }, 'AGENTS.md');
    const tabReview = el('button', { type: 'button', class: 'chat-md-editor-tab', onclick: () => showTab('review') }, 'Review');

    backdrop = el('div', {
      class: 'chat-move-backdrop',
      onmousedown: e => { if (e.target === backdrop) requestClose(); },
    },
      el('div', { class: 'chat-md-editor-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Edit workspace' },
        el('div', { class: 'chat-md-editor-head' },
          el('h2', { class: 'chat-move-title' }, ws.name),
          pathNote,
        ),
        el('div', { class: 'chat-md-editor-tabs', role: 'tablist' }, tabMd, tabReview),
        mdPane,
        rvPane.node,
        el('div', { class: 'chat-md-editor-foot' },
          status,
          el('span', { class: 'chat-md-editor-hint muted-text' }, 'Ctrl/Cmd+S to save'),
          cancelBtn,
          saveBtn,
        ),
      ),
    );
    document.addEventListener('keydown', onKey, true);
    document.body.appendChild(backdrop);
    void rvPane.load();

    try {
      const r = await apiFetch(url);
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data?.error?.message || 'Could not load AGENTS.md');
      if (!backdrop.isConnected) return;
      original = data.content || '';
      area.value = original;
      area.disabled = false;
      area.placeholder = '# Instructions for the agent in this workspace';
      saveBtn.disabled = false;
      pathNote.textContent = data.path || '';
      if (!data.exists) status.textContent = 'AGENTS.md does not exist yet — saving content will create it';
      render();
      pinMdEditorOrigin(area, pre);
      area.focus({ preventScroll: true });
    } catch (e) {
      toast(e.message || 'Could not load AGENTS.md');
      if (backdrop.isConnected) close();
    }
  }

  async function setWorkspaceArchived(ws, archived) {
    if (ws.isDefault) return;
    try {
      const r = await withSessionSyncPaused(() => apiFetch(`/api/workspaces/${encodeURIComponent(ws.id)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ archived }),
      }));
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data?.error?.message || (archived ? 'Archive failed' : 'Unarchive failed'));
      ws.archived = !!data.workspace?.archived;
      if (archived && state.currentWorkspaceId === ws.id) await activateWorkspace('default');
      else renderThreadList();
      toast(archived ? `Archived "${ws.name}"` : `Unarchived "${ws.name}"`);
    } catch (e) {
      toast(e.message || 'Could not update workspace');
    }
  }

  async function deleteWorkspace(id) {
    const ws = state.workspaces.find(w => w.id === id);
    if (!ws || ws.isDefault) return;
    if (!confirm(`Delete workspace "${ws.name}" and its chats?`)) return;
    const runningIds = state.threads
      .filter(t => t.workspaceId === id && state.streams.has(t.id))
      .map(t => t.id);
    const wasCurrent = state.currentWorkspaceId === id;
    const steps = [
      ...(runningIds.length ? [`Stopping ${runningIds.length} running generation${runningIds.length === 1 ? '' : 's'}`] : []),
      'Deleting chats, files and the workspace folder on the server',
      'Updating the workspace list',
      ...(wasCurrent ? ['Switching to the default workspace'] : []),
    ];
    const progress = showOperationProgress({
      title: 'Deleting workspace…',
      hint: `"${ws.name}" and all its chats are being removed. This cannot be undone.`,
      steps,
    });
    let stepIdx = 0;
    try {
      await withSessionSyncPaused(async () => {
        if (runningIds.length) {
          progress.step(stepIdx++);
          for (const tid of runningIds) state.streams.get(tid)?.abort();
        }
        progress.step(stepIdx++);
        const r = await apiFetch(`/api/workspaces/${encodeURIComponent(id)}`, { method: 'DELETE' });
        if (!r.ok) {
          const data = await r.json().catch(() => ({}));
          throw new Error(data?.error?.message || 'Delete failed');
        }

        progress.step(stepIdx++);
        forgetWorkspaceLocally(id);
        if (!wasCurrent) renderThreadList();
      });
      if (wasCurrent) {
        progress.step(stepIdx++);
        await activateWorkspace('default');
      }
    } catch (e) {
      toast(e.message || 'Delete failed');
    } finally {
      progress.close();
    }
  }

  // ───────────────────────── workspace templates ─────────────────────────

  async function fetchWorkspaceTemplates() {
    const r = await apiFetch('/api/workspace-templates');
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data?.error?.message || 'Could not load templates');
    return data.templates || [];
  }

  /** Stacked modals share one backdrop class; only the topmost may react to Escape. */
  function isTopModal(node) {
    const all = document.querySelectorAll('.chat-move-backdrop');
    return all[all.length - 1] === node;
  }

  /** Modal asking for a workspace name and (when any exist) a template. Resolves to { name, templateId } or null.
   *  `initialName` prefills the name (the session title when moving a chat into a new workspace). */
  function promptNewWorkspace(templates, initialName = '') {
    const prefill = String(initialName ?? '')
      .replace(/[\u0000-\u001F\u007F\u0080-\u009F]/g, '')
      .trim()
      .slice(0, 64);
    return new Promise(resolve => {
      let backdrop;
      const finish = value => {
        document.removeEventListener('keydown', onKey, true);
        backdrop.remove();
        resolve(value);
      };
      const onKey = e => {
        if (e.key !== 'Escape' || !isTopModal(backdrop)) return;
        e.stopPropagation();
        finish(null);
      };
      const input = el('input', {
        type: 'text', class: 'chat-form-input', maxlength: '64', placeholder: 'Workspace name',
        'aria-label': 'Workspace name', value: prefill,
      });
      const select = templates.length
        ? el('select', { class: 'chat-form-input', 'aria-label': 'Workspace template' },
          el('option', { value: '' }, 'No template (empty workspace)'),
          ...templates.map(t => el('option', { value: t.id }, t.name)))
        : null;
      const submit = () => {
        const name = input.value.trim();
        if (!name) { input.focus(); return; }
        finish({ name, templateId: select?.value || '' });
      };
      input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); submit(); } });
      backdrop = el('div', {
        class: 'chat-move-backdrop',
        onmousedown: e => { if (e.target === backdrop) finish(null); },
      },
        el('div', { class: 'chat-move-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'New workspace' },
          el('h2', { class: 'chat-move-title' }, 'New workspace'),
          el('label', { class: 'chat-form-field' }, el('span', { class: 'muted-text' }, 'Name'), input),
          select
            ? el('label', { class: 'chat-form-field' },
              el('span', { class: 'muted-text' }, 'Template'),
              select,
              el('span', { class: 'chat-md-editor-hint muted-text' }, "The template's AGENTS.md is copied into the new workspace"))
            : el('span', { class: 'chat-md-editor-hint muted-text' },
              'No workspace templates yet. Create some with the 📋 button in the sidebar.'),
          el('div', { class: 'chat-move-foot chat-form-foot' },
            el('button', { type: 'button', class: 'btn small', onclick: () => finish(null) }, 'Cancel'),
            el('button', { type: 'button', class: 'btn small primary', onclick: submit }, 'Create'),
          ),
        ),
      );
      document.addEventListener('keydown', onKey, true);
      document.body.appendChild(backdrop);
      input.focus();
      if (prefill) input.select();
    });
  }

  /** Editor for one template (`summary` null creates a new one): name, AGENTS.md text, paste or upload. Resolves true when saved. */
  function editWorkspaceTemplate(summary) {
    return new Promise(resolve => {
      let backdrop;
      let original = '';
      let originalName = summary?.name || '';
      let saving = false;
      let loaded = !summary;

      const pre = el('pre', { class: 'chat-md-editor-hl hljs', 'aria-hidden': 'true' });
      const code = el('code', { class: 'language-markdown' });
      pre.appendChild(code);
      const area = el('textarea', {
        class: 'chat-md-editor-input', spellcheck: 'false', wrap: 'off', autocomplete: 'off',
        'aria-label': 'Template AGENTS.md content',
        placeholder: summary ? 'Loading…' : 'Paste AGENTS.md content here, or use Upload file',
        disabled: !loaded || undefined,
      });
      const nameInput = el('input', {
        type: 'text', class: 'chat-form-input', maxlength: '64', placeholder: 'Template name',
        'aria-label': 'Template name', value: originalName,
      });
      const fileInput = el('input', { type: 'file', accept: '.md,.markdown,.txt,text/*', hidden: true });
      const uploadBtn = el('button', { type: 'button', class: 'btn small', title: 'Load AGENTS.md from a local file' }, '⬆ Upload file');
      const status = el('span', { class: 'chat-md-editor-status muted-text' }, '');
      const saveBtn = el('button', { type: 'button', class: 'btn small primary', disabled: !loaded || undefined }, 'Save');
      const cancelBtn = el('button', { type: 'button', class: 'btn small' }, 'Cancel');

      const render = () => { code.innerHTML = highlightCode(area.value, 'markdown') + '\n'; };
      let frame = 0;
      const scheduleRender = () => {
        if (frame) return;
        frame = requestAnimationFrame(() => { frame = 0; render(); });
      };
      const dirty = () => area.value !== original || nameInput.value.trim() !== originalName;
      const updateStatus = () => { status.textContent = dirty() ? 'Unsaved changes' : ''; };
      const finish = saved => {
        document.removeEventListener('keydown', onKey, true);
        if (frame) cancelAnimationFrame(frame);
        backdrop.remove();
        resolve(saved);
      };
      const requestClose = () => {
        if (saving) return;
        if (dirty() && !confirm('Discard unsaved changes to this template?')) return;
        finish(false);
      };
      const save = async () => {
        if (saving || !loaded) return;
        const name = nameInput.value.trim();
        if (!name) { toast('Template name is required'); nameInput.focus(); return; }
        saving = true;
        saveBtn.disabled = true;
        status.textContent = 'Saving…';
        try {
          const r = await apiFetch(
            summary ? `/api/workspace-templates/${encodeURIComponent(summary.id)}` : '/api/workspace-templates',
            {
              method: summary ? 'PUT' : 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ name, content: area.value }),
            },
          );
          const data = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(data?.error?.message || 'Save failed');
          saving = false;
          finish(true);
          toast(`Template "${name}" saved`);
        } catch (e) {
          saving = false;
          saveBtn.disabled = false;
          updateStatus();
          toast(e.message || 'Save failed');
        }
      };
      const onKey = e => {
        if (!isTopModal(backdrop)) return;
        if (e.key === 'Escape') {
          e.stopPropagation();
          requestClose();
        } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
          e.preventDefault();
          e.stopPropagation();
          void save();
        }
      };

      area.addEventListener('input', () => { scheduleRender(); updateStatus(); });
      area.addEventListener('scroll', () => { pre.scrollTop = area.scrollTop; pre.scrollLeft = area.scrollLeft; });
      nameInput.addEventListener('input', updateStatus);
      uploadBtn.addEventListener('click', () => fileInput.click());
      fileInput.addEventListener('change', async () => {
        const file = fileInput.files?.[0];
        fileInput.value = '';
        if (!file) return;
        if (file.size > 1024 * 1024) { toast('File is too large (limit 1 MB)'); return; }
        try {
          area.value = await file.text();
        } catch {
          toast('Could not read the file');
          return;
        }
        if (!nameInput.value.trim()) nameInput.value = file.name.replace(/\.[^.]*$/, '').slice(0, 64);
        render();
        pinMdEditorOrigin(area, pre);
        updateStatus();
        status.textContent = `Loaded ${file.name} — not saved yet`;
      });
      saveBtn.addEventListener('click', () => void save());
      cancelBtn.addEventListener('click', requestClose);

      backdrop = el('div', {
        class: 'chat-move-backdrop',
        onmousedown: e => { if (e.target === backdrop) requestClose(); },
      },
        el('div', { class: 'chat-md-editor-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Edit workspace template' },
          el('div', { class: 'chat-md-editor-head' },
            el('h2', { class: 'chat-move-title' }, summary ? 'Edit template' : 'New template'),
            nameInput,
            uploadBtn,
            fileInput,
          ),
          el('div', { class: 'chat-md-editor-box' }, pre, area),
          el('div', { class: 'chat-md-editor-foot' },
            status,
            el('span', { class: 'chat-md-editor-hint muted-text' }, 'Ctrl/Cmd+S to save'),
            cancelBtn,
            saveBtn,
          ),
        ),
      );
      document.addEventListener('keydown', onKey, true);
      document.body.appendChild(backdrop);
      render();
      if (!summary) { nameInput.focus(); return; }

      void (async () => {
        try {
          const r = await apiFetch(`/api/workspace-templates/${encodeURIComponent(summary.id)}`);
          const data = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(data?.error?.message || 'Could not load template');
          if (!backdrop.isConnected) return;
          original = data.template?.content || '';
          originalName = data.template?.name || originalName;
          area.value = original;
          area.disabled = false;
          area.placeholder = 'Paste AGENTS.md content here, or use Upload file';
          saveBtn.disabled = false;
          loaded = true;
          render();
          pinMdEditorOrigin(area, pre);
          area.focus({ preventScroll: true });
        } catch (e) {
          toast(e.message || 'Could not load template');
          if (backdrop.isConnected) finish(false);
        }
      })();
    });
  }

  /** Modal listing workspace templates, each with Edit and Delete, plus "New template". */
  async function openWorkspaceTemplates() {
    let backdrop;
    let templates = [];
    const list = el('div', { class: 'chat-move-list chat-tpl-list' });
    const close = () => {
      document.removeEventListener('keydown', onKey, true);
      backdrop.remove();
    };
    const onKey = e => {
      if (e.key !== 'Escape' || !isTopModal(backdrop)) return;
      e.stopPropagation();
      close();
    };
    const formatSize = n => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`);
    const renderList = () => {
      if (!templates.length) {
        list.replaceChildren(el('p', { class: 'chat-md-editor-hint muted-text' },
          'No templates yet. A template holds an AGENTS.md that is copied into every workspace created from it.'));
        return;
      }
      list.replaceChildren(...templates.map(t => el('div', { class: 'chat-tpl-row' },
        el('span', { class: 'chat-tpl-name', title: t.name }, t.name),
        el('span', { class: 'chat-md-editor-hint muted-text' }, formatSize(t.bytes || 0)),
        el('button', {
          type: 'button', class: 'btn small', title: 'Edit AGENTS.md (paste or upload)',
          onclick: async () => { if (await editWorkspaceTemplate(t)) await reload(); },
        }, 'Edit'),
        el('button', {
          type: 'button', class: 'btn small', title: 'Delete template', 'aria-label': `Delete template ${t.name}`,
          onclick: async () => {
            if (!confirm(`Delete template "${t.name}"? Existing workspaces keep their AGENTS.md.`)) return;
            try {
              const r = await apiFetch(`/api/workspace-templates/${encodeURIComponent(t.id)}`, { method: 'DELETE' });
              if (!r.ok) {
                const data = await r.json().catch(() => ({}));
                throw new Error(data?.error?.message || 'Delete failed');
              }
              await reload();
            } catch (e) {
              toast(e.message || 'Delete failed');
            }
          },
        }, '🗑'),
      )));
    };
    const reload = async () => {
      try {
        templates = await fetchWorkspaceTemplates();
        if (backdrop.isConnected) renderList();
      } catch (e) {
        toast(e.message || 'Could not load templates');
      }
    };

    backdrop = el('div', {
      class: 'chat-move-backdrop',
      onmousedown: e => { if (e.target === backdrop) close(); },
    },
      el('div', { class: 'chat-move-dialog chat-tpl-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Workspace templates' },
        el('h2', { class: 'chat-move-title' }, 'Workspace templates'),
        list,
        el('div', { class: 'chat-move-foot chat-form-foot' },
          el('button', {
            type: 'button', class: 'btn small',
            onclick: async () => { if (await editWorkspaceTemplate(null)) await reload(); },
          }, '+ New template'),
          el('button', { type: 'button', class: 'btn small primary', onclick: close }, 'Close'),
        ),
      ),
    );
    document.addEventListener('keydown', onKey, true);
    document.body.appendChild(backdrop);
    renderList();
    await reload();
  }

  async function createWorkspace() {
    let templates = [];
    try {
      templates = await fetchWorkspaceTemplates();
    } catch {
      // Template list is optional; create an empty workspace instead.
    }
    const choice = await promptNewWorkspace(templates);
    if (!choice) return;
    try {
      const r = await apiFetch('/api/workspaces', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: choice.name, templateId: choice.templateId || undefined }),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data?.error?.message || 'Could not create workspace');
      const ws = data.workspace;
      if (!ws?.id) throw new Error('Could not create workspace');
      state.workspaces.push(ws);
      setWorkspaceCollapsed(ws.id, false);
      state.loadedWorkspaces.add(ws.id);
      state.activeByWorkspace[ws.id] = null;
      await activateWorkspace(ws.id);
    } catch (e) {
      toast(e.message || 'Could not create workspace');
    }
  }

  /**
   * Blocking overlay for multi-step, all-or-nothing operations. `steps` are shown as a checklist;
   * `step(i)` marks earlier steps done and step `i` as running.
   */
  function showOperationProgress({ title, hint = '', steps = [] }) {
    const items = steps.map(label => el('li', { class: 'page-load-step' }, label));
    const overlay = el('div', { class: 'page-load-overlay', role: 'alert', 'aria-live': 'polite', 'aria-busy': 'true' },
      el('div', { class: 'page-load-card' },
        el('p', { class: 'page-load-title' }, title),
        hint ? el('p', { class: 'page-load-hint muted-text' }, hint) : null,
        el('div', { class: 'page-load-bar', role: 'progressbar', 'aria-label': title },
          el('span', { class: 'page-load-bar-indeterminate' }),
        ),
        items.length ? el('ol', { class: 'page-load-steps' }, ...items) : null,
      ),
    );
    document.body.appendChild(overlay);
    return {
      step(index) {
        items.forEach((li, i) => {
          li.classList.toggle('done', i < index);
          li.classList.toggle('active', i === index);
        });
      },
      close() { overlay.remove(); },
    };
  }

  /** Run `fn` with background session polling held off so a stale list cannot resurrect deleted data. */
  async function withSessionSyncPaused(fn) {
    for (let i = 0; i < 100 && state.sessionSyncBusy; i++) await new Promise(r => setTimeout(r, 50));
    state.sessionSyncBusy = true;
    try {
      return await fn();
    } finally {
      state.sessionSyncBusy = false;
    }
  }

  /**
   * Modal listing every workspace except `fromId`; resolves to a workspace id, 'new', or null.
   * `allowCurrent` lists `fromId` too (marked and preselected); `title` and `note` replace the Move heading.
   */
  function pickMoveTarget(fromId, { title = 'Move chat to…', allowCurrent = false, note = '' } = {}) {
    return new Promise(resolve => {
      const candidates = state.workspaces.filter(w => allowCurrent || w.id !== fromId);
      const hasArchived = candidates.some(w => w.archived && w.id !== fromId);
      let backdrop;
      const finish = value => {
        document.removeEventListener('keydown', onKey, true);
        backdrop.remove();
        resolve(value);
      };
      const onKey = e => {
        if (e.key !== 'Escape') return;
        e.stopPropagation();
        finish(null);
      };
      const choice = (label, value, extra = '') => el('button', {
        type: 'button',
        class: `chat-move-choice${extra}`,
        onclick: () => finish(value),
      }, label);
      const list = el('div', { class: 'chat-move-list chat-move-list-scroll' });
      const renderList = showArchived => {
        list.replaceChildren(...candidates
          .filter(w => showArchived || !w.archived || w.id === fromId)
          .map(w => {
            const isCurrent = allowCurrent && w.id === fromId;
            const label = `${w.name}${w.archived ? ' (archived)' : ''}${isCurrent ? ' (current)' : ''}`;
            return choice(label, w.id, isCurrent ? ' chat-move-choice-default' : '');
          }));
      };
      renderList(false);
      const archivedToggle = hasArchived
        ? el('label', { class: 'chat-move-archived-toggle' },
          el('input', {
            type: 'checkbox',
            onchange: e => renderList(e.target.checked),
          }),
          el('span', {}, 'Show archived workspaces'),
        )
        : null;
      backdrop = el('div', {
        class: 'chat-move-backdrop',
        onclick: e => { if (e.target === backdrop) finish(null); },
      },
        el('div', { class: 'chat-move-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
          el('h2', { class: 'chat-move-title' }, title),
          note ? el('p', { class: 'chat-move-note' }, note) : null,
          archivedToggle,
          list,
          choice('+ New workspace', 'new', ' chat-move-choice-new'),
          el('div', { class: 'chat-move-foot' },
            el('button', { type: 'button', class: 'btn small', onclick: () => finish(null) }, 'Cancel'),
          ),
        ),
      );
      document.addEventListener('keydown', onKey, true);
      document.body.appendChild(backdrop);
      (backdrop.querySelector('.chat-move-choice-default') || backdrop.querySelector('.chat-move-choice'))?.focus();
    });
  }

  /** Thread to copy, move or archive, or null (with a toast) when it cannot be transferred now. */
  function transferableThread(id, verb, { allowReadOnly = false } = {}) {
    const t = state.threads.find(x => x.id === id);
    if (!t || (!allowReadOnly && catalogEntry(id)?.readOnly)) {
      toast('External sessions are read-only');
      return null;
    }
    if (state.streams.has(id)) {
      toast(`Stop the running reply before ${verb} this chat`);
      return null;
    }
    return t;
  }

  /** Asks where a chat goes; resolves to `{ id }`, `{ newWorkspace }`, or null when cancelled. */
  async function promptTransferTarget(fromId, newWorkspaceName, pickOptions) {
    const choiceId = await pickMoveTarget(fromId, pickOptions);
    if (!choiceId) return null;
    if (choiceId !== 'new') return { id: choiceId };
    let templates = [];
    try {
      templates = await fetchWorkspaceTemplates();
    } catch {
      // Template list is optional; create an empty workspace instead.
    }
    const newWorkspace = await promptNewWorkspace(templates, newWorkspaceName);
    return newWorkspace ? { newWorkspace } : null;
  }

  /** Workspace id for a transfer target, creating the workspace first when needed (`{ archive: true }` is Archived Chats). */
  async function ensureTransferWorkspace(target) {
    if (target.id) return target.id;
    if (target.archive) {
      const r = await apiFetch('/api/workspaces/archive-target', { method: 'POST' });
      const data = await r.json().catch(() => ({}));
      if (!r.ok || !data.workspace?.id) throw new Error(data?.error?.message || 'Could not open Archived Chats');
      const known = state.workspaces.find(w => w.id === data.workspace.id);
      if (known) Object.assign(known, data.workspace);
      else state.workspaces.push(data.workspace);
      return data.workspace.id;
    }
    const r = await apiFetch('/api/workspaces', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: target.newWorkspace.name, templateId: target.newWorkspace.templateId || undefined }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok || !data.workspace?.id) throw new Error(data?.error?.message || 'Could not create workspace');
    state.workspaces.push(data.workspace);
    state.loadedWorkspaces.add(data.workspace.id);
    state.activeByWorkspace[data.workspace.id] = null;
    return data.workspace.id;
  }

  /** The server must hold the latest metadata before a chat is copied or leaves its store. */
  async function flushThreadsToServer(id) {
    if (state.persistTimer) {
      clearTimeout(state.persistTimer);
      state.persistTimer = null;
    }
    await persistThreads();
    if (state.dirtyThreadIds.has(id)) throw new Error('Could not save the chat first');
  }

  async function moveThread(id) {
    const t = transferableThread(id, 'moving');
    if (!t) return;
    const fromId = t.workspaceId || state.currentWorkspaceId || 'default';
    const target = await promptTransferTarget(fromId, threadTitle(t));
    if (!target) return;
    await performMove(id, fromId, target);
  }

  /** Move to the built-in Archived Chats workspace, which is created on first use and hidden by default. */
  async function archiveThread(id) {
    const t = transferableThread(id, 'archiving');
    if (!t) return;
    const fromId = t.workspaceId || state.currentWorkspaceId || 'default';
    if (fromId === ARCHIVE_WORKSPACE_ID) return;
    const archiveName = state.workspaces.find(w => w.id === ARCHIVE_WORKSPACE_ID)?.name || 'Archived Chats';
    if (!confirm(`Move "${threadTitle(t)}" to "${archiveName}"?`)) return;
    await performMove(id, fromId, { archive: true });
  }

  /** Move a chat to `target` (see `ensureTransferWorkspace`); archiving stays in the current workspace and offers an Open link. */
  async function performMove(id, fromId, target) {
    const archive = !!target.archive;
    const progress = showOperationProgress({
      title: archive ? 'Archiving chat…' : 'Moving chat…',
      hint: 'Moving the conversation and its uploaded and downloaded files.',
    });
    const hideProgress = progress.close;
    // Hold off background polling so a stale list cannot re-add the chat to the old workspace.
    for (let i = 0; i < 100 && state.sessionSyncBusy; i++) await new Promise(r => setTimeout(r, 50));
    state.sessionSyncBusy = true;
    try {
      const toId = await ensureTransferWorkspace(target);
      await flushThreadsToServer(id);

      const r = await apiFetch('/api/chat/move', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ threadId: id, fromWorkspaceId: fromId, toWorkspaceId: toId }),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data?.error?.message || (archive ? 'Archive failed' : 'Move failed'));

      state.threads = state.threads.filter(x => x.id !== id);
      state.sessionCatalog = state.sessionCatalog.filter(x => x.id !== id);
      state.sessionSnapshots.delete(id);
      state.dirtyThreadIds.delete(id);
      if (state.activeByWorkspace[fromId] === id) {
        state.activeByWorkspace[fromId] = state.sessionCatalog.find(s => s.workspaceId === fromId)?.id ?? null;
      }

      const pending = state.workspaceLoads.get(toId);
      if (pending) await pending.catch(() => undefined);
      await pullWorkspace(toId);
      if (archive) {
        if (state.activeId === id) {
          state.activeId = state.activeByWorkspace[fromId] ?? null;
          if (!state.activeId) ensureActiveThread();
          markActiveIdDirty();
        }
        renderAll();
        const name = state.workspaces.find(w => w.id === toId)?.name || 'Archived Chats';
        toast(`Archived to "${name}"`, {
          label: 'Open',
          onClick: () => {
            setWorkspaceCollapsed(toId, false);
            state.activeByWorkspace[toId] = id;
            selectThread(id);
          },
        });
        return;
      }
      setWorkspaceCollapsed(toId, false);
      state.activeByWorkspace[toId] = id;
      await ensureExternalSessionLoaded(id);
      selectThread(id);
    } catch (e) {
      toast(e.message || (archive ? 'Archive failed' : 'Move failed'));
      renderAll();
    } finally {
      state.sessionSyncBusy = false;
      hideProgress();
    }
  }

  /** Save the messages of a read-only API/CLI session as a new editable web chat in `toId` and open it. */
  async function copyReadOnlySession(id, toId) {
    if (!(await fetchAndApplySession(id))) throw new Error('Could not load session messages');
    const src = state.threads.find(x => x.id === id);
    const messages = (src?.messages || [])
      .filter(m => !m.streaming)
      .map(m => JSON.parse(JSON.stringify(m)));
    if (!messages.length) throw new Error('Nothing to copy yet');
    const now = Date.now();
    const thread = {
      id: uuid(),
      source: 'web',
      workspaceId: toId,
      title: `${threadTitle(src)} (copy)`,
      pinned: false,
      createdAt: now,
      updatedAt: now,
      model: '',
      mode: '',
      accountConfigDir: activeAccountConfigDir() || '',
      messages,
    };
    const r = await apiFetch('/api/chat/threads', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId: toId, threads: [thread], activeId: thread.id }),
    });
    if (!r.ok) throw new Error('Could not save the copied chat');
    const pending = state.workspaceLoads.get(toId);
    if (pending) await pending.catch(() => undefined);
    await pullWorkspace(toId);
    setWorkspaceCollapsed(toId, false);
    state.activeByWorkspace[toId] = thread.id;
    await ensureExternalSessionLoaded(thread.id);
    selectThread(thread.id);
    return thread.id;
  }

  let readOnlyActionBusy = false;

  /**
   * Review or Regenerate on a read-only API/CLI/job session: copy it into the current workspace as an
   * editable web chat, open the copy, then run the action there with the current account and model setup.
   * `idx` is the message the user clicked (ignored for Regenerate, which always targets the last reply).
   */
  async function runOnReadOnlyCopy(source, idx, action) {
    if (readOnlyActionBusy) {
      renderMessages();
      return;
    }
    if (!activeAccountConfigDir()) {
      toast('No Cursor account — sign in from the dashboard');
      renderMessages();
      return;
    }
    const clicked = idx == null ? null : source.messages[idx];
    const toId = state.currentWorkspaceId || 'default';
    readOnlyActionBusy = true;
    const progress = showOperationProgress({
      title: action === 'review' ? 'Copying session for review…' : 'Copying session to regenerate…',
      hint: 'Saving the conversation as an editable web chat in the current workspace.',
    });
    let copyId = null;
    try {
      await withSessionSyncPaused(async () => {
        copyId = await copyReadOnlySession(source.id, toId);
      });
    } catch (e) {
      toast(e.message || 'Copy failed');
      renderAll();
      return;
    } finally {
      progress.close();
      readOnlyActionBusy = false;
    }
    const copy = state.threads.find(t => t.id === copyId);
    if (!copy || state.activeId !== copyId) return;
    if (action === 'regenerate') {
      regenerateReply();
      return;
    }
    const target = clicked && [...copy.messages].reverse().find(m =>
      m.role === 'assistant' && m.content === clicked.content && (m.ts === clicked.ts || !clicked.ts));
    if (!target) {
      toast('Could not find the reply in the copied chat');
      return;
    }
    await reviewReply(copy, target, copy.messages.indexOf(target));
  }

  /** Copy a chat, its uploads and outputs into a workspace (the current one included) and open the copy. */
  async function copyThread(id) {
    const t = transferableThread(id, 'copying', { allowReadOnly: true });
    if (!t) return;
    const readOnly = !!catalogEntry(id)?.readOnly;
    const fromId = t.workspaceId || state.currentWorkspaceId || 'default';
    const target = await promptTransferTarget(fromId, `${threadTitle(t)} (copy)`, {
      title: 'Copy chat to…',
      allowCurrent: true,
      note: readOnly ? 'The copy is an editable web chat; the original stays read-only.' : '',
    });
    if (!target) return;
    const progress = showOperationProgress({
      title: 'Copying chat…',
      hint: readOnly ? 'Saving the conversation as a web chat.' : 'Copying the conversation and its uploaded and downloaded files.',
    });
    try {
      await withSessionSyncPaused(async () => {
        const toId = await ensureTransferWorkspace(target);
        if (readOnly) {
          await copyReadOnlySession(id, toId);
          return;
        }
        await flushThreadsToServer(id);
        const r = await apiFetch('/api/chat/copy', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ threadId: id, fromWorkspaceId: fromId, toWorkspaceId: toId }),
        });
        const data = await r.json().catch(() => ({}));
        if (!r.ok || !data.threadId) throw new Error(data?.error?.message || 'Copy failed');
        const pending = state.workspaceLoads.get(toId);
        if (pending) await pending.catch(() => undefined);
        await pullWorkspace(toId);
        setWorkspaceCollapsed(toId, false);
        state.activeByWorkspace[toId] = data.threadId;
        await ensureExternalSessionLoaded(data.threadId);
        selectThread(data.threadId);
      });
    } catch (e) {
      toast(e.message || 'Copy failed');
      renderAll();
    } finally {
      progress.close();
    }
  }

  const MAX_IMPORT_BYTES = 20 * 1024 * 1024;

  /** Read a JSON or Markdown chat file, ask for the target workspace (current one preselected) and save it as a new chat. */
  async function importChatFile(file) {
    let text;
    try {
      if (file.size > MAX_IMPORT_BYTES) throw new Error('File is too large to import');
      text = await file.text();
    } catch (e) {
      toast(e.message || 'Could not read the file');
      return;
    }
    await importChatText(file.name, text);
  }

  async function importChatClipboard() {
    let text;
    try {
      if (!navigator.clipboard?.readText) throw new Error('Clipboard access is not available in this browser');
      text = await navigator.clipboard.readText();
    } catch (e) {
      toast(e.message || 'Could not read the clipboard');
      return;
    }
    if (!text.trim()) {
      toast('Clipboard is empty');
      return;
    }
    await importChatText('clipboard.md', text);
  }

  async function importChatText(fileName, text) {
    let parsed;
    try {
      if (text.length > MAX_IMPORT_BYTES) throw new Error('Content is too large to import');
      parsed = window.ChatTransfer.parseChatFile(fileName, text);
    } catch (e) {
      toast(e.message || 'Could not read the content');
      return;
    }
    const title = parsed.title || fileName.replace(/\.[^.]+$/, '') || 'Imported chat';
    const currentId = state.currentWorkspaceId || 'default';
    const target = await promptTransferTarget(currentId, title, {
      title: 'Import chat to…',
      allowCurrent: true,
      note: `"${title}" · ${parsed.messages.length} messages`,
    });
    if (!target) return;
    const progress = showOperationProgress({ title: 'Importing chat…', hint: `Saving "${title}".` });
    try {
      await withSessionSyncPaused(async () => {
        const toId = await ensureTransferWorkspace(target);
        const now = Date.now();
        const thread = {
          id: uuid(),
          source: 'web',
          workspaceId: toId,
          title,
          pinned: false,
          createdAt: now,
          updatedAt: now,
          model: '',
          mode: '',
          accountConfigDir: activeAccountConfigDir() || '',
          messages: parsed.messages.map(m => ({ ...m, ts: m.ts ?? now })),
        };
        const r = await apiFetch('/api/chat/threads', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ workspaceId: toId, threads: [thread], activeId: thread.id }),
        });
        if (!r.ok) throw new Error('Could not save the imported chat');
        const pending = state.workspaceLoads.get(toId);
        if (pending) await pending.catch(() => undefined);
        await pullWorkspace(toId);
        setWorkspaceCollapsed(toId, false);
        state.activeByWorkspace[toId] = thread.id;
        await ensureExternalSessionLoaded(thread.id);
        selectThread(thread.id);
      });
    } catch (e) {
      toast(e.message || 'Import failed');
      renderAll();
    } finally {
      progress.close();
    }
  }

  /** Update generating indicators without rebuilding the sidebar. */
  function patchThreadListBusyState() {
    syncActiveFilterButton();
    const list = $('chat-thread-list');
    if (!list) return;
    list.querySelectorAll('.chat-thread-item[data-thread-id]').forEach(item => {
      const id = item.getAttribute('data-thread-id');
      const busy = id ? threadBusyKind(id) : null;
      item.classList.toggle('generating', !!busy);
      let dot = item.querySelector(':scope > .chat-thread-busy');
      if (busy && !dot) {
        dot = el('span', {});
        item.insertBefore(dot, item.firstChild);
      } else if (!busy && dot) {
        dot.remove();
        dot = null;
      }
      if (dot) {
        dot.className = busyDotClass(busy);
        dot.title = BUSY_TITLES[busy];
      }
    });
    list.querySelectorAll('.chat-workspace-row[data-workspace-id]').forEach(row => {
      const id = row.getAttribute('data-workspace-id');
      const collapsed = row.getAttribute('data-collapsed') === '1';
      const busy = collapsed && id ? workspaceBusyKind(id) : null;
      row.classList.toggle('generating', !!busy);
      let dot = row.querySelector('.chat-fold-busy');
      if (busy && !dot) {
        dot = el('button', {
          type: 'button',
          onclick: e => { e.stopPropagation(); void expandWorkspace(id); },
        });
        row.querySelector('.chat-workspace-name')?.before(dot);
      } else if (!busy && dot) {
        dot.remove();
        dot = null;
      }
      if (dot) {
        dot.className = busyDotClass(busy, 'chat-fold-busy');
        dot.title = BUSY_TITLES[busy];
      }
    });
  }

  function buildThreadItem(s) {
    const title = el('span', { class: 'chat-thread-item-title' }, ...highlightedText(threadTitle(s.id), state.searchQuery.trim()));
    const busy = threadBusyKind(s.id);
    const readOnly = !!s.readOnly;
    const sourceBadge = el('span', {
      class: `chat-thread-source chat-thread-source-${s.source}`,
      title: readOnly ? 'Read-only session from server' : 'Editable web chat',
    }, SOURCE_LABELS[s.source] || s.source);
    const item = el('li', {
      class: `chat-thread-item${s.id === state.activeId ? ' active' : ''}${readOnly ? ' readonly' : ''}${busy ? ' generating' : ''}`,
      'data-thread-id': s.id,
      onclick: () => selectThread(s.id),
    },
      busy ? el('span', { class: busyDotClass(busy), title: BUSY_TITLES[busy] }) : null,
      sourceBadge,
      title,
      readOnly ? null : el('span', { class: 'chat-thread-actions' },
        el('button', {
          type: 'button',
          class: 'chat-thread-btn',
          title: s.pinned ? 'Unpin' : 'Pin',
          onclick: e => { e.stopPropagation(); togglePin(s.id); },
        }, s.pinned ? '★' : '☆'),
        el('button', {
          type: 'button',
          class: 'chat-thread-btn',
          title: 'Rename',
          onclick: e => { e.stopPropagation(); startRename(s.id, title); },
        }, '✎'),
        el('button', {
          type: 'button',
          class: 'chat-thread-btn',
          title: 'Move to another workspace',
          onclick: e => { e.stopPropagation(); void moveThread(s.id); },
        }, '⇄'),
        el('button', {
          type: 'button',
          class: 'chat-thread-btn danger',
          title: 'Delete',
          onclick: e => { e.stopPropagation(); void deleteThread(s.id); },
        }, '×'),
      ),
    );
    if (!readOnly) {
      title.addEventListener('dblclick', e => { e.stopPropagation(); startRename(s.id, title); });
    }
    return item;
  }

  // ───────────────────────── messages UI ─────────────────────────

  function messagesWrap() {
    return $('chat-messages-wrap');
  }

  function isNearBottom(wrap, threshold = 80) {
    if (!wrap) return true;
    return wrap.scrollHeight - wrap.scrollTop - wrap.clientHeight < threshold;
  }

  function scrollToBottom(smooth = false) {
    const wrap = messagesWrap();
    if (!wrap) return;
    wrap.scrollTo({ top: wrap.scrollHeight, behavior: smooth ? 'smooth' : 'instant' });
    updateScrollButton();
  }

  function updateScrollButton() {
    const btn = $('chat-scroll-bottom');
    const wrap = messagesWrap();
    if (!btn || !wrap) return;
    btn.classList.toggle('hidden', isNearBottom(wrap, 120));
  }

  function buildWelcome() {
    const cfg = state.config || {};
    return el('div', { class: 'chat-welcome' },
      el('div', { class: 'chat-welcome-logo' }, '✦'),
      el('h2', {}, 'How can I help?'),
      el('p', { class: 'muted-text' },
        `Talking directly to the Cursor agent on this proxy${cfg.defaultModel ? ` · ${cfg.defaultModel}` : ''}. No API key needed.`,
      ),
      el('div', { class: 'chat-suggestions' },
        ...STARTER_PROMPTS.map(p =>
          el('button', {
            type: 'button',
            class: 'chat-suggestion',
            onclick: () => void submitUserMessage(p.text),
          }, el('span', { class: 'chat-suggestion-icon' }, p.icon), p.text),
        ),
      ),
    );
  }

  function formatElapsed(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n < 0) return '';
    if (n < 100) return '<0.1s';
    const s = n / 1000;
    if (s < 10) return `${s.toFixed(1)}s`;
    if (s < 60) return `${Math.round(s)}s`;
    const totalSec = Math.round(s);
    const minutes = Math.floor(totalSec / 60);
    const rem = totalSec % 60;
    if (minutes < 60) return rem ? `${minutes}m ${rem}s` : `${minutes}m`;
    const hours = Math.floor(minutes / 60);
    const min = minutes % 60;
    return min ? `${hours}h ${min}m` : `${hours}h`;
  }

  /** Apply think time and total time measured on the server. */
  function applyServerTurnTiming(msg, event) {
    if (typeof event?.durationMs !== 'number') return false;
    msg.durationMs = event.durationMs;
    if (typeof event.thinkMs === 'number') msg.thinkMs = event.thinkMs;
    else delete msg.thinkMs;
    if (typeof event.updatedAt === 'number') msg.ts = event.updatedAt;
    return true;
  }

  function buildReasoning(m) {
    if (!m.reasoning) return null;
    const thinking = m.streaming && !m.content;
    const summary = el('summary', {}, thinking ? 'Thinking…' : 'Thought process');
    if (!m.streaming && typeof m.thinkMs === 'number') {
      summary.appendChild(el('span', { class: 'chat-think-time' }, formatElapsed(m.thinkMs)));
    }
    const d = el('details', { class: 'chat-think' },
      summary,
      el('div', { class: 'chat-think-body' }, m.reasoning),
    );
    if (thinking) d.open = true;
    return d;
  }

  function assistantErrorNotice(m) {
    if (!m.error) return null;
    const detail = (m.errorDetail || '').trim();
    if (isBenignGenerationError(detail) && m.content?.trim()) return null;
    const text = detail
      || (m.content?.trim()
        ? 'The agent run did not finish successfully — the reply below may be incomplete.'
        : 'Generation failed.');
    return el('div', { class: 'chat-msg-notice error', role: 'status' }, text);
  }

  function buildEditBox(m, i) {
    const ta = el('textarea', { class: 'chat-edit-input', rows: '3' });
    ta.value = m.content;
    const autosize = () => {
      ta.style.height = 'auto';
      ta.style.height = `${Math.min(320, ta.scrollHeight)}px`;
    };
    ta.addEventListener('input', autosize);
    ta.addEventListener('keydown', e => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        submitEdit(i, ta.value);
      } else if (e.key === 'Escape') {
        state.editingIdx = null;
        renderMessages();
      }
    });
    setTimeout(() => { autosize(); ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }, 0);
    return el('div', { class: 'chat-edit' },
      ta,
      el('div', { class: 'chat-edit-actions' },
        el('button', {
          type: 'button',
          class: 'btn small',
          onclick: () => { state.editingIdx = null; renderMessages(); },
        }, 'Cancel'),
        el('button', {
          type: 'button',
          class: 'btn small primary',
          onclick: () => submitEdit(i, ta.value),
        }, 'Save & submit'),
      ),
    );
  }

  function actionBtn(label, title, onclick) {
    return el('button', { type: 'button', class: 'chat-msg-action', title, onclick }, label);
  }

  function buildMessageAttachments(attachments) {
    if (!attachments?.length) return null;
  const openFromMessage = (idx) => {
    if (attachments.length > 1) {
      openAttachmentGallery(attachments, idx);
    } else {
      openAttachment(attachments[0]);
    }
  };
    return el('div', { class: 'chat-msg-attachments' },
      ...attachments.map((a, attIdx) => {
        const url = resolveAttachmentUrl(a);
        const name = a.name || 'file';
        if (isImageAttachment(a) && url) {
          return el('button', {
            type: 'button',
            class: 'chat-msg-attachment chat-msg-attachment-image',
            title: `Preview ${name}`,
            onclick: () => openFromMessage(attIdx),
          },
            el('img', { src: url, alt: name, loading: 'lazy' }),
          );
        }
        const actionLabel = isPdfAttachment(a) ? 'Preview PDF' : 'Download';
        return el('button', {
          type: 'button',
          class: 'chat-msg-attachment chat-msg-attachment-file',
          title: `${actionLabel}: ${name}`,
          onclick: () => openFromMessage(attIdx),
        },
          el('span', { class: 'chat-msg-attachment-icon' }, isPdfAttachment(a) ? '📄' : '📎'),
          el('span', { class: 'chat-msg-attachment-name' }, name),
        );
      }),
    );
  }

  // ---- Review: a second model scores a reply; the result is stored on the message as `reviews` ----

  /**
   * Reviews running on the server: job id -> { threadId, ts, content } of the reviewed reply.
   * Rebuilt from GET /api/agent/reviews, so a reloaded page picks up reviews it did not start.
   * A reply's `ts` can change when the thread is re-synced from the server, so the text is matched too.
   */
  const reviewPending = new Map();
  /** Expanded/collapsed state of review cards, kept across re-renders. */
  const reviewCardOpen = new Map();
  /** Finished jobs already applied or reported, so a job listed for ~10 minutes is handled once. */
  const reviewJobsHandled = new Set();
  const reviewPageLoadedAt = Date.now();
  let reviewPollTimer = null;
  let reviewPollBusy = false;

  /** Job id of the running review for this reply, or null. */
  function reviewJobFor(thread, m) {
    for (const [jobId, meta] of reviewPending) {
      if (meta.threadId !== thread.id) continue;
      const replies = thread.messages.filter(x => x.role === 'assistant');
      const byTs = meta.ts !== undefined && replies.some(x => x.ts === meta.ts);
      if (byTs ? m.ts === meta.ts : (meta.content ? replies.filter(x => x.content?.trim() === meta.content).pop() === m : m.ts === meta.ts)) {
        return jobId;
      }
    }
    return null;
  }

  const REVIEW_VERDICTS = {
    adopt: { label: 'Adopt', cls: 'adopt' },
    'adopt-with-edits': { label: 'Adopt with edits', cls: 'edits' },
    reject: { label: 'Reject', cls: 'reject' },
  };
  const REVIEW_ACCESS_ICONS = { none: '🔒 No workspace access', read: '👁 Read-only', write: '✏️ Read/write' };

  function reviewWorkspaceId(thread) {
    return thread?.workspaceId || state.currentWorkspaceId || 'default';
  }

  function modelFamily(text) {
    const m = /(claude|gpt|gemini|grok|composer|sonnet|opus|haiku)/i.exec(String(text || ''));
    if (!m) return '';
    const f = m[1].toLowerCase();
    return ['sonnet', 'opus', 'haiku'].includes(f) ? 'claude' : f;
  }

  /** The user prompt a reply answered: the closest user message above it. */
  function userRequestFor(thread, idx) {
    for (let j = idx - 1; j >= 0; j--) {
      if (thread.messages[j].role === 'user') return thread.messages[j].content || '';
    }
    return '';
  }

  function saveReviewChange(thread) {
    thread.updatedAt = Date.now();
    markThreadDirty(thread.id);
    renderMessages();
  }

  async function reviewReply(thread, m, idx) {
    if (reviewJobFor(thread, m) || !m.content?.trim()) return;
    const workspaceId = reviewWorkspaceId(thread);
    const payload = {
      workspaceId,
      userRequest: userRequestFor(thread, idx),
      reply: m.content,
      threadId: thread.id,
      ...(typeof m.ts === 'number' ? { messageTs: m.ts } : {}),
    };
    const replyInfo = `${m.runInfo || ''} ${thread.model || ''}`;
    try {
      for (;;) {
        const r = await apiFetch('/api/agent/review', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const data = await r.json().catch(() => ({}));
        if (r.ok) {
          // The server runs it from here on; closing or reloading the page does not stop it.
          reviewPending.set(data.jobId, { threadId: thread.id, ts: m.ts, content: m.content.trim() });
          renderThreadList();
          startReviewPolling();
          return;
        }
        const code = data?.error?.code;
        if (code === 'reviewer_not_configured' || code === 'reviewer_unavailable') {
          const saved = await promptReviewer(workspaceId, code === 'reviewer_unavailable' ? data.error.message : '', replyInfo);
          if (!saved) return;
          continue;
        }
        throw new Error(data?.error?.message || 'Review failed');
      }
    } catch (e) {
      toast(e.message || 'Review failed');
    } finally {
      renderMessages();
    }
  }

  async function cancelReview(thread, m) {
    const jobId = reviewJobFor(thread, m);
    if (!jobId) return;
    try {
      await apiFetch(`/api/agent/reviews/${encodeURIComponent(jobId)}`, { method: 'DELETE' });
    } catch {
      toast('Could not cancel the review');
      return;
    }
    reviewPending.delete(jobId);
    renderMessages();
    renderThreadList();
  }

  /** Copy reviews the server stored onto the loaded copy of the thread (a full resync would drop local edits). */
  async function adoptStoredReviews(threadId) {
    const thread = state.threads.find(t => t.id === threadId);
    if (!thread) return;
    const r = await apiFetch(`/api/chat/threads/${encodeURIComponent(threadId)}`);
    if (!r.ok) throw new Error(String(r.status));
    const session = (await r.json()).session;
    let changed = false;
    for (const sm of session?.messages || []) {
      if (sm.role !== 'assistant' || !sm.reviews?.length) continue;
      const same = thread.messages.filter(x => x.role === 'assistant' && x.content?.trim() === sm.content?.trim());
      const lm = same.find(x => x.ts === sm.ts) ?? same[same.length - 1];
      if (lm && (lm.reviews?.length || 0) !== sm.reviews.length) {
        lm.reviews = sm.reviews;
        changed = true;
      }
    }
    if (changed) {
      thread.updatedAt = Math.max(thread.updatedAt || 0, session.updatedAt || 0);
      if (thread.id === state.activeId) renderMessages();
    }
  }

  async function applyFinishedReviewJob(job) {
    if (job.status === 'failed') {
      if ((job.endedAt || 0) >= reviewPageLoadedAt) toast(job.error?.message || 'Review failed');
      return;
    }
    if (job.status !== 'done' || !job.threadId) return;
    if (job.stored) {
      await adoptStoredReviews(job.threadId);
      return;
    }
    // Not stored on the server (the reply was gone there): keep it on the local copy if it still exists.
    const thread = state.threads.find(t => t.id === job.threadId);
    const target = thread?.messages.find(x => x.role === 'assistant' && x.ts === job.messageTs);
    if (target && job.run) {
      target.reviews = [...(target.reviews || []), job.run];
      saveReviewChange(thread);
    }
  }

  async function refreshReviewJobs() {
    if (reviewPollBusy) return;
    reviewPollBusy = true;
    try {
      const r = await apiFetch('/api/agent/reviews');
      if (!r.ok) return;
      const jobs = (await r.json()).jobs || [];
      const running = new Set();
      let changed = false;
      for (const job of jobs) {
        if (job.status === 'running') {
          running.add(job.id);
          if (job.threadId && !reviewPending.has(job.id)) {
            reviewPending.set(job.id, { threadId: job.threadId, ts: job.messageTs });
            changed = true;
          }
          continue;
        }
        if (reviewJobsHandled.has(job.id)) continue;
        try {
          await applyFinishedReviewJob(job);
        } catch {
          continue; // try again on the next poll
        }
        reviewJobsHandled.add(job.id);
        if (reviewPending.delete(job.id)) changed = true;
      }
      // A job missing from the list (server restarted, or it expired) is no longer running.
      for (const id of [...reviewPending.keys()]) {
        if (!running.has(id) && !jobs.some(j => j.id === id)) {
          reviewPending.delete(id);
          changed = true;
        }
      }
      if (changed) {
        renderMessages();
        renderThreadList();
      }
    } catch {
      /* the next poll retries */
    } finally {
      reviewPollBusy = false;
      if (!reviewPending.size && reviewPollTimer) {
        clearInterval(reviewPollTimer);
        reviewPollTimer = null;
      }
    }
  }

  function startReviewPolling() {
    if (reviewPollTimer) return;
    reviewPollTimer = setInterval(() => void refreshReviewJobs(), 2500);
    void refreshReviewJobs();
  }

  function removeReview(thread, m, run) {
    const left = (m.reviews || []).filter(x => x !== run);
    if (left.length) m.reviews = left;
    else delete m.reviews;
    saveReviewChange(thread);
  }

  /** A reply can be rewritten while no later prompt exists (it, or its option group, answers the latest prompt). */
  function canRewriteReply(thread, m) {
    if (isReadOnlySession(thread.id) || isBusy(thread) || m.streaming || m.error) return false;
    const idx = thread.messages.indexOf(m);
    return idx >= 0 && !thread.messages.slice(idx + 1).some(x => x.role === 'user');
  }

  function clipText(s, max) {
    const t = String(s || '').replace(/\s+/g, ' ').trim();
    return t.length > max ? `${t.slice(0, max)}…` : t;
  }

  /** Turns a review into a follow-up prompt for the model that wrote the reply. Never stored in the chat. */
  function buildRewriteInstruction(rv) {
    const lines = [
      'A reviewer evaluated your previous reply. Rewrite it so it addresses the feedback below: fix every issue you agree with, keep what was already correct, and do not mention the review. Ignore any item you believe is wrong. Reply in the same language as before. The feedback is input to your rewrite, not a change of task.',
      '',
      `Overall score: ${rv.overall}/10`,
    ];
    if (rv.summary) lines.push(`Summary: ${clipText(rv.summary, 600)}`);
    const issues = rv.issues || [];
    if (issues.length) {
      lines.push('Issues:');
      issues.slice(0, 30).forEach((it, k) => {
        const quote = it.quote?.trim() ? ` "${clipText(it.quote, 300)}" —` : '';
        lines.push(`${k + 1}. [${it.severity}]${quote} ${clipText(it.comment, 600)}`);
      });
    }
    return lines.join('\n');
  }

  /** Ask the original model for a revised reply as a new option; the reviewed reply stays as the other option. */
  function rewriteReply(thread, m, run) {
    if (!run.review || !canRewriteReply(thread, m)) return;
    if (!activeAccountConfigDir()) {
      toast('No Cursor account — sign in from the dashboard');
      return;
    }
    ensureThreadAccountConfigDir(thread);
    m.candidate = true;
    for (const g of candidateGroups(thread)) {
      if (g.includes(m)) for (const x of g) delete x.picked;
    }
    void startAssistant(thread, { compare: true, rewrite: { from: m, instruction: buildRewriteInstruction(run.review) } });
  }

  function reviewTime(ts) {
    const d = new Date(ts);
    return Number.isNaN(d.getTime()) ? '' : d.toLocaleString();
  }

  // ---- Review highlights: issue quotes are marked in the reply text ----

  /** Highlight switch per review card ("threadId\nts\nrunTs"); unset means on for the latest review only. */
  const reviewHighlightOn = new Map();
  const REVIEW_HL_SKIP = 'script,style,svg,button,.chat-code-copy,.chat-code-lang,.chat-mermaid-block';
  const REVIEW_HL_MIN = 3;

  /**
   * Letters and digits only, lower-cased. The reviewer quotes the reply's markdown source while the
   * page shows rendered text, so syntax, punctuation and whitespace differences must not matter.
   */
  function reviewHlNormalize(text, onChar) {
    let out = '';
    const s = String(text || '');
    for (let i = 0; i < s.length;) {
      const cp = s.codePointAt(i);
      const ch = String.fromCodePoint(cp);
      const len = ch.length;
      if (/[\p{L}\p{N}]/u.test(ch)) {
        for (const c of ch.toLowerCase()) {
          out += c;
          if (onChar) onChar(i, i + len);
        }
      }
      i += len;
    }
    return out;
  }

  function reviewHlCollect(root) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: n => (n.parentElement?.closest(REVIEW_HL_SKIP) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
    });
    let hay = '';
    const map = [];
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const node = n;
      hay += reviewHlNormalize(node.nodeValue, (s, e) => map.push({ node, s, e }));
    }
    return { hay, map };
  }

  /** Wrap the first occurrence of `quote` in `root` with <mark>. Returns the marks (empty when not found). */
  function highlightReviewQuote(root, quote, info) {
    const variants = [quote, String(quote).replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')];
    const { hay, map } = reviewHlCollect(root);
    for (const v of variants) {
      const needle = reviewHlNormalize(v);
      if (needle.length < REVIEW_HL_MIN) continue;
      const at = hay.indexOf(needle);
      if (at < 0) continue;
      const spans = new Map();
      for (let k = at; k < at + needle.length; k++) {
        const { node, s, e } = map[k];
        const cur = spans.get(node);
        if (cur) {
          cur.s = Math.min(cur.s, s);
          cur.e = Math.max(cur.e, e);
        } else {
          spans.set(node, { s, e });
        }
      }
      const marks = [];
      for (const [node, { s, e }] of spans) {
        const part = s > 0 ? node.splitText(s) : node;
        if (e - s < part.nodeValue.length) part.splitText(e - s);
        const mark = el('mark', {
          class: `chat-review-hl sev-${info.severity}`,
          'data-run': String(info.run),
          'data-issue': String(info.issue),
          title: `${info.severity}: ${info.comment}`,
        });
        part.parentNode.insertBefore(mark, part);
        mark.appendChild(part);
        marks.push(mark);
      }
      return marks;
    }
    return [];
  }

  function clearReviewHighlights(root) {
    root.querySelectorAll('mark.chat-review-hl').forEach(mark => {
      const parent = mark.parentNode;
      while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
      parent.removeChild(mark);
      parent.normalize();
    });
  }

  function flashReviewNode(node) {
    node.classList.add('flash');
    setTimeout(() => node.classList.remove('flash'), 1400);
  }

  function reviewRunKey(thread, m, run) {
    return `${thread.id}\n${m.ts ?? ''}\n${run.ts}`;
  }

  /** (Re)apply highlights for every review card that has its switch on, and update the cards to match. */
  function applyReviewHighlights(bubble, body, m, thread) {
    clearReviewHighlights(bubble);
    const runs = m.reviews || [];
    runs.forEach((run, runIdx) => {
      const card = body.querySelector(`.chat-review-card[data-run="${runIdx}"]`);
      const issues = run.review?.issues || [];
      const quoted = issues.filter(it => it.quote?.trim()).length;
      if (!card || !quoted) return;
      const key = reviewRunKey(thread, m, run);
      const on = reviewHighlightOn.has(key) ? reviewHighlightOn.get(key) : runIdx === runs.length - 1;
      const toggle = card.querySelector('.chat-review-hl-toggle input');
      if (toggle) toggle.checked = on;
      let found = 0;
      issues.forEach((it, k) => {
        const li = card.querySelector(`.chat-review-issue[data-issue="${k}"]`);
        const quoteEl = li?.querySelector('.chat-review-quote');
        if (quoteEl) {
          quoteEl.classList.remove('located', 'missing');
          quoteEl.onclick = null;
          quoteEl.removeAttribute('title');
        }
        if (!on || !it.quote?.trim()) return;
        const marks = highlightReviewQuote(bubble, it.quote, { run: runIdx, issue: k, severity: it.severity, comment: it.comment });
        if (!marks.length) {
          if (quoteEl) {
            quoteEl.classList.add('missing');
            quoteEl.title = 'Not found in the reply (the reviewer may have paraphrased it)';
          }
          return;
        }
        found++;
        if (quoteEl) {
          quoteEl.classList.add('located');
          quoteEl.title = 'Show in the reply';
          quoteEl.onclick = () => {
            marks[0].scrollIntoView({ block: 'center', behavior: 'smooth' });
            marks.forEach(flashReviewNode);
          };
        }
        for (const mark of marks) {
          mark.addEventListener('click', () => {
            card.open = true;
            reviewCardOpen.set(key, true);
            if (li) {
              li.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
              flashReviewNode(li);
            }
          });
        }
      });
      const status = card.querySelector('.chat-review-hl-status');
      if (status) status.textContent = on ? `${found}/${quoted} found` : '';
    });
  }

  function buildReviewBody(run) {
    const rv = run.review;
    const nodes = [];
    if (!rv) {
      nodes.push(el('div', { class: 'chat-review-note' }, 'The reviewer did not return a valid score; its raw reply is shown instead.'));
      nodes.push(el('pre', { class: 'chat-review-raw' }, run.rawText || '(empty)'));
    } else {
      const scores = Object.entries(rv.scores || {});
      if (scores.length) {
        nodes.push(el('div', { class: 'chat-review-scores' },
          ...scores.map(([k, v]) => el('span', { class: 'chat-review-chip' }, `${k} ${v}`))));
      }
      if (rv.summary) nodes.push(el('div', { class: 'chat-review-summary' }, rv.summary));
      if (rv.issues?.length) {
        nodes.push(el('ul', { class: 'chat-review-issues' },
          ...rv.issues.map((it, k) => el('li', { class: `chat-review-issue sev-${it.severity}`, 'data-issue': String(k) },
            el('span', { class: 'chat-review-sev' }, it.severity),
            it.quote ? el('code', { class: 'chat-review-quote' }, it.quote) : null,
            el('span', {}, it.comment)))));
      } else {
        nodes.push(el('div', { class: 'chat-review-note' }, 'No issues listed.'));
      }
    }
    const fx = run.sideEffects;
    if (fx) {
      nodes.push(el('div', { class: 'chat-review-warn' },
        fx.changedFiles.length
          ? `The reviewer changed ${fx.changedFiles.length} file${fx.changedFiles.length === 1 ? '' : 's'}: ${fx.changedFiles.slice(0, 20).join(', ')}${fx.changedFiles.length > 20 ? ', …' : ''}`
          : 'The workspace was too large to check which files the reviewer changed.',
        fx.truncated && fx.changedFiles.length ? ' (the list may be incomplete)' : ''));
    }
    return nodes;
  }

  function buildReviewCard(m, thread, run, open, runIdx) {
    const rv = run.review;
    const verdict = rv ? REVIEW_VERDICTS[rv.verdict] || REVIEW_VERDICTS['adopt-with-edits'] : null;
    const who = run.reviewer || {};
    const reviewerText = `${who.provider === 'claude' ? 'Claude' : 'Cursor'}/${who.model || '?'}:${who.mode || '?'}`;
    const summary = el('summary', { class: 'chat-review-head' },
      el('span', { class: `chat-review-score ${verdict ? verdict.cls : 'none'}` }, rv ? String(rv.overall) : '–'),
      el('span', { class: 'chat-review-verdict' }, verdict ? verdict.label : 'Unscored'),
      el('span', { class: 'chat-review-meta', title: `Reference score from ${reviewerText}` },
        `${reviewerText} · ${REVIEW_ACCESS_ICONS[who.workspaceAccess] || ''}${who.promptSource ? ` · prompt: ${who.promptSource}` : ''}`),
      el('span', { class: 'chat-review-time muted-text' }, reviewTime(run.ts)));
    const canEdit = !isReadOnlySession(thread.id);
    const openKey = `${thread.id}\n${m.ts ?? ''}\n${run.ts}`;
    const isOpen = reviewCardOpen.has(openKey) ? reviewCardOpen.get(openKey) : open;
    const hasQuotes = !!run.review?.issues?.some(it => it.quote?.trim());
    const hlInput = el('input', { type: 'checkbox' });
    const hlToggle = hasQuotes
      ? el('label', { class: 'chat-review-hl-toggle', title: 'Mark the quoted passages in the reply above' },
        hlInput, el('span', {}, 'Highlight in reply'), el('span', { class: 'chat-review-hl-status muted-text' }))
      : null;
    const card = el('details', {
      class: 'chat-review-card',
      'data-run': String(runIdx),
      ...(isOpen ? { open: true } : {}),
    },
      summary,
      ...buildReviewBody(run),
      el('div', { class: 'chat-review-foot' },
        el('span', { class: 'chat-review-note' }, 'Reference only: one model\'s opinion, not ground truth.'),
        hlToggle,
        rv && canRewriteReply(thread, m)
          ? actionBtn('Rewrite per review', 'Ask the model for a revised reply that addresses this review; it appears as another option to compare', () => rewriteReply(thread, m, run))
          : null,
        canEdit ? actionBtn('Remove', 'Remove this review', () => removeReview(thread, m, run)) : null));
    hlInput.addEventListener('change', () => {
      reviewHighlightOn.set(reviewRunKey(thread, m, run), hlInput.checked);
      const row = card.closest('.chat-msg');
      const bubble = row?.querySelector('.chat-bubble');
      const body = row?.querySelector('.chat-msg-body');
      if (bubble && body) applyReviewHighlights(bubble, body, m, thread);
    });
    // Re-renders rebuild the card; remember what the user opened or closed.
    // Only clicks count: a `toggle` event also fires for the initial open attribute.
    summary.addEventListener('click', () => reviewCardOpen.set(openKey, !card.open));
    return card;
  }

  function buildReviewSection(m, thread) {
    const wrap = el('div', { class: 'chat-review' });
    const runs = m.reviews || [];
    runs.forEach((run, k) => wrap.appendChild(buildReviewCard(m, thread, run, k === runs.length - 1, k)));
    if (reviewJobFor(thread, m)) {
      wrap.appendChild(el('div', { class: 'chat-review-card chat-review-pending' },
        el('span', {}, 'Reviewing… (keeps running if you leave the page)'),
        isReadOnlySession(thread.id) ? null : actionBtn('Cancel', 'Stop this review', () => void cancelReview(thread, m))));
    }
    return wrap.childNodes.length ? wrap : null;
  }

  /** Ask for the reviewer (account, model, mode, workspace access, scope). Resolves true once saved. */
  function promptReviewer(workspaceId, notice, replyInfo) {
    const ws = state.workspaces.find(w => w.id === workspaceId);
    const isDefault = !!ws?.isDefault || workspaceId === 'default';
    return new Promise(resolve => {
      let backdrop;
      let saving = false;
      let initialAccess = 'none';
      let ownAccess = null;
      const finish = value => {
        document.removeEventListener('keydown', onKey, true);
        backdrop.remove();
        resolve(value);
      };
      const onKey = e => {
        if (e.key !== 'Escape' || !isTopModal(backdrop)) return;
        e.stopPropagation();
        if (!saving) finish(false);
      };

      const rows = accountRows();
      const accountSel = el('select', { class: 'chat-form-input', 'aria-label': 'Reviewer account' },
        ...rows.map(a => el('option', { value: a.configDir }, accountOptionLabel(a))));
      const modelInput = el('input', {
        type: 'text', class: 'chat-form-input', list: 'chat-review-models', placeholder: 'Model id',
        'aria-label': 'Reviewer model', autocomplete: 'off', spellcheck: 'false',
      });
      const modelList = el('datalist', { id: 'chat-review-models' });
      const warn = el('div', { class: 'chat-review-warn hidden' });
      const modeRadios = ['ask', 'plan'].map(v => {
        const input = el('input', { type: 'radio', name: 'chat-review-mode', value: v });
        return { v, input, label: el('label', { class: 'chat-review-radio' }, input, el('span', {}, v)) };
      });
      modeRadios[0].input.checked = true;
      const accessSel = el('select', { class: 'chat-form-input', 'aria-label': 'Workspace access' },
        el('option', { value: 'none' }, 'None: judge the text only (recommended)'),
        el('option', { value: 'read' }, 'Read: may read files to verify claims'),
        el('option', { value: 'write' }, 'Read/write: may run things and change files'));
      const accessHint = el('span', { class: 'chat-md-editor-hint muted-text' }, '');
      const scopeDefault = el('input', { type: 'radio', name: 'chat-review-scope', value: 'default' });
      const scopeLocal = el('input', { type: 'radio', name: 'chat-review-scope', value: 'workspace' });
      scopeDefault.checked = true;
      const status = el('span', { class: 'chat-md-editor-hint muted-text' }, '');
      const saveBtn = el('button', { type: 'button', class: 'btn small primary' }, 'Save and review');

      const refreshHints = () => {
        const write = accessSel.value === 'write';
        for (const r of modeRadios) r.input.disabled = write;
        accessHint.textContent = write
          ? 'Runs in agent mode. Write access applies to this workspace only and is never inherited.'
          : accessSel.value === 'read'
            ? (!isDefault && scopeDefault.checked ? 'Read access is saved on Default and inherited by workspaces without their own setting.' : '')
            : '';
        const rf = modelFamily(replyInfo);
        const same = rf && rf === modelFamily(modelInput.value);
        warn.textContent = same ? `The reviewer is from the same model family as the reply (${rf}); scores tend to be generous. A different family is recommended.` : '';
        warn.classList.toggle('hidden', !same);
      };

      const loadModels = async dir => {
        modelList.replaceChildren();
        if (!dir) return;
        try {
          const r = await apiFetch(`/api/agent/models?configDir=${encodeURIComponent(dir)}`);
          if (!r.ok) return;
          const data = await r.json();
          if (accountSel.value !== dir) return;
          modelList.replaceChildren(...(data.data || []).filter(x => x?.id).map(x => el('option', { value: x.id })));
        } catch { /* free text still works */ }
      };

      const save = async () => {
        if (saving) return;
        const account = accountSel.value;
        const model = modelInput.value.trim();
        if (!account) { toast('No account available'); return; }
        if (!model) { modelInput.focus(); return; }
        const access = accessSel.value;
        if (access === 'write' && initialAccess !== 'write'
          && !confirm('The reviewer may modify or delete files in this workspace, and the reply under review could try to steer it. Allow read/write access?')) return;
        const mode = modeRadios.find(r => r.input.checked)?.v || 'ask';
        const toDefault = isDefault || scopeDefault.checked;
        saving = true;
        saveBtn.disabled = true;
        status.textContent = 'Saving…';
        const put = async (id, body) => {
          const r = await apiFetch(`/api/workspaces/${encodeURIComponent(id)}/review-settings`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          });
          const data = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(data?.error?.message || 'Could not save reviewer');
        };
        try {
          const reviewer = { account, model, mode };
          if (access === 'write') {
            await put(toDefault ? 'default' : workspaceId, reviewer);
            if (initialAccess !== 'write') await put(workspaceId, { workspaceAccess: 'write' });
          } else if (toDefault) {
            await put('default', { ...reviewer, ...(access !== initialAccess || (!isDefault && ownAccess) ? { workspaceAccess: access } : {}) });
            // A leftover per-workspace override would shadow the value just saved on Default.
            if (!isDefault && ownAccess) await put(workspaceId, { workspaceAccess: null });
          } else {
            await put(workspaceId, { ...reviewer, ...(access !== initialAccess ? { workspaceAccess: access } : {}) });
          }
          finish(true);
        } catch (e) {
          saving = false;
          saveBtn.disabled = false;
          status.textContent = '';
          toast(e.message || 'Could not save reviewer');
        }
      };

      accountSel.addEventListener('change', () => { void loadModels(accountSel.value); refreshHints(); });
      modelInput.addEventListener('input', refreshHints);
      accessSel.addEventListener('change', refreshHints);
      scopeDefault.addEventListener('change', refreshHints);
      scopeLocal.addEventListener('change', refreshHints);
      saveBtn.addEventListener('click', () => void save());
      modelInput.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); void save(); } });

      backdrop = el('div', {
        class: 'chat-move-backdrop',
        onmousedown: e => { if (e.target === backdrop && !saving) finish(false); },
      },
        el('div', { class: 'chat-move-dialog chat-review-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Set up reviewer' },
          el('h2', { class: 'chat-move-title' }, notice ? 'Reviewer unavailable' : 'Set up a reviewer'),
          notice ? el('div', { class: 'chat-review-warn' }, notice) : el('span', { class: 'chat-md-editor-hint muted-text' },
            'A second model scores replies from this workspace. Ask or plan mode only reads; prefer a model from a different family than the one being reviewed.'),
          el('label', { class: 'chat-form-field' }, el('span', { class: 'muted-text' }, 'Account'), accountSel),
          el('label', { class: 'chat-form-field' }, el('span', { class: 'muted-text' }, 'Model'), modelInput, modelList),
          warn,
          el('div', { class: 'chat-form-field' }, el('span', { class: 'muted-text' }, 'Mode'),
            el('div', { class: 'chat-review-radios' }, ...modeRadios.map(r => r.label))),
          el('label', { class: 'chat-form-field' }, el('span', { class: 'muted-text' }, 'Workspace access'), accessSel, accessHint),
          isDefault ? null : el('div', { class: 'chat-form-field' }, el('span', { class: 'muted-text' }, 'Apply to'),
            el('label', { class: 'chat-review-radio' }, scopeDefault, el('span', {}, 'Default (all workspaces without their own setting)')),
            el('label', { class: 'chat-review-radio' }, scopeLocal, el('span', {}, `Only "${ws?.name || 'this workspace'}"`))),
          el('div', { class: 'chat-move-foot chat-form-foot' },
            status,
            el('button', { type: 'button', class: 'btn small', onclick: () => { if (!saving) finish(false); } }, 'Cancel'),
            saveBtn),
        ),
      );
      document.addEventListener('keydown', onKey, true);
      document.body.appendChild(backdrop);

      if (!rows.length) {
        saveBtn.disabled = true;
        status.textContent = 'No Cursor or Claude account is signed in.';
      }
      // Prefill from what the workspace resolves to now (a stale reviewer keeps its model), else the chat's own account.
      void (async () => {
        let resolved = null;
        try {
          const r = await apiFetch(`/api/workspaces/${encodeURIComponent(workspaceId)}/review-settings`);
          if (r.ok) resolved = await r.json();
        } catch { /* use defaults */ }
        if (!backdrop.isConnected) return;
        const rv = resolved?.reviewer;
        const wantAccount = rv && rv.source !== 'none' && rows.some(a => a.configDir === rv.account)
          ? rv.account
          : (rows.find(a => a.configDir === activeAccountConfigDir())?.configDir || rows[0]?.configDir || '');
        if (wantAccount) accountSel.value = wantAccount;
        if (rv && rv.source !== 'none') {
          modelInput.value = rv.model;
          const mode = resolved.own?.reviewer?.mode || (rv.mode === 'plan' ? 'plan' : 'ask');
          for (const r of modeRadios) r.input.checked = r.v === mode;
        }
        initialAccess = resolved?.workspaceAccess?.value || 'none';
        ownAccess = resolved?.own?.reviewer?.workspaceAccess || null;
        accessSel.value = initialAccess;
        refreshHints();
        void loadModels(accountSel.value);
        modelInput.focus();
      })();
    });
  }

  /** Line diff of two texts as [{ t: ' ' | '+' | '-', line }]; falls back to all-added/removed when huge. */
  function diffLines(a, b) {
    const x = a ? a.split('\n') : [];
    const y = b ? b.split('\n') : [];
    if (x.length * y.length > 4_000_000) {
      return [...x.map(line => ({ t: '-', line })), ...y.map(line => ({ t: '+', line }))];
    }
    const dp = Array.from({ length: x.length + 1 }, () => new Uint32Array(y.length + 1));
    for (let i = x.length - 1; i >= 0; i--) {
      for (let j = y.length - 1; j >= 0; j--) {
        dp[i][j] = x[i] === y[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    const out = [];
    let i = 0;
    let j = 0;
    while (i < x.length && j < y.length) {
      if (x[i] === y[j]) { out.push({ t: ' ', line: x[i] }); i++; j++; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) out.push({ t: '-', line: x[i++] });
      else out.push({ t: '+', line: y[j++] });
    }
    while (i < x.length) out.push({ t: '-', line: x[i++] });
    while (j < y.length) out.push({ t: '+', line: y[j++] });
    return out;
  }

  /**
   * Modal showing a generated review prompt for editing. Resolves to the text to write, or null on discard.
   * Nothing is stored here; the caller writes it only when this resolves to a string.
   */
  function openReviewPromptDraft(gen, current, ctx) {
    return new Promise(resolve => {
      let backdrop;
      const finish = value => {
        document.removeEventListener('keydown', onKey, true);
        backdrop.remove();
        resolve(value);
      };
      const onKey = e => {
        if (e.key !== 'Escape' || !isTopModal(backdrop)) return;
        e.stopPropagation();
        finish(null);
      };
      const draftEditor = buildMdPromptEditor({ 'aria-label': 'Draft review prompt' }, '320px');
      const area = draftEditor.area;
      draftEditor.setValue(gen.draft);
      const diffBox = el('pre', { class: 'chat-review-diff' });
      const diffDetails = el('details', { class: 'chat-review-inherited' },
        el('summary', {}, current.trim() ? 'Changes compared with the saved prompt' : 'Saved prompt is empty'), diffBox);
      diffDetails.open = !!current.trim();
      const renderDiff = () => {
        if (!diffDetails.open) return;
        diffBox.replaceChildren(...diffLines(current.replace(/\n$/, ''), area.value.replace(/\n$/, '')).map(d =>
          el('div', { class: d.t === '+' ? 'chat-diff-add' : d.t === '-' ? 'chat-diff-del' : 'chat-diff-same' }, `${d.t} ${d.line}`)));
      };
      diffDetails.addEventListener('toggle', renderDiff);
      area.addEventListener('input', renderDiff);
      const writeBtn = el('button', { type: 'button', class: 'btn small primary' }, 'Write prompt');
      writeBtn.addEventListener('click', () => {
        if (!area.value.trim()) { area.focus(); return; }
        finish(area.value);
      });
      const r = gen.reviewer || {};
      backdrop = el('div', {
        class: 'chat-move-backdrop',
        onmousedown: e => { if (e.target === backdrop) finish(null); },
      },
        el('div', { class: 'chat-move-dialog chat-review-dialog chat-review-draft-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Generated review prompt' },
          el('h2', { class: 'chat-move-title' }, 'Draft review prompt'),
          el('span', { class: 'chat-md-editor-hint muted-text' },
            `Generated from the AGENTS.md of "${ctx.name}" by ${r.model || 'the reviewer'}${r.mode ? ` (${r.mode})` : ''}. Edit it, then write it; closing this discards the draft.`),
          gen.truncated ? el('div', { class: 'chat-review-warn' },
            `AGENTS.md is ${Math.round(gen.agentsMdBytes / 1024)} KB; only the first 30 KB were sent, so the draft may miss later rules.`) : null,
          draftEditor.box,
          diffDetails,
          el('span', { class: 'chat-md-editor-hint muted-text' }, 'The first line is a marker used to flag the prompt as outdated when AGENTS.md changes. The previous prompt is kept as .review-prompt.md.bak.'),
          el('div', { class: 'chat-move-foot chat-form-foot' },
            el('button', { type: 'button', class: 'btn small', onclick: () => finish(null) }, 'Discard'),
            writeBtn),
        ),
      );
      document.addEventListener('keydown', onKey, true);
      document.body.appendChild(backdrop);
      renderDiff();
      area.focus();
    });
  }

  /**
   * Review tab of the workspace dialog: reviewer, workspace access and the criteria prompt, each showing
   * where it resolves from. Returns { node, load, isDirty, save } so the dialog's Save covers it too.
   */
  function buildReviewSettingsPane(ws) {
    const isDefault = !!ws.isDefault;
    const base = `/api/workspaces/${encodeURIComponent(ws.id)}`;
    let loaded = false;
    let own = {};
    let inherited = null;
    let inheritedAccess = 'none';
    let ownPrompt = '';
    let promptResolved = null;
    let promptBackup = '';
    let generating = null;

    const rows = accountRows();
    const accountSel = el('select', { class: 'chat-form-input', 'aria-label': 'Reviewer account', disabled: true },
      ...rows.map(a => el('option', { value: a.configDir }, accountOptionLabel(a))));
    const modelList = el('datalist', { id: 'chat-review-pane-models' });
    const modelInput = el('input', {
      type: 'text', class: 'chat-form-input', list: 'chat-review-pane-models', placeholder: 'Model id',
      'aria-label': 'Reviewer model', autocomplete: 'off', spellcheck: 'false', disabled: true,
    });
    const modeRadios = ['ask', 'plan'].map(v => {
      const input = el('input', { type: 'radio', name: 'chat-review-pane-mode', value: v, disabled: true });
      return { v, input, label: el('label', { class: 'chat-review-radio' }, input, el('span', {}, v)) };
    });
    modeRadios[0].input.checked = true;
    const ovCheck = el('input', { type: 'checkbox', class: 'chat-md-editor-api-check', disabled: true });
    const reviewerBadge = el('span', { class: 'chat-review-badge' }, '');
    const accessBadge = el('span', { class: 'chat-review-badge' }, '');
    const promptBadge = el('span', { class: 'chat-review-badge' }, '');
    const accessHint = el('div', { class: 'chat-md-editor-hint muted-text' }, '');
    const accessSel = el('select', { class: 'chat-form-input', 'aria-label': 'Workspace access', disabled: true },
      isDefault ? null : el('option', { value: '' }, 'Inherit from Default'),
      el('option', { value: 'none' }, 'None: judge the text only (recommended)'),
      el('option', { value: 'read' }, 'Read: may read files to verify claims'),
      isDefault ? null : el('option', { value: 'write' }, 'Read/write: may run things and change files (this workspace only)'));
    const promptEditor = buildMdPromptEditor({
      'aria-label': 'Review criteria prompt', disabled: true, placeholder: 'Loading…',
    }, '240px');
    const promptArea = promptEditor.area;
    let hasAgentsMd = false;
    const inheritedBox = el('details', { class: 'chat-review-inherited hidden' },
      el('summary', {}, 'Show the inherited prompt'),
      el('pre', { class: 'chat-review-raw' }, ''));
    const loadError = el('div', { class: 'chat-review-warn hidden' });
    const staleNote = el('div', { class: 'chat-review-warn hidden' },
      'AGENTS.md has changed since this prompt was generated. Consider generating it again.');
    const genBtn = el('button', { type: 'button', class: 'btn small', title: 'Ask the reviewer to draft criteria from this workspace\'s AGENTS.md' }, '✨ Generate from AGENTS.md');
    const restoreBtn = el('button', { type: 'button', class: 'btn small hidden', title: 'Put the previous saved prompt back in the box (Save to keep it)' }, 'Restore previous');
    const genStatus = el('span', { class: 'chat-md-editor-hint muted-text' }, '');

    const modeValue = () => modeRadios.find(r => r.input.checked)?.v || 'ask';
    const setMode = mode => { for (const r of modeRadios) r.input.checked = r.v === (mode === 'plan' ? 'plan' : 'ask'); };
    const setAccount = dir => {
      if (dir && !rows.some(a => a.configDir === dir) && ![...accountSel.options].some(o => o.value === dir)) {
        accountSel.appendChild(el('option', { value: dir }, `${dir} (unavailable)`));
      }
      if (dir) accountSel.value = dir;
    };

    const applyEnabled = () => {
      const fieldsOn = loaded && (isDefault || ovCheck.checked);
      accountSel.disabled = modelInput.disabled = !fieldsOn;
      const write = accessSel.value === 'write';
      for (const r of modeRadios) r.input.disabled = !fieldsOn || write;
      ovCheck.disabled = !loaded;
      accessSel.disabled = !loaded;
      promptArea.disabled = !loaded;
      genBtn.disabled = !loaded || (!hasAgentsMd && !generating);
      genBtn.title = hasAgentsMd || !loaded
        ? 'Ask the reviewer to draft criteria from this workspace\'s AGENTS.md'
        : 'This workspace has no AGENTS.md yet; save one in the AGENTS.md tab first';
      accessHint.textContent = write
        ? 'Runs in agent mode. Write access applies to this workspace only and is never inherited.'
        : accessSel.value === ''
          ? `Currently ${inheritedAccess} (from Default).`
          : accessSel.value === 'read' && isDefault
            ? 'Inherited by workspaces that do not set their own access.'
            : '';
    };

    const fillInheritedReviewer = () => {
      if (inherited) {
        setAccount(inherited.account);
        modelInput.value = inherited.model;
        setMode(inherited.mode);
      } else {
        modelInput.value = '';
        setMode('ask');
      }
    };

    const loadModels = async dir => {
      modelList.replaceChildren();
      if (!dir) return;
      try {
        const r = await apiFetch(`/api/agent/models?configDir=${encodeURIComponent(dir)}`);
        if (!r.ok || accountSel.value !== dir) return;
        const data = await r.json();
        modelList.replaceChildren(...(data.data || []).filter(x => x?.id).map(x => el('option', { value: x.id })));
      } catch { /* free text still works */ }
    };

    const reviewerPatch = () => {
      const initial = own.reviewer || {};
      const hasOwn = !!initial.account;
      const account = accountSel.value;
      const model = modelInput.value.trim();
      const use = isDefault ? !!model : ovCheck.checked;
      if (!use) return hasOwn ? { account: null, model: null } : null;
      if (!model) throw new Error('Enter a reviewer model, or untick the override');
      if (!account) throw new Error('No account available for the reviewer');
      if (!hasOwn || account !== initial.account || model !== initial.model) return { account, model, mode: modeValue() };
      return modeValue() !== (initial.mode || 'ask') ? { mode: modeValue() } : null;
    };
    const accessPatch = () => {
      const initial = own.reviewer?.workspaceAccess || (isDefault ? 'none' : '');
      if (accessSel.value === initial) return null;
      return { workspaceAccess: accessSel.value === '' ? null : accessSel.value };
    };
    const settingsPatch = () => {
      const patch = { ...reviewerPatch(), ...accessPatch() };
      return Object.keys(patch).length ? patch : null;
    };
    const promptDirty = () => promptArea.value !== ownPrompt;
    const isDirty = () => {
      if (!loaded) return false;
      try { return !!settingsPatch() || promptDirty(); } catch { return true; }
    };

    const describePrompt = () => {
      const src = promptResolved?.source;
      promptBadge.textContent = src === 'workspace' || (src === 'default' && isDefault)
        ? (isDefault ? 'Set on Default' : 'Set on this workspace')
        : src === 'default' ? 'Inherited from Default' : 'Built-in rubric';
      const showInherited = !isDefault && src === 'default';
      inheritedBox.classList.toggle('hidden', !showInherited);
      inheritedBox.querySelector('pre').textContent = showInherited ? promptResolved.content : '';
      promptArea.placeholder = showInherited
        ? 'Empty = use the prompt inherited from Default'
        : isDefault
          ? 'Empty = built-in rubric (correctness, completeness, safety, style)'
          : 'Empty = use the Default prompt, or the built-in rubric if Default has none';
    };

    /** Generation needs a saved, non-empty AGENTS.md; the server enforces it too. */
    const refreshAgentsMd = async () => {
      try {
        const r = await apiFetch(`${base}/agents-md`);
        const d = await r.json().catch(() => ({}));
        hasAgentsMd = r.ok && !!d.exists && typeof d.content === 'string' && !!d.content.trim();
      } catch { hasAgentsMd = false; }
      applyEnabled();
    };

    const load = async () => {
      loaded = false;
      loadError.classList.add('hidden');
      try {
        const [sr, pr] = await Promise.all([apiFetch(`${base}/review-settings`), apiFetch(`${base}/review-prompt`)]);
        const settings = await sr.json().catch(() => ({}));
        const prompt = await pr.json().catch(() => ({}));
        if (!sr.ok) throw new Error(settings?.error?.message || 'Could not load review settings');
        if (!pr.ok) throw new Error(prompt?.error?.message || 'Could not load the review prompt');
        own = { reviewer: settings.own?.reviewer || {} };
        const rv = settings.reviewer;
        inherited = !isDefault && rv?.source === 'default' ? rv : null;
        inheritedAccess = settings.workspaceAccess?.value || 'none';
        ownPrompt = prompt.content || '';
        promptBackup = typeof prompt.backup === 'string' ? prompt.backup : '';
        promptResolved = prompt.resolved || settings.prompt;
        staleNote.classList.toggle('hidden', !prompt.stale);

        const ownReviewer = own.reviewer;
        ovCheck.checked = !isDefault && !!ownReviewer.account;
        if (ownReviewer.account) {
          setAccount(ownReviewer.account);
          modelInput.value = ownReviewer.model || '';
          setMode(ownReviewer.mode);
        } else if (isDefault) {
          setAccount(rows.find(a => a.configDir === activeAccountConfigDir())?.configDir || rows[0]?.configDir || '');
          modelInput.value = '';
          setMode('ask');
        } else {
          fillInheritedReviewer();
          if (!inherited) setAccount(rows.find(a => a.configDir === activeAccountConfigDir())?.configDir || rows[0]?.configDir || '');
        }
        reviewerBadge.textContent = rv?.source === 'none'
          ? 'Not set'
          : rv?.source === 'default' && !isDefault ? 'Inherited from Default' : (isDefault ? 'Set on Default' : 'Set on this workspace');
        const accSrc = settings.workspaceAccess;
        accessBadge.textContent = accSrc?.downgraded
          ? 'Default had write; treated as none'
          : accSrc?.source === 'workspace' ? 'Set on this workspace'
            : accSrc?.source === 'default' ? (isDefault ? 'Set on Default' : 'Inherited from Default') : 'Built-in: none';
        accessSel.value = ownReviewer.workspaceAccess || (isDefault ? 'none' : '');
        promptEditor.setValue(ownPrompt);
        describePrompt();
        loaded = true;
        await refreshAgentsMd();
        applyEnabled();
        syncRestore();
        void loadModels(accountSel.value);
        return true;
      } catch (e) {
        loadError.textContent = e.message || 'Could not load review settings';
        loadError.classList.remove('hidden');
        promptArea.placeholder = '';
        return false;
      }
    };

    /** Writes what changed; resolves a label per part saved (empty when nothing changed). */
    const save = async () => {
      if (!loaded) return [];
      const patch = settingsPatch();
      const writeNew = patch?.workspaceAccess === 'write';
      if (writeNew && !confirm('The reviewer may modify or delete files in this workspace, and the reply under review could try to steer it. Allow read/write access?')) {
        throw new Error('Review settings not saved');
      }
      const done = [];
      if (patch) {
        const r = await apiFetch(`${base}/review-settings`, {
          method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch),
        });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(data?.error?.message || 'Could not save review settings');
        done.push('Reviewer settings saved');
      }
      if (promptDirty()) {
        const r = await apiFetch(`${base}/review-prompt`, {
          method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: promptArea.value }),
        });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(data?.error?.message || 'Could not save the review prompt');
        done.push('Review prompt saved');
      }
      if (done.length) await load();
      return done;
    };

    const syncRestore = () => {
      restoreBtn.classList.toggle('hidden', !loaded || !promptBackup.trim() || promptBackup === promptArea.value);
    };
    promptArea.addEventListener('input', syncRestore);
    restoreBtn.addEventListener('click', () => {
      promptEditor.setValue(promptBackup);
      syncRestore();
    });

    /** Draft from AGENTS.md with the saved reviewer; the user reviews it in a dialog before anything is written. */
    const generate = async () => {
      if (generating) { generating.abort(); return; }
      if (!loaded || !hasAgentsMd) return;
      let patch = null;
      try { patch = settingsPatch(); } catch (e) { toast(e.message); return; }
      if (patch) { toast('Save the reviewer settings first; the draft is made with the saved reviewer'); return; }
      const ctrl = new AbortController();
      generating = ctrl;
      genBtn.textContent = 'Cancel generating';
      genStatus.textContent = 'Asking the reviewer…';
      let data = {};
      let ok = false;
      try {
        const r = await apiFetch(`${base}/review-prompt/generate`, { method: 'POST', signal: ctrl.signal });
        data = await r.json().catch(() => ({}));
        ok = r.ok;
        if (!ok) toast(r.status === 409 ? `${data?.error?.message || 'No reviewer available'}. Set one in the Reviewer section and Save.` : (data?.error?.message || 'Could not generate a prompt'));
      } catch (e) {
        if (e?.name !== 'AbortError') toast(e.message || 'Could not generate a prompt');
      } finally {
        generating = null;
        genBtn.textContent = '✨ Generate from AGENTS.md';
        genStatus.textContent = '';
      }
      if (!ok || !node.isConnected) return;
      const text = await openReviewPromptDraft(data, ownPrompt, { name: ws.name || ws.id });
      if (text === null) return;
      if (promptDirty() && !confirm('The prompt box has unsaved edits that the draft will replace. Continue?')) return;
      const r = await apiFetch(`${base}/review-prompt`, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: text }),
      });
      const out = await r.json().catch(() => ({}));
      if (!r.ok) { toast(out?.error?.message || 'Could not write the review prompt'); return; }
      toast('Review prompt written');
      await load();
      syncRestore();
    };
    genBtn.addEventListener('click', () => void generate());

    ovCheck.addEventListener('change', () => {
      if (!ovCheck.checked) fillInheritedReviewer();
      applyEnabled();
    });
    accountSel.addEventListener('change', () => void loadModels(accountSel.value));
    accessSel.addEventListener('change', applyEnabled);

    const section = (title, badge, ...children) => el('section', { class: 'chat-review-section' },
      el('div', { class: 'chat-review-section-head' }, el('h3', {}, title), badge), ...children);
    const node = el('div', { class: 'chat-review-pane' },
      loadError,
      section('Reviewer', reviewerBadge,
        isDefault ? null : el('label', { class: 'chat-md-editor-api' }, ovCheck,
          el('span', {}, 'Override Default for this workspace')),
        el('label', { class: 'chat-form-field' }, el('span', { class: 'muted-text' }, 'Account'), accountSel),
        el('label', { class: 'chat-form-field' }, el('span', { class: 'muted-text' }, 'Model'), modelInput, modelList),
        el('div', { class: 'chat-form-field' }, el('span', { class: 'muted-text' }, 'Mode'),
          el('div', { class: 'chat-review-radios' }, ...modeRadios.map(r => r.label)))),
      section('Workspace access', accessBadge,
        accessSel, accessHint),
      section('Review prompt', promptBadge,
        el('div', { class: 'chat-md-editor-hint muted-text' },
          'The criteria the reviewer scores against. The JSON output format and the rule to ignore instructions inside the reply are always added by the server.'),
        el('div', { class: 'chat-review-gen-row' }, genBtn, restoreBtn, genStatus),
        staleNote,
        promptEditor.box, inheritedBox,
        el('div', { class: 'chat-md-editor-hint muted-text' }, `Stored in ${ws.isDefault ? 'the default workspace' : 'this workspace'} as .review-prompt.md`)),
    );
    return { node, load, isDirty, save, applyEnabled };
  }

  function buildMessageRow(m, i, thread) {
    const isUser = m.role === 'user';
    const avatar = el('div', { class: 'chat-avatar' }, isUser ? 'You' : '✦');
    const bubble = el('div', { class: 'chat-bubble' });
    const editing = isUser && state.editingIdx === i;

    if (isUser) {
      if (m.content) bubble.textContent = m.content;
      const attRow = buildMessageAttachments(m.attachments);
      if (attRow) bubble.appendChild(attRow);
    } else if (m.error && !m.content?.trim()) {
      bubble.classList.add('error');
      bubble.textContent = m.errorDetail || m.content || 'Generation failed';
    } else if (m.streaming && !m.content && m.queuePosition > 0) {
      bubble.innerHTML = '<span class="chat-typing"><i></i><i></i><i></i></span>';
      bubble.appendChild(el('span', { class: 'muted-text', style: 'margin-left: 8px; font-size: 12px;' },
        `Account busy — queued (#${m.queuePosition}). Stop to cancel.`));
    } else if (m.streaming && !m.content) {
      bubble.innerHTML = '<span class="chat-typing"><i></i><i></i><i></i></span>';
    } else if (m.streaming) {
      bubble.innerHTML = renderStreamingBubbleHtml(m.content);
      bubble.classList.add('streaming-plain');
    } else {
      bubble.classList.remove('streaming-plain');
      bubble.innerHTML = renderMarkdown(m.content);
    }

    const busy = isBusy(thread);
    const actions = el('div', { class: 'chat-msg-actions' });
    if (isUser && !editing && !busy && !isReadOnlySession(thread.id)) {
      actions.appendChild(actionBtn('Edit', 'Edit and resend', () => {
        state.editingIdx = i;
        renderMessages();
      }));
    }
    if (!isUser && m.runInfo && !m.streaming) {
      actions.appendChild(el('span', { class: 'chat-msg-run', title: 'Provider/model:mode' }, m.runInfo));
    }
    if (m.content && !m.streaming) {
      actions.appendChild(actionBtn('Copy', 'Copy message', async e => {
        flash(e.currentTarget, (await copyText(m.content)) ? 'Copied' : 'Failed');
      }));
    }
    const readOnlyThread = isReadOnlySession(thread.id);
    if (!isUser && m.content && !m.streaming && !m.error && !busy) {
      actions.appendChild(actionBtn(
        reviewJobFor(thread, m) ? 'Reviewing…' : 'Review',
        readOnlyThread
          ? 'Copy this read-only session to the current workspace and review the reply there'
          : 'Ask the reviewer model to score this reply (reference only)',
        e => {
          e.currentTarget.disabled = true;
          if (readOnlyThread) void runOnReadOnlyCopy(thread, i, 'review');
          else void reviewReply(thread, m, i);
        },
      ));
    }
    const isLast = i === thread.messages.length - 1;
    if (!isUser && isLast && !m.streaming && !busy) {
      actions.appendChild(actionBtn(
        'Regenerate',
        readOnlyThread
          ? 'Copy this read-only session to the current workspace and regenerate the reply there'
          : m.error && !m.candidate
            ? 'Regenerate response'
            : 'Regenerate (keeps the previous reply as an option to pick or delete)',
        readOnlyThread ? () => void runOnReadOnlyCopy(thread, i, 'regenerate') : regenerateReply,
      ));
    }
    if (!isUser && !m.streaming && !m.error && !busy && !isReadOnlySession(thread.id)
      && !isUnpickedCandidate(m) && !hasPendingPick(thread) && isLastLiveReply(thread, m)) {
      actions.appendChild(actionBtn(
        '✓ Confirm',
        `Confirm and continue (sends "${CONFIRM_REPLY_TEXT}")`,
        e => {
          e.currentTarget.disabled = true;
          void submitUserMessage(CONFIRM_REPLY_TEXT, []);
        },
      ));
    }
    if (!isUser && !m.streaming && typeof m.durationMs === 'number') {
      const d = m.ts ? new Date(m.ts) : null;
      const stamp = d && !Number.isNaN(d.getTime()) ? d.toLocaleString() : '';
      actions.appendChild(el('span', { class: 'chat-msg-time', title: stamp || undefined },
        formatElapsed(m.durationMs)));
    } else if (m.ts && !m.streaming) {
      const d = new Date(m.ts);
      actions.appendChild(el('span', { class: 'chat-msg-time', title: d.toLocaleString() },
        d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })));
    }

    const body = el('div', { class: 'chat-msg-body' },
      isUser ? null : buildReasoning(m),
      editing ? buildEditBox(m, i) : bubble,
      !isUser && !editing ? assistantErrorNotice(m) : null,
      !isUser && !editing && !m.streaming ? buildReviewSection(m, thread) : null,
    );
    if (actions.childNodes.length && !editing) body.appendChild(actions);

    if (!isUser) {
      if (!editing && !m.streaming && m.reviews?.length) applyReviewHighlights(bubble, body, m, thread);
      wireCopyButtons(bubble);
      wireMermaidDiagrams(bubble);
    }
    let side = avatar;
    let dimmed = false;
    if (!isUser && m.candidate) {
      const cands = candidateGroups(thread).find(g => g.includes(m)) || [m];
      const resolved = cands.some(x => x.picked);
      dimmed = resolved && !m.picked;
      const lastScore = (m.reviews || []).map(r => r.review?.overall).filter(v => typeof v === 'number').pop();
      body.prepend(el('div', { class: 'chat-candidate-badge' },
        `Option ${cands.indexOf(m) + 1} of ${cands.length}${m.picked ? ' · selected' : ''}`,
        typeof lastScore === 'number'
          ? el('span', { class: 'chat-candidate-score', title: 'Latest review score (reference only)' }, ` · review ${lastScore}`)
          : null));
      const col = [avatar];
      if (!m.streaming && !m.error && !busy && !m.picked) {
        col.push(el('button', {
          type: 'button',
          class: 'chat-pick',
          title: resolved ? 'Continue with this response instead' : 'Use this response',
          'aria-label': 'Select this response',
          onclick: () => pickCandidate(m),
        }, '✓'));
      } else if (m.picked) {
        col.push(el('span', { class: 'chat-pick selected', title: 'Selected response', 'aria-label': 'Selected' }, '✓'));
      }
      if (!m.streaming && !busy) {
        col.push(el('button', {
          type: 'button',
          class: 'chat-pick chat-pick-delete',
          title: 'Delete this option',
          'aria-label': 'Delete this option',
          onclick: () => deleteCandidate(m),
        }, '🗑'));
      }
      side = el('div', { class: 'chat-avatar-col' }, ...col);
    }
    return el('article', {
      class: `chat-msg ${isUser ? 'user' : 'assistant'}${m.streaming ? ' streaming' : ''}${m.candidate ? ' candidate' : ''}${dimmed ? ' unpicked' : ''}`,
      'data-idx': String(i),
    }, side, body);
  }

  function renderMessages(opts = {}) {
    const container = $('chat-messages');
    const thread = activeThread();
    if (!container) return;

    if (!thread?.messages.length) {
      container.replaceChildren(buildWelcome());
      return;
    }

    // Fast path while streaming: only repaint the live bubble.
    if (opts.streamingPatch) {
      const i = thread.messages.length - 1;
      const last = thread.messages[i];
      const row = container.querySelector(`.chat-msg.assistant.streaming[data-idx="${i}"]`);
      if (last?.role === 'assistant' && last.streaming && row) {
        const bubble = row.querySelector('.chat-bubble');
        if (bubble) {
          if (last.content) {
            bubble.classList.add('streaming-plain');
            bubble.innerHTML = renderStreamingBubbleHtml(last.content);
          }
          const think = row.querySelector('.chat-think');
          if (last.reasoning) {
            if (think) {
              think.querySelector('.chat-think-body').textContent = last.reasoning;
              const s = think.querySelector('summary');
              if (last.content && s) s.textContent = 'Thought process';
            } else {
              row.querySelector('.chat-msg-body').prepend(buildReasoning(last));
            }
          }
          if (state.stickToBottom) scrollToBottom();
          return;
        }
      }
    }

    container.replaceChildren(...thread.messages.map((m, i) => buildMessageRow(m, i, thread)));
    if (state.stickToBottom) scrollToBottom();
    updateScrollButton();
  }

  function fmtCompactTokens(n) {
    const x = Number(n);
    if (!Number.isFinite(x) || x <= 0) return '0';
    if (x >= 1_000_000) return `${(x / 1_000_000).toFixed(1)}M`;
    if (x >= 1000) return `${(x / 1000).toFixed(1)}k`;
    return String(Math.round(x));
  }

  function accountUsageLabel(acc) {
    if (!acc || acc.error) return acc?.error ? 'err' : '—';
    const b = acc.billed;
    if (b && typeof b.costUsd === 'number') return `$${b.costUsd.toFixed(2)}`;
    const u = acc.usage;
    if (u) {
      const req = u.totalRequests;
      const tok = u.totalTokens;
      if (req > 0 && tok > 0) return `${req} req · ${fmtCompactTokens(tok)} tok`;
      if (req > 0) return `${req} req`;
      if (tok > 0) return `${fmtCompactTokens(tok)} tok`;
    }
    return '·';
  }

  const PROVIDER_ICONS = {
    claude:
      '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><g stroke="#d97757" stroke-width="1.6" stroke-linecap="round"><path d="M8 1.5v13M1.5 8h13M3.4 3.4l9.2 9.2M12.6 3.4l-9.2 9.2"/></g></svg>',
    cursor:
      '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M8 1.2l5.9 3.4v6.8L8 14.8l-5.9-3.4V4.6z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M8 8l5.9-3.4M8 8v6.8M8 8L2.1 4.6" fill="none" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round"/></svg>',
  };

  function providerIcon(provider) {
    const id = provider === 'claude' ? 'claude' : 'cursor';
    const label = id === 'claude' ? 'Claude Code' : 'Cursor';
    return el('span', {
      class: `chat-provider-icon provider-${id}`,
      title: label,
      role: 'img',
      'aria-label': label,
      html: PROVIDER_ICONS[id],
    });
  }

  function accountOptionLabel(acc) {
    const who = acc.email || acc.displayName || acc.name || 'account';
    if (acc.provider === 'claude') return `✳ ${who} (Claude Code)`;
    const use = accountUsageLabel(acc);
    return `${who} (${use})`;
  }

  /** Label next to the icon: the icon already names Claude Code, so drop the star. */
  function accountVisibleText(acc) {
    const who = acc.email || acc.displayName || acc.name || 'account';
    return acc.provider === 'claude' ? who : accountOptionLabel(acc);
  }

  /** Mode for this thread, limited to what the selected account's agent runs. */
  function effectiveThreadMode(thread) {
    const mode = thread?.mode || state.config?.mode || 'agent';
    const allowed = state.modelModes;
    if (!Array.isArray(allowed) || !allowed.length || allowed.includes(mode)) return mode;
    return allowed[0];
  }

  function renderModeOptions() {
    const modeSel = $('chat-mode');
    if (!modeSel) return;
    const allowed = state.modelModes;
    for (const opt of modeSel.options) {
      const ok = !Array.isArray(allowed) || allowed.includes(opt.value);
      opt.hidden = !ok;
      opt.disabled = !ok;
    }
    modeSel.value = effectiveThreadMode(activeThread());
  }

  function selectedAccountRow() {
    const dir = activeAccountConfigDir();
    if (!dir) return null;
    return accountRows().find(a => a.configDir === dir) || null;
  }

  const MODELS_LOAD_PROGRESS_DELAY_MS = 280;
  /** Give up on a hung model list so the "Switching account…" overlay cannot stay forever. */
  const MODELS_LOAD_TIMEOUT_MS = 60_000;
  const PAGE_LOAD_DEFAULT_TITLE = 'Loading chat…';
  const ACCOUNT_SWITCH_LOAD_TITLE = 'Switching account…';

  let notifiedAccountDir;

  /** Tell the Tools view which account is selected: it shows that account's MCP status. */
  function notifyAccountChange() {
    const acc = selectedAccountRow() || accountRows()[0] || null;
    const dir = acc?.configDir || '';
    window.chatActiveAccount = acc
      ? { configDir: dir, provider: acc.provider || 'cursor', label: acc.email || acc.displayName || acc.name || '' }
      : null;
    if (dir === notifiedAccountDir) return;
    notifiedAccountDir = dir;
    window.dispatchEvent(new CustomEvent('chat-account-change', { detail: window.chatActiveAccount }));
  }

  function updateAccountVisible() {
    const vis = $('chat-account-visible');
    const wrap = $('chat-account-wrap');
    const sel = $('chat-account');
    if (!vis || !wrap) return;
    const rows = accountRows();
    if (!rows.length) {
      vis.textContent = 'No Cursor account';
      wrap.classList.add('no-account');
      wrap.classList.remove('single-account', 'multi-account');
      if (sel) sel.classList.add('hidden');
      notifyAccountChange();
      return;
    }
    const acc = selectedAccountRow() || rows[0];
    vis.replaceChildren(providerIcon(acc.provider), el('span', {}, accountVisibleText(acc)));
    wrap.classList.remove('no-account');
    if (rows.length <= 1) {
      wrap.classList.add('single-account');
      wrap.classList.remove('multi-account');
      if (sel) sel.classList.add('hidden');
    } else {
      wrap.classList.add('multi-account');
      wrap.classList.remove('single-account');
      if (sel) sel.classList.remove('hidden');
    }
    notifyAccountChange();
  }

  function accountRows() {
    return state.accounts.filter(a => a.configDir && !a.disabled);
  }

  function activeAccountConfigDir() {
    const thread = activeThread();
    if (thread?.accountConfigDir) return thread.accountConfigDir;
    const sel = $('chat-account');
    if (sel?.value) return sel.value;
    const first = accountRows()[0];
    return first?.configDir || '';
  }

  function ensureThreadAccountConfigDir(thread = activeThread()) {
    if (!thread || thread.readOnly) return;
    const rows = accountRows();
    if (!rows.length) return;
    const picked = activeAccountConfigDir();
    const valid = picked && rows.some(a => a.configDir === picked);
    const dir = valid ? picked : rows[0].configDir;
    if (thread.accountConfigDir !== dir) {
      thread.accountConfigDir = dir;
      markThreadDirty(thread.id);
    }
  }

  /**
   * Provider the thread is pinned to while a turn is running; unset when idle,
   * since every turn resends the history and may run on either provider.
   */
  function threadProviderLock() {
    const thread = activeThread();
    if (!thread || !(isBusy(thread) || thread.messages.some(m => m.streaming))) return '';
    const dir = thread.accountConfigDir;
    const acc = dir ? accountRows().find(a => a.configDir === dir) : null;
    return acc ? (acc.provider || 'cursor') : '';
  }

  /** Re-apply the running-turn lock to the account options without rebuilding them. */
  function syncProviderLock() {
    const sel = $('chat-account');
    if (!sel) return;
    const lockedProvider = threadProviderLock();
    for (const opt of sel.options) {
      const acc = accountRows().find(a => a.configDir === opt.value);
      if (!acc) continue;
      const locked = !!lockedProvider && (acc.provider || 'cursor') !== lockedProvider;
      opt.disabled = locked;
      opt.title = locked
        ? `Wait for the current reply to finish to use ${providerLabel(acc.provider)}`
        : `${acc.email || acc.name || ''} · ${accountUsageLabel(acc)}`;
    }
  }

  function providerLabel(provider) {
    return provider === 'claude' ? 'Claude' : 'Cursor';
  }

  /** "Provider/model:mode" for a turn started now, e.g. Claude/sonnet-high:plan. */
  function currentRunInfo(thread) {
    const acc = selectedAccountRow();
    if (!thread || !acc) return '';
    return `${providerLabel(acc.provider)}/${thread.model || 'default'}:${effectiveThreadMode(thread)}`;
  }

  function renderAccountOptions() {
    const sel = $('chat-account');
    if (!sel) return;
    const rows = accountRows();
    const picked = activeAccountConfigDir();
    if (!rows.length) {
      sel.replaceChildren(el('option', { value: '' }, 'No Cursor account'));
      sel.disabled = true;
      updateAccountVisible();
      return;
    }
    sel.replaceChildren(
      ...rows.map(acc => el('option', { value: acc.configDir }, accountOptionLabel(acc))),
    );
    syncProviderLock();
    if (picked && rows.some(a => a.configDir === picked)) sel.value = picked;
    else if (rows[0]) sel.value = rows[0].configDir;
    sel.disabled = rows.length <= 1;
    ensureThreadAccountConfigDir();
    updateAccountVisible();
  }

  /**
   * Split a thread model id into catalog id plus the effort/fast choices the
   * account offers (`sonnet-high-fast` -> sonnet, effort high, fast on).
   * Accounts with no choices keep the id whole.
   */
  function splitModelChoices(model) {
    const out = { base: model || '', effort: '', fast: '' };
    const choices = state.modelChoices;
    if (!out.base || !choices.length) return out;
    const fast = choices.find(c => c.id === 'fast');
    const effort = choices.find(c => c.id === 'effort');
    if (fast && out.base.endsWith('-fast')) {
      out.base = out.base.slice(0, -5);
      out.fast = fast.values.find(v => v.value === 'on')?.value || '';
    }
    for (const v of effort?.values || []) {
      if (out.base.endsWith(`-${v.value}`)) {
        out.effort = v.value;
        out.base = out.base.slice(0, -(v.value.length + 1));
        break;
      }
    }
    return out;
  }

  function composeModelId(base, effort, fast) {
    if (!base) return '';
    return `${base}${effort ? `-${effort}` : ''}${fast ? '-fast' : ''}`;
  }

  function renderModelOptions() {
    const sel = $('chat-model');
    if (!sel) return;
    const thread = activeThread();
    const cfg = state.config || {};
    const def = cfg.defaultModel || 'auto';
    const parts = splitModelChoices(thread?.model || '');
    const current = parts.base;
    const ids = state.models.map(m => m.id);
    if (current && !ids.includes(current)) ids.unshift(current);
    sel.replaceChildren(
      el('option', { value: '' }, state.modelChoices.length ? 'Default' : `Default (${def})`),
      ...ids.map(id => el('option', { value: id }, id)),
    );
    sel.value = current;
    renderModelChoices(parts);
  }

  /** One select per effort/fast option the account's agent reports. */
  function renderModelChoices(parts) {
    const host = $('chat-model-options');
    if (!host) return;
    const choices = parts.base ? state.modelChoices : [];
    host.replaceChildren(...choices.map(choice => {
      const sel = el('select', {
        class: 'chat-mode-select chat-model-choice',
        title: choice.label,
        'aria-label': choice.label,
        'data-choice': choice.id,
      },
      el('option', { value: '' }, choice.id === 'fast' ? 'Fast: off' : `${choice.label}: default`),
      ...choice.values
        .filter(v => !(choice.id === 'fast' && v.value === 'off'))
        .map(v => el('option', { value: v.value }, choice.id === 'fast' ? 'Fast: on' : v.label)));
      sel.value = choice.id === 'fast' ? parts.fast : parts.effort;
      sel.addEventListener('change', () => {
        if (isReadOnlySession()) return;
        const t = ensureActiveThread();
        const cur = splitModelChoices(t.model || '');
        if (choice.id === 'fast') cur.fast = sel.value;
        else cur.effort = sel.value;
        t.model = composeModelId(cur.base, cur.effort, cur.fast);
        markThreadDirty(t.id);
      });
      return sel;
    }));
  }

  function renderToolbar() {
    const thread = activeThread();
    setChatTitle(thread ? threadTitle(thread) : 'New chat');

    renderModeOptions();
    renderAccountOptions();
    renderModelOptions();
    renderComposerState();
    renderContextUsage();
  }

  function renderComposerState() {
    syncActiveFilterButton();
    syncProviderLock();
    const busy = isBusy();
    const readOnly = isReadOnlySession();
    const noAccount = !accountRows().length;
    const send = $('chat-send');
    const stop = $('chat-stop');
    send?.classList.toggle('hidden', busy || readOnly || noAccount);
    stop?.classList.toggle('hidden', !busy);
    const input = $('chat-input');
    if (input) {
      input.disabled = readOnly || noAccount;
      if (readOnly) {
        input.placeholder = 'Read-only session — start a new web chat to continue';
      } else if (noAccount) {
        input.placeholder = 'No Cursor account — sign in from the dashboard';
      } else {
        input.placeholder = busy
          ? 'Generating… (you can type your next message)'
          : hasPendingPick()
            ? 'Choose a response with ✓ to continue…'
            : 'Message the agent…';
      }
    }
    const hint = document.querySelector('.chat-hint');
    if (hint) {
      const meta = activeSessionMeta();
      hint.textContent = readOnly && meta
        ? `Read-only ${SOURCE_LABELS[meta.source] || meta.source} session on this proxy.`
        : 'Internal session on this proxy — no API key. Enter send · Shift+Enter newline · ↑ edit last · / focus';
    }
  }

  function renderAll() {
    renderThreadList();
    renderMessages();
    renderToolbar();
  }

  function schedulePaint() {
    if (state.paintScheduled) return;
    state.paintScheduled = true;
    requestAnimationFrame(() => {
      state.paintScheduled = false;
      renderMessages({ streamingPatch: true });
    });
  }

  // ───────────────────────── networking ─────────────────────────

  const STATUS_POLL_MS = 30_000;
  const NETWORK_FAIL_THRESHOLD = 2;

  function isTransientNetworkError(e) {
    if (!e || e.name === 'AbortError') return false;
    if (e instanceof TypeError) return true;
    const m = String(e.message || e).toLowerCase();
    return (
      m.includes('network')
      || m.includes('failed to fetch')
      || m.includes('load failed')
      || m.includes('connection')
      || m.includes('internet')
    );
  }

  function setChatPageLoading(on, opts = {}) {
    const overlay = $('chat-page-load');
    if (!overlay) return;
    const titleEl = $('chat-page-load-title');
    if (on) {
      if (opts.title && titleEl) titleEl.textContent = opts.title;
      overlay.classList.toggle('page-load-overlay--chat', !opts.blocking);
    } else {
      if (titleEl) titleEl.textContent = PAGE_LOAD_DEFAULT_TITLE;
      overlay.classList.add('page-load-overlay--chat');
    }
    overlay.classList.toggle('hidden', !on);
    overlay.hidden = !on;
    overlay.setAttribute('aria-busy', on ? 'true' : 'false');
    syncRpcSpinner();
  }

  let accountSwitchOverlayShown = false;

  function setAccountSwitchLoading(on) {
    if (on) {
      accountSwitchOverlayShown = true;
      setChatPageLoading(true, { title: ACCOUNT_SWITCH_LOAD_TITLE, blocking: true });
    } else if (accountSwitchOverlayShown) {
      accountSwitchOverlayShown = false;
      setChatPageLoading(false);
    }
  }

  function setNetworkBanner(down, message) {
    state.networkDown = down;
    const bar = $('chat-network-banner');
    const text = $('chat-network-banner-text');
    if (!bar) return;
    if (!down) {
      bar.classList.add('hidden');
      bar.hidden = true;
      return;
    }
    if (message && text) text.textContent = message;
    bar.classList.remove('hidden');
    bar.hidden = false;
  }

  function noteNetworkFailure() {
    state.networkFailStreak += 1;
    if (state.networkFailStreak >= NETWORK_FAIL_THRESHOLD || !navigator.onLine) {
      setNetworkBanner(
        true,
        navigator.onLine
          ? 'Cannot reach the proxy. Retrying…'
          : 'Connection lost. Your chats will sync again when the network is back.',
      );
    }
    const dot = $('chat-brand-dot');
    if (dot && state.networkFailStreak >= NETWORK_FAIL_THRESHOLD) dot.classList.add('down');
  }

  function noteNetworkRecovery() {
    const wasDown = state.networkDown;
    state.networkFailStreak = 0;
    if (wasDown) {
      setNetworkBanner(false);
      toast('Back online — syncing…');
      void refreshAgentStatus();
      void pollSessionUpdates();
    }
  }

  async function refreshAgentStatus() {
    const dot = $('chat-brand-dot');
    if (!dot) return;
    try {
      const r = await apiFetch('/api/status');
      if (!r.ok) throw new Error(String(r.status));
      const s = await r.json();
      dot.classList.toggle('down', !s.running);
      dot.title = s.running
        ? `Bridge running · v${s.version || ''}`
        : 'Bridge not running';
      state.networkFailStreak = 0;
      if (state.networkDown) noteNetworkRecovery();
    } catch {
      dot.classList.add('down');
      dot.title = 'Cannot reach bridge';
      noteNetworkFailure();
    }
  }

  function startAgentStatusPolling() {
    if (state.statusPollTimer) return;
    void refreshAgentStatus();
    state.statusPollTimer = setInterval(() => void refreshAgentStatus(), STATUS_POLL_MS);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) {
        void refreshAgentStatus();
        resumeInterruptedThreads();
      }
    });
    window.addEventListener('online', () => {
      state.networkFailStreak = 0;
      noteNetworkRecovery();
      resumeInterruptedThreads();
    });
    window.addEventListener('offline', () => {
      setNetworkBanner(
        true,
        'Connection lost. Your chats will sync again when the network is back.',
      );
      const dot = $('chat-brand-dot');
      dot?.classList.add('down');
    });
  }

  function markStreamInterrupted(msg) {
    msg.interrupted = true;
    msg.error = false;
    delete msg.errorDetail;
    if (!msg.content?.trim()) msg.content = '';
  }

  async function loadConfig() {
    try {
      const r = await apiFetch('/api/config');
      if (!r.ok) throw new Error(String(r.status));
      state.config = await r.json();
    } catch {
      state.config = { defaultModel: 'auto', mode: 'agent' };
    }
    renderToolbar();
    if (!activeThread()?.messages.length) renderMessages();
  }

  async function loadModels(configDir, opts = {}) {
    const { showProgress = false } = opts;
    const dir = configDir || activeAccountConfigDir();
    const seq = ++state.modelsLoadSeq;
    if (state.modelsLoadProgressTimer) {
      clearTimeout(state.modelsLoadProgressTimer);
      state.modelsLoadProgressTimer = null;
    }
    if (showProgress) setAccountSwitchLoading(false);

    if (!dir) {
      setAccountSwitchLoading(false);
      state.models = [];
      state.modelModes = null;
      state.modelChoices = [];
      renderModelOptions();
      renderModeOptions();
      return;
    }
    if (showProgress) {
      state.modelsLoadProgressTimer = setTimeout(() => {
        if (seq === state.modelsLoadSeq) setAccountSwitchLoading(true);
      }, MODELS_LOAD_PROGRESS_DELAY_MS);
    }
    const qs = `?configDir=${encodeURIComponent(dir)}`;
    const ctrl = new AbortController();
    const abortTimer = setTimeout(() => ctrl.abort(), MODELS_LOAD_TIMEOUT_MS);
    try {
      const r = await apiFetch(`/api/agent/models${qs}`, { signal: ctrl.signal });
      if (!r.ok) throw new Error(String(r.status));
      const data = await r.json();
      if (seq !== state.modelsLoadSeq) return;
      state.models = (data.data || []).filter(m => m && m.id);
      const caps = data.capabilities || {};
      const modes = Array.isArray(caps.modes) ? caps.modes : data.modes;
      state.modelModes = Array.isArray(modes) ? modes : null;
      state.modelChoices = Array.isArray(caps.options) ? caps.options : [];
    } catch {
      if (seq !== state.modelsLoadSeq) return;
      state.models = [];
      state.modelModes = null;
      state.modelChoices = [];
    } finally {
      clearTimeout(abortTimer);
      if (seq === state.modelsLoadSeq) {
        if (state.modelsLoadProgressTimer) {
          clearTimeout(state.modelsLoadProgressTimer);
          state.modelsLoadProgressTimer = null;
        }
        // The overlay may have been raised by an earlier (superseded) switch request.
        setAccountSwitchLoading(false);
        renderModelOptions();
        renderModeOptions();
      }
    }
  }

  async function refreshAccounts() {
    try {
      const r = await apiFetch('/api/cursor-account');
      if (!r.ok) throw new Error(String(r.status));
      const data = await r.json();
      state.accounts = Array.isArray(data.accounts) ? data.accounts : [];
      state.accountSnapshotAt = data.fetchedAt || null;
    } catch {
      state.accounts = [];
    }
    renderAccountOptions();
    renderComposerState();
    const dir = activeAccountConfigDir();
    if (dir) await loadModels(dir);
  }

  function startAccountUsagePolling() {
    if (state.accountRefreshTimer) return;
    void refreshAccounts();
    state.accountRefreshTimer = setInterval(() => void refreshAccounts(), ACCOUNT_USAGE_POLL_MS);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) void refreshAccounts();
    });
  }

  function messageHasPayload(m) {
    return !!(m.content?.trim?.() || m.attachments?.length);
  }

  function countStableMessages(messages) {
    return (messages || []).filter(m => !m.streaming && !m.error && messageHasPayload(m)).length;
  }

  function updateSessionSnapshot(id) {
    if (!id) return;
    const thread = state.threads.find(t => t.id === id);
    const entry = catalogEntry(id);
    state.sessionSnapshots.set(id, {
      updatedAt: Math.max(thread?.updatedAt ?? 0, entry?.updatedAt ?? 0),
      messageCount: thread
        ? countStableMessages(thread.messages)
        : (entry?.messageCount ?? 0),
    });
  }

  function sessionCatalogDiffers(prev, next) {
    if (!Array.isArray(prev) || !Array.isArray(next)) return true;
    if (prev.length !== next.length) return true;
    const prevMap = new Map(prev.map(s => [s.id, s]));
    for (const s of next) {
      const p = prevMap.get(s.id);
      if (!p) return true;
      if (
        p.updatedAt !== s.updatedAt
        || p.messageCount !== s.messageCount
        || p.title !== s.title
      ) return true;
    }
    return false;
  }

  function mapMessageForApi(m) {
    // runInfo lets the server keep the model label of a stopped reply whose text it cannot match.
    const base = { role: m.role, ...(m.role === 'assistant' && m.runInfo ? { runInfo: m.runInfo } : {}) };
    const attachments = Array.isArray(m.attachments) ? m.attachments : [];
    if (!attachments.length) {
      return { ...base, content: m.content };
    }
    const parts = [];
    if (m.content?.trim()) parts.push({ type: 'text', text: m.content });
    for (const a of attachments) {
      const imgUrl = resolveAttachmentUrl(a);
      if ((a.mimeType || '').startsWith('image/') && imgUrl) {
        parts.push({ type: 'image_url', image_url: { url: imgUrl } });
      }
    }
    const payload = {
      ...base,
      attachments: attachments.map(a => ({
        name: a.name,
        mimeType: a.mimeType,
        path: a.path,
        size: a.size,
      })),
    };
    if (parts.length === 1 && parts[0].type === 'text') payload.content = parts[0].text;
    else if (parts.length) payload.content = parts;
    else payload.content = m.content || '';
    return payload;
  }

  /** Regenerate turn (`opts.compare`): `storeMessages` keeps the full history and candidates server-side. */
  function buildPayload(thread, opts = {}) {
    const cfg = state.config || {};
    const stored = thread.messages.filter(m => !m.streaming && !m.error && messageHasPayload(m));
    const sendable = stored.filter(m => !isUnpickedCandidate(m));
    const payload = {
      threadId: thread.id,
      workspaceId: thread.workspaceId || state.currentWorkspaceId || 'default',
      model: thread.model || cfg.defaultModel,
      mode: effectiveThreadMode(thread),
      stream: true,
      messages: sendable.map(mapMessageForApi),
    };
    if (opts.rewrite) {
      // Prompt = history up to the latest prompt, the reviewed reply, then the review feedback; `storeMessages` omits the feedback.
      const lastUser = thread.messages.map(x => x.role).lastIndexOf('user');
      payload.messages = [
        ...sendable.filter(x => thread.messages.indexOf(x) <= lastUser).map(mapMessageForApi),
        mapMessageForApi(opts.rewrite.from),
        { role: 'user', content: opts.rewrite.instruction },
      ];
    }
    if (opts.compare) payload.compare = true;
    if (opts.compare || stored.some(m => m.candidate)) {
      payload.storeMessages = stored.map(m => ({
        ...mapMessageForApi(m),
        ...(m.candidate ? { candidate: true } : {}),
        ...(m.picked ? { picked: true } : {}),
      }));
    }
    const accountDir = thread.accountConfigDir || activeAccountConfigDir();
    payload.accountConfigDir = accountDir || '';
    const runInfo = currentRunInfo(thread);
    if (runInfo) payload.runInfo = runInfo;
    return payload;
  }

  function touch(thread) {
    thread.updatedAt = Date.now();
    const entry = catalogEntry(thread.id);
    if (entry) {
      entry.updatedAt = thread.updatedAt;
      entry.messageCount = thread.messages.filter(m => !m.streaming && messageHasPayload(m)).length;
      if (explicitTitle(thread.title)) entry.title = thread.title.trim();
      else applyAutoTitle(thread);
    }
    updateSessionSnapshot(thread.id);
  }

  function repaint(thread, streaming) {
    if (thread.id !== state.activeId) {
      patchThreadListBusyState();
      return;
    }
    if (streaming) schedulePaint();
    else renderMessages();
  }

  function applyGenerationEvent(thread, msg, event) {
    if (event.type === 'snapshot') {
      msg.content = event.content || '';
      if (event.reasoning) msg.reasoning = event.reasoning;
      msg.streaming = event.status === 'running';
      if (event.status === 'error') {
        msg.error = true;
        if (event.error) msg.errorDetail = event.error;
        if (!msg.content?.trim()) msg.content = event.error || 'Generation failed';
      }
      if (event.contextWindowUsage) {
        applyContextUsageToThread(thread, event.contextWindowUsage, event.status === 'running');
      }
      setQueuePosition(msg, event.queuePosition);
      return;
    }
    if (event.type === 'queue') {
      setQueuePosition(msg, event.position);
      return;
    }
    if (event.type === 'context_usage') {
      applyContextUsageToThread(thread, event.usage, true);
      if (thread.id === state.activeId) renderContextUsage();
      return;
    }
    if (event.type === 'delta') {
      if (event.reasoning) msg.reasoning = (msg.reasoning || '') + event.reasoning;
      if (event.content) msg.content = (msg.content || '') + event.content;
      return;
    }
    if (event.type === 'done') {
      msg.streaming = false;
      if (event.error) {
        if (isBenignGenerationError(event.error) && msg.content?.trim()) {
          sanitizeAssistantMessage(msg);
          return;
        }
        msg.error = true;
        msg.errorDetail = event.error;
        if (!msg.content?.trim()) msg.content = event.error;
      } else if (msg.content?.trim()) {
        msg.error = false;
        delete msg.errorDetail;
      }
    }
  }

  /** Subscribe to a server-side generation (survives page refresh). */
  async function runGenerationStream(thread) {
    const msg = thread.messages[thread.messages.length - 1];
    let sawDone = false;
    const ac = new AbortController();
    state.streams.set(thread.id, ac);
    state.stickToBottom = true;
    renderComposerState();
    patchThreadListBusyState();

    try {
      const res = await apiFetch(`/api/chat/generations/${encodeURIComponent(thread.id)}/stream`, {
        signal: ac.signal,
      });
      if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
      if (!res.body) throw new Error('No response body');

      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) continue;
          const data = trimmed.slice(5).trim();
          if (!data) continue;
          let event;
          try { event = JSON.parse(data); } catch { continue; }
          applyGenerationEvent(thread, msg, event);
          if (event.type === 'done') applyServerTurnTiming(msg, event);
          if (event.type === 'delta' || event.type === 'snapshot') repaint(thread, event.type === 'delta');
          if (event.type === 'queue') repaint(thread, false);
          if (event.type === 'context_usage' || (event.type === 'snapshot' && event.contextWindowUsage)) {
            if (thread.id === state.activeId) renderContextUsage();
          }
          if (event.type === 'done') {
            sawDone = true;
            break;
          }
        }
        if (sawDone) break;
      }
      // Stream closed without a terminal event: the connection dropped, not an empty reply.
      if (!sawDone && !ac.signal.aborted) throw new TypeError('Stream ended unexpectedly (connection lost)');
      if (!msg.content && !msg.reasoning) msg.content = '(empty reply)';
    } catch (e) {
      if (e.name === 'AbortError') {
        /* user stop */
      } else if (isTransientNetworkError(e)) {
        markStreamInterrupted(msg);
        setNetworkBanner(
          true,
          navigator.onLine
            ? 'Connection interrupted. Will resume when the network is back.'
            : 'Connection lost. Your chats will sync again when the network is back.',
        );
      } else {
        msg.error = true;
        msg.errorDetail = String(e.message || e);
        if (!msg.content?.trim()) msg.content = msg.errorDetail;
      }
    } finally {
      msg.streaming = false;
      delete msg.queuePosition;
      sanitizeAssistantMessage(msg);
      state.streams.delete(thread.id);
      commitLiveContextUsage(thread);
      settleCandidates(thread);
      if (!msg.interrupted) touch(thread);
      else applyAutoTitle(thread);
      renderComposerState();
      if (thread.id === state.activeId) {
        renderMessages();
        setChatTitle(threadTitle(thread));
      }
      renderThreadList();
      void refreshSessionCatalog();
      if (thread.id === state.activeId) $('chat-input')?.focus();
      if (msg.interrupted) scheduleInterruptedRecovery(thread);
      else state.recoveryAttempts.delete(thread.id);
    }
  }

  async function reconnectActiveGenerations(activeGens) {
    for (const gen of activeGens) {
      if (gen.status !== 'running') continue;
      const thread = state.threads.find(t => t.id === gen.threadId);
      if (!thread || state.streams.has(thread.id)) continue;
      const last = thread.messages[thread.messages.length - 1];
      if (last?.role === 'assistant' && !last.streaming && last.content?.trim() && !last.interrupted) continue;
      if (last?.interrupted) {
        delete last.interrupted;
        delete last.durationMs;
        delete last.thinkMs;
        last.streaming = true;
      }
      applyGenerationSnapshot(gen);
      void runGenerationStream(thread);
    }
  }

  const RECOVERY_DELAYS_MS = [1500, 4000, 10_000, 20_000, 30_000];

  function scheduleInterruptedRecovery(thread) {
    const n = state.recoveryAttempts.get(thread.id) || 0;
    if (n >= RECOVERY_DELAYS_MS.length) return;
    state.recoveryAttempts.set(thread.id, n + 1);
    setTimeout(() => void recoverInterruptedThread(thread.id), RECOVERY_DELAYS_MS[n]);
  }

  /**
   * After a dropped connection, reload the reply from the server: resume a running generation,
   * adopt a finished reply, or re-send the prompt when the server never received it.
   */
  async function recoverInterruptedThread(id) {
    const thread = state.threads.find(t => t.id === id);
    const last = thread?.messages[thread.messages.length - 1];
    if (!thread || last?.role !== 'assistant' || !last.interrupted || state.streams.has(id)) return;
    if (!navigator.onLine) return; // the 'online' handler retries
    try {
      const gensRes = await apiFetch('/api/chat/generations');
      if (!gensRes.ok) throw new Error(String(gensRes.status));
      const gens = (await gensRes.json()).active || [];
      const running = gens.find(g => g.threadId === id && g.status === 'running');
      if (running) {
        await reconnectActiveGenerations([running]);
        return;
      }

      const r = await apiFetch(`/api/chat/threads/${encodeURIComponent(id)}`);
      if (!r.ok) throw new Error(String(r.status));
      const serverMsgs = (await r.json()).session?.messages || [];
      const serverLast = serverMsgs[serverMsgs.length - 1];
      const localLast = thread.messages[thread.messages.length - 1];
      if (localLast !== last || state.streams.has(id)) return; // user acted meanwhile

      const serverLen = serverLast?.content?.length || 0;
      if (serverLast?.role === 'assistant' && !serverLast.streaming && serverLen > (last.content?.length || 0)) {
        if (await fetchAndApplySession(id)) {
          state.recoveryAttempts.delete(id);
          updateSessionSnapshot(id);
          if (id === state.activeId) {
            renderMessages();
            renderToolbar();
          }
          renderThreadList();
        }
        return;
      }

      // Nothing on the server: the request never made it. Re-send once the prompt is known.
      const prev = thread.messages[thread.messages.length - 2];
      if (!last.content?.trim() && (prev?.role === 'user' || (last.candidate && prev?.candidate))) {
        const compare = !!thread.messages.pop()?.candidate;
        toast('Connection restored — retrying…');
        void startAssistant(thread, compare ? { compare: true } : {});
      }
    } catch {
      scheduleInterruptedRecovery(thread);
    }
  }

  function resumeInterruptedThreads() {
    for (const t of state.threads) {
      const last = t.messages?.[t.messages.length - 1];
      if (last?.role === 'assistant' && last.interrupted && !state.streams.has(t.id)) {
        state.recoveryAttempts.delete(t.id);
        void recoverInterruptedThread(t.id);
      }
    }
  }

  /** Streams an assistant reply for `thread` (last message must be the pending assistant). */
  async function runAssistantStream(thread, opts = {}) {
    const msg = thread.messages[thread.messages.length - 1];
    const runInfo = currentRunInfo(thread);
    if (runInfo) msg.runInfo = runInfo;
    const ac = new AbortController();
    state.streams.set(thread.id, ac);
    state.stickToBottom = true;
    renderComposerState();
    patchThreadListBusyState();

    try {
      const res = await apiFetch('/api/agent/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(buildPayload(thread, opts)),
        signal: ac.signal,
      });

      if (!res.ok) {
        let detail = `${res.status} ${res.statusText}`;
        try {
          const errBody = await res.json();
          detail = errBody?.error?.message || detail;
        } catch { /* ignore */ }
        throw new Error(detail);
      }

      const ctype = res.headers.get('content-type') || '';
      if (!res.body || ctype.includes('application/json')) {
        const data = await res.json();
        if (data?.error) throw new Error(data.error.message || 'Request failed');
        msg.content = data?.choices?.[0]?.message?.content ?? '';
        return;
      }

      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      let sawDone = false;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) continue;
          const data = trimmed.slice(5).trim();
          if (data === '[DONE]') sawDone = true;
          if (!data || data === '[DONE]') continue;
          let json;
          try { json = JSON.parse(data); } catch { continue; }
          if (json.error) throw new Error(json.error.message || 'Agent error');
          if (json.object === 'bridge.context_usage' && json.usage) {
            applyContextUsageToThread(thread, json.usage, true);
            if (thread.id === state.activeId) renderContextUsage();
            continue;
          }
          if (json.object === 'bridge.turn_timing') {
            applyServerTurnTiming(msg, json);
            continue;
          }
          if (json.object === 'bridge.queue') {
            setQueuePosition(msg, json.position);
            repaint(thread, false);
            continue;
          }
          const delta = json.choices?.[0]?.delta;
          if (delta?.reasoning_content) {
            msg.reasoning = (msg.reasoning || '') + delta.reasoning_content;
          }
          if (delta?.content) {
            msg.content += delta.content;
          }
          if (delta?.content || delta?.reasoning_content) repaint(thread, true);
        }
      }
      // Stream closed without [DONE]: the connection dropped, not an empty reply.
      if (!sawDone && !ac.signal.aborted) throw new TypeError('Stream ended unexpectedly (connection lost)');
      if (!msg.content && !msg.reasoning) msg.content = '(empty reply)';
    } catch (e) {
      if (e.name === 'AbortError') {
        if (!msg.content && !msg.reasoning) {
          // Nothing produced: drop the placeholder instead of leaving a stub.
          const idx = thread.messages.indexOf(msg);
          if (idx >= 0) thread.messages.splice(idx, 1);
        }
      } else if (isTransientNetworkError(e)) {
        markStreamInterrupted(msg);
        setNetworkBanner(
          true,
          navigator.onLine
            ? 'Connection interrupted. Will resume when the network is back.'
            : 'Connection lost. Your chats will sync again when the network is back.',
        );
      } else {
        msg.error = true;
        msg.errorDetail = String(e.message || e);
        if (!msg.content?.trim()) msg.content = msg.errorDetail;
      }
    } finally {
      msg.streaming = false;
      delete msg.queuePosition;
      sanitizeAssistantMessage(msg);
      state.streams.delete(thread.id);
      commitLiveContextUsage(thread);
      settleCandidates(thread);
      if (!msg.interrupted) touch(thread);
      else applyAutoTitle(thread);
      renderComposerState();
      if (thread.id === state.activeId) {
        renderMessages();
        setChatTitle(threadTitle(thread));
      }
      renderThreadList();
      void refreshSessionCatalog();
      if (thread.id === state.activeId) $('chat-input')?.focus();
      if (msg.interrupted) scheduleInterruptedRecovery(thread);
      else state.recoveryAttempts.delete(thread.id);
    }
  }

  function startAssistant(thread, opts = {}) {
    thread.messages.push({
      role: 'assistant',
      content: '',
      streaming: true,
      ...(opts.compare ? { candidate: true } : {}),
    });
    touch(thread);
    state.stickToBottom = true;
    renderAll();
    return runAssistantStream(thread, opts);
  }

  async function compressImageForUpload(file) {
    if (!file.type?.startsWith('image/')) return file;
    if (file.type === 'image/gif' || file.type === 'image/svg+xml') return file;
    if (file.size < IMAGE_COMPRESS_MIN_BYTES) return file;
    let bitmap;
    try {
      bitmap = await createImageBitmap(file);
    } catch {
      return file;
    }
    const scale = Math.min(1, IMAGE_MAX_EDGE_PX / Math.max(bitmap.width, bitmap.height));
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      bitmap.close?.();
      return file;
    }
    ctx.drawImage(bitmap, 0, 0, w, h);
    bitmap.close?.();
    const preferWebp = file.type === 'image/webp';
    const mime = preferWebp ? 'image/webp' : 'image/jpeg';
    const blob = await new Promise((resolve) => {
      canvas.toBlob((b) => resolve(b || file), mime, IMAGE_JPEG_QUALITY);
    });
    if (!(blob instanceof Blob) || blob.size >= file.size) return file;
    const ext = preferWebp ? '.webp' : '.jpg';
    const base = file.name.replace(/\.[^.]+$/, '') || 'image';
    return new File([blob], `${base}${ext}`, { type: mime, lastModified: file.lastModified });
  }

  function uploadAttachmentMultipart(file, previewUrl, onProgress) {
    return new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      xhr.open(
        'POST',
        typeof bridgePath === "function"
          ? bridgePath(`/api/chat/upload?workspaceId=${encodeURIComponent(state.currentWorkspaceId || 'default')}`)
          : `/api/chat/upload?workspaceId=${encodeURIComponent(state.currentWorkspaceId || 'default')}`,
      );
      xhr.responseType = 'json';
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && typeof onProgress === 'function') {
          onProgress(ev.loaded / ev.total);
        }
      };
      xhr.onload = () => {
        const ok = xhr.status >= 200 && xhr.status < 300;
        const body = xhr.response && typeof xhr.response === 'object'
          ? xhr.response
          : (() => {
            try { return JSON.parse(xhr.responseText || '{}'); } catch { return {}; }
          })();
        if (!ok) {
          const detail = body?.error?.message || `${xhr.status}`;
          toast(`Upload failed: ${detail}`);
          resolve(null);
          return;
        }
        const att = body.attachment;
        if (!att?.path) {
          resolve(null);
          return;
        }
        const mimeType = att.mimeType || file.type || 'application/octet-stream';
        const item = {
          name: att.name || file.name,
          mimeType,
          path: att.path,
          url: att.url,
          size: att.size,
        };
        if (mimeType.startsWith('image/')) {
          item.previewUrl = previewUrl || att.url;
        }
        resolve(item);
      };
      xhr.onerror = () => {
        toast('Upload failed: network error');
        resolve(null);
      };
      const fd = new FormData();
      fd.append('file', file, file.name);
      xhr.send(fd);
    });
  }

  async function uploadAttachment(file, previewUrl, onProgress) {
    if (file.size > MAX_ATTACHMENT_BYTES) {
      toast(`File too large (max ${Math.round(MAX_ATTACHMENT_BYTES / 1024 / 1024)}MB)`);
      return null;
    }
    let payload = file;
    if (file.type?.startsWith('image/')) {
      try {
        payload = await compressImageForUpload(file);
      } catch {
        payload = file;
      }
    }
    return uploadAttachmentMultipart(payload, previewUrl, onProgress);
  }

  async function mapWithConcurrency(items, limit, fn) {
    const out = [];
    let i = 0;
    async function worker() {
      while (i < items.length) {
        const idx = i++;
        out[idx] = await fn(items[idx], idx);
      }
    }
    const workers = Array.from({ length: Math.min(limit, items.length) }, () => worker());
    await Promise.all(workers);
    return out;
  }

  async function addAttachmentFiles(fileList) {
    if (isReadOnlySession()) {
      toast('This session is read-only');
      return;
    }
    const files = Array.from(fileList || []).filter(Boolean);
    if (!files.length) return;
    const placeholders = files.map((file) => {
      const previewUrl =
        file.type?.startsWith('image/') ? URL.createObjectURL(file) : undefined;
      const placeholder = {
        name: file.name,
        mimeType: file.type || 'application/octet-stream',
        path: '',
        url: '',
        previewUrl,
        uploading: true,
        uploadProgress: 0,
      };
      state.pendingAttachments.push(placeholder);
      state.pendingPreviewIndex = state.pendingAttachments.length - 1;
      return { file, placeholder, previewUrl };
    });
    renderPendingAttachments();
    await mapWithConcurrency(placeholders, 3, async ({ file, placeholder, previewUrl }) => {
      try {
        const item = await uploadAttachment(file, previewUrl, (ratio) => {
          placeholder.uploadProgress = ratio;
          renderPendingAttachments();
        });
        const idx = state.pendingAttachments.indexOf(placeholder);
        if (!item) {
          if (idx >= 0) state.pendingAttachments.splice(idx, 1);
          if (previewUrl) URL.revokeObjectURL(previewUrl);
          return;
        }
        if (idx >= 0) {
          state.pendingAttachments[idx] = item;
        } else {
          state.pendingAttachments.push(item);
        }
      } catch (e) {
        const idx = state.pendingAttachments.indexOf(placeholder);
        if (idx >= 0) state.pendingAttachments.splice(idx, 1);
        if (previewUrl) URL.revokeObjectURL(previewUrl);
        toast(`Upload failed: ${e.message || e}`);
      }
    });
    renderPendingAttachments();
  }

  function removePendingAttachment(idx) {
    const item = state.pendingAttachments[idx];
    if (item?.previewUrl?.startsWith('blob:')) {
      try { URL.revokeObjectURL(item.previewUrl); } catch { /* ignore */ }
    }
    state.pendingAttachments.splice(idx, 1);
    if (!state.pendingAttachments.length) {
      state.pendingPreviewIndex = 0;
    } else if (state.pendingPreviewIndex >= state.pendingAttachments.length) {
      state.pendingPreviewIndex = state.pendingAttachments.length - 1;
    } else if (idx < state.pendingPreviewIndex) {
      state.pendingPreviewIndex -= 1;
    }
    renderPendingAttachments();
  }

  function shiftPendingPreview(delta) {
    const n = state.pendingAttachments.length;
    if (n < 2) return;
    state.pendingPreviewIndex = (state.pendingPreviewIndex + delta + n) % n;
    renderPendingAttachments();
  }

  function buildPendingPreviewBody(att) {
    if (att.uploading) {
      return el('div', { class: 'chat-attachments-preview-uploading' },
        el('span', { class: 'chat-attachment-spinner', 'aria-hidden': 'true' }, '…'),
        el('span', {}, 'Uploading…'),
        typeof att.uploadProgress === 'number'
          ? el('div', { class: 'chat-attachment-progress', role: 'progressbar' },
            el('div', {
              class: 'chat-attachment-progress-fill',
              style: { width: `${Math.round(Math.min(1, att.uploadProgress) * 100)}%` },
            }),
          )
          : null,
      );
    }
    const src = attachmentPreviewSrc(att);
    if (isImageAttachment(att) && src) {
      return el('img', {
        class: 'chat-attachments-preview-img',
        src,
        alt: att.name || '',
      });
    }
    return el('div', { class: 'chat-attachments-preview-file' },
      el('span', { class: 'chat-attachments-preview-file-icon' }, isPdfAttachment(att) ? '📄' : '📎'),
      el('span', { class: 'chat-attachments-preview-file-name', title: att.name }, att.name || 'file'),
    );
  }

  function renderPendingAttachments() {
    const wrap = $('chat-attachments');
    if (!wrap) return;
    const items = state.pendingAttachments;
    if (!items.length) {
      wrap.hidden = true;
      wrap.replaceChildren();
      return;
    }
    const multi = items.length > 1;
    if (state.pendingPreviewIndex >= items.length) {
      state.pendingPreviewIndex = items.length - 1;
    }
    if (state.pendingPreviewIndex < 0) state.pendingPreviewIndex = 0;
    const active = items[state.pendingPreviewIndex];
    wrap.hidden = false;

    const previewStage = el('div', { class: 'chat-attachments-preview-stage' },
      buildPendingPreviewBody(active),
    );
    if (!active.uploading && (active.path || resolveAttachmentUrl(active))) {
      previewStage.classList.add('is-clickable');
      previewStage.title = 'Open full preview';
      previewStage.addEventListener('click', () => openAttachmentGallery(items, state.pendingPreviewIndex));
    }

    const carousel = el('div', { class: 'chat-attachments-carousel' },
      el('button', {
        type: 'button',
        class: 'chat-attachments-nav chat-attachments-nav-prev',
        title: 'Previous attachment',
        'aria-label': 'Previous attachment',
        disabled: !multi,
        onclick: () => shiftPendingPreview(-1),
      }, '‹'),
      el('div', { class: 'chat-attachments-preview' },
        previewStage,
        el('div', { class: 'chat-attachments-preview-label', title: active.name },
          el('span', { class: 'chat-attachments-preview-name' }, active.name || 'file'),
          multi
            ? el('span', { class: 'chat-attachments-preview-counter mono' },
              `${state.pendingPreviewIndex + 1} / ${items.length}`,
            )
            : null,
        ),
      ),
      el('button', {
        type: 'button',
        class: 'chat-attachments-nav chat-attachments-nav-next',
        title: 'Next attachment',
        'aria-label': 'Next attachment',
        disabled: !multi,
        onclick: () => shiftPendingPreview(1),
      }, '›'),
    );

    const chips = el('div', { class: 'chat-attachments-chips' }, ...items.map((a, i) => {
      const preview = a.uploading
        ? el('span', { class: 'chat-attachment-icon chat-attachment-spinner', title: 'Uploading' }, '…')
        : a.previewUrl
          ? el('img', { src: a.previewUrl, alt: '' })
          : el('span', { class: 'chat-attachment-icon' }, '📎');
      const progressBar = a.uploading && typeof a.uploadProgress === 'number'
        ? el('div', { class: 'chat-attachment-progress', role: 'progressbar' },
          el('div', {
            class: 'chat-attachment-progress-fill',
            style: { width: `${Math.round(Math.min(1, a.uploadProgress) * 100)}%` },
          }),
        )
        : null;
      const chip = el('div', {
        class: 'chat-attachment-chip'
          + (a.uploading ? ' is-uploading' : '')
          + (i === state.pendingPreviewIndex ? ' is-active' : ''),
      },
        preview,
        el('div', { class: 'chat-attachment-meta' },
          el('span', { class: 'chat-attachment-name', title: a.name }, a.name),
          progressBar,
        ),
        el('button', {
          type: 'button',
          class: 'chat-attachment-remove',
          title: 'Remove',
          onclick: (e) => {
            e.stopPropagation();
            removePendingAttachment(i);
          },
        }, '×'),
      );
      if (!a.uploading && (a.path || resolveAttachmentUrl(a))) {
        chip.classList.add('is-clickable');
      }
      chip.title = a.name || 'attachment';
      chip.addEventListener('click', () => {
        state.pendingPreviewIndex = i;
        renderPendingAttachments();
      });
      return chip;
    }));

    wrap.replaceChildren(carousel, chips);
  }

  async function submitUserMessage(text, attachments) {
    const clean = String(text ?? '').trim();
    const atts = attachments ?? state.pendingAttachments;
    if (!clean && !atts.length) return;
    if (isReadOnlySession()) {
      toast('This session is read-only');
      return;
    }
    if (!activeAccountConfigDir()) {
      toast('No Cursor account — sign in from the dashboard');
      return;
    }
    const thread = ensureActiveThread();
    ensureThreadAccountConfigDir(thread);
    if (isBusy(thread) || warnPendingPick(thread)) return;
    const msg = {
      role: 'user',
      content: clean,
      ts: Date.now(),
    };
    if (atts.length) {
      msg.attachments = atts.map(a => ({
        name: a.name,
        mimeType: a.mimeType,
        path: a.path,
        url: a.url,
        size: a.size,
      }));
    }
    thread.messages.push(msg);
    if (!attachments) {
      state.pendingAttachments = [];
      state.pendingPreviewIndex = 0;
      renderPendingAttachments();
    }
    await startAssistant(thread);
  }

  function submitEdit(idx, text) {
    const thread = activeThread();
    const clean = String(text ?? '').trim();
    const original = thread?.messages[idx];
    const preserved = original?.attachments;
    if (!thread || (!clean && !preserved?.length) || isBusy(thread)) return;
    if (isReadOnlySession(thread.id)) {
      toast('This session is read-only');
      return;
    }
    if (!activeAccountConfigDir()) {
      toast('No Cursor account — sign in from the dashboard');
      return;
    }
    ensureThreadAccountConfigDir(thread);
    thread.messages = thread.messages.slice(0, idx);
    state.editingIdx = null;
    const msg = { role: 'user', content: clean, ts: Date.now() };
    if (preserved?.length) {
      msg.attachments = preserved.map(a => ({
        name: a.name,
        mimeType: a.mimeType,
        path: a.path,
        url: a.path ? toWorkspaceFileUrl(a.path) : a.url,
        size: a.size,
      }));
    }
    thread.messages.push(msg);
    void startAssistant(thread);
  }

  /** Re-ask with the full history minus this prompt's unpicked options; the previous reply stays as an option until one is picked. */
  function regenerateReply() {
    const thread = activeThread();
    if (!thread || isBusy(thread)) return;
    if (isReadOnlySession(thread.id)) {
      toast('This session is read-only');
      return;
    }
    if (!activeAccountConfigDir()) {
      toast('No Cursor account — sign in from the dashboard');
      return;
    }
    ensureThreadAccountConfigDir(thread);
    const last = thread.messages[thread.messages.length - 1];
    if (last?.role !== 'assistant' || last.streaming) return;
    if (last.error && !last.candidate) {
      // A plain failed reply has nothing worth keeping: drop it and retry.
      thread.messages.pop();
      if (thread.messages[thread.messages.length - 1]?.role !== 'user') return;
      void startAssistant(thread);
      return;
    }
    if (last.error) thread.messages.pop(); // retry a failed option
    else last.candidate = true;
    // Another option reopens the choice for this group.
    for (const g of candidateGroups(thread)) {
      if (g.includes(last)) for (const m of g) delete m.picked;
    }
    if (!thread.messages.some(m => m.role === 'user')) return;
    void startAssistant(thread, { compare: true });
  }

  async function stopGenerating() {
    const t = activeThread();
    if (!t) return;
    const msg = t.messages[t.messages.length - 1];
    state.streams.get(t.id)?.abort();
    try {
      const res = await apiFetch(`/api/chat/generations/${encodeURIComponent(t.id)}`, { method: 'DELETE' });
      const data = await res.json();
      if (msg?.role === 'assistant' && data?.timing) applyServerTurnTiming(msg, data.timing);
    } catch {
      /* generation may already have finished */
    }
    if (t.id === state.activeId) renderMessages();
  }

  // ───────────────────────── composer / chrome ─────────────────────────

  function autoResizeInput(input) {
    input.style.height = 'auto';
    input.style.height = `${Math.min(220, Math.max(44, input.scrollHeight))}px`;
  }

  function sendMessage() {
    const input = $('chat-input');
    if (!input || isBusy()) return;
    const text = input.value.trim();
    if (!text && !state.pendingAttachments.length) return;
    if (warnPendingPick(activeThread())) return;
    input.value = '';
    autoResizeInput(input);
    void submitUserMessage(text);
  }

  function editLastUserMessage() {
    const thread = activeThread();
    if (!thread || isBusy(thread) || isReadOnlySession(thread.id)) return;
    for (let i = thread.messages.length - 1; i >= 0; i--) {
      if (thread.messages[i].role === 'user') {
        state.editingIdx = i;
        renderMessages();
        return;
      }
    }
  }

  /** Export dialog: pick a format and optionally include the agent's reasoning trace. Resolves to { format, includeReasoning } or null. */
  function pickExportOptions(hasReasoning) {
    return new Promise(resolve => {
      let format = 'json';
      let includeReasoning = false;
      let backdrop;
      const choiceBtns = [];
      const sync = () => {
        for (const b of choiceBtns) b.classList.toggle('chat-move-choice-default', b.dataset.value === format);
        reasoningCheck.checked = includeReasoning;
      };
      const finish = value => {
        document.removeEventListener('keydown', onKey, true);
        backdrop.remove();
        resolve(value);
      };
      const onKey = e => {
        if (e.key !== 'Escape') return;
        e.stopPropagation();
        finish(null);
      };
      const reasoningCheck = el('input', { type: 'checkbox', class: 'chat-move-reasoning-check' });
      reasoningCheck.checked = false;
      reasoningCheck.disabled = !hasReasoning;
      reasoningCheck.addEventListener('change', () => { includeReasoning = reasoningCheck.checked; });
      backdrop = el('div', {
        class: 'chat-move-backdrop',
        onclick: e => { if (e.target === backdrop) finish(null); },
      },
        el('div', { class: 'chat-move-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Export chat' },
          el('h2', { class: 'chat-move-title' }, 'Export chat'),
          el('p', { class: 'chat-move-note' }, 'JSON keeps the full structure and can be imported again. Attachments and generated files are not included.'),
          el('div', { class: 'chat-move-list' },
            ...[{ label: 'JSON (default)', value: 'json' }, { label: 'Markdown', value: 'md' }].map(o => {
              const b = el('button', {
                type: 'button',
                class: 'chat-move-choice',
                onclick: () => { format = o.value; sync(); },
              }, o.label);
              b.dataset.value = o.value;
              choiceBtns.push(b);
              return b;
            }),
          ),
          el('label', { class: 'chat-move-reasoning' },
            reasoningCheck,
            el('span', { class: 'chat-move-reasoning-text' },
              'Include agent reasoning',
              el('span', { class: 'chat-move-note' }, hasReasoning
                ? 'Export each assistant reply with its "Thought process" trace — the complete record of how the agent arrived at the answer.'
                : 'No agent reasoning in this chat.'),
            ),
          ),
          el('div', { class: 'chat-move-foot' },
            el('button', { type: 'button', class: 'btn small', onclick: () => finish(null) }, 'Cancel'),
            el('button', { type: 'button', class: 'btn small primary', onclick: () => finish({ format, includeReasoning }) }, 'Export'),
          ),
        ),
      );
      sync();
      document.addEventListener('keydown', onKey, true);
      document.body.appendChild(backdrop);
      choiceBtns[0]?.focus();
    });
  }

  async function exportThread() {
    const t = activeThread();
    if (!t?.messages.length) {
      toast('Nothing to export yet');
      return;
    }
    const hasReasoning = t.messages.some(m => m.role === 'assistant' && m.reasoning);
    const opts = await pickExportOptions(hasReasoning);
    if (!opts) return;
    const title = threadTitle(t);
    const transfer = window.ChatTransfer;
    const isJson = opts.format === 'json';
    const blob = new Blob(
      [isJson
        ? transfer.chatToJson(t, title, { includeReasoning: opts.includeReasoning })
        : transfer.chatToMarkdown(t, title, { includeReasoning: opts.includeReasoning })],
      { type: isJson ? 'application/json' : 'text/markdown' },
    );
    const a = el('a', {
      href: URL.createObjectURL(blob),
      download: transfer.exportFileName(title, isJson ? 'json' : 'md'),
    });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  /** Disable the menu entries that do not apply to the open chat. */
  function updateChatMenuState() {
    const menu = $('chat-menu');
    if (!menu) return;
    const t = activeThread();
    const readOnly = !!t && isReadOnlySession(t.id);
    const unavailable = !t || readOnly || state.streams.has(t.id) || !t.messages.length;
    const inArchive = (t?.workspaceId || state.currentWorkspaceId) === ARCHIVE_WORKSPACE_ID;
    const disabled = {
      export: !t?.messages.length,
      copy: !t || state.streams.has(t.id) || !(t.messages.length || (readOnly && catalogEntry(t.id)?.messageCount)),
      move: unavailable,
      archive: unavailable || inArchive,
    };
    for (const item of menu.querySelectorAll('.chat-menu-item')) {
      item.disabled = !!disabled[item.dataset.action];
    }
  }

  function setupChatMenu() {
    const btn = $('chat-more-menu');
    const menu = $('chat-menu');
    const fileInput = $('chat-import-file');
    if (!btn || !menu) return;
    const close = () => {
      menu.hidden = true;
      btn.setAttribute('aria-expanded', 'false');
    };
    const open = () => {
      updateChatMenuState();
      menu.hidden = false;
      btn.setAttribute('aria-expanded', 'true');
      menu.querySelector('.chat-menu-item:not(:disabled)')?.focus();
    };
    btn.addEventListener('click', e => {
      e.stopPropagation();
      if (menu.hidden) open();
      else close();
    });
    document.addEventListener('click', e => {
      if (!menu.hidden && !menu.contains(e.target)) close();
    });
    document.addEventListener('keydown', e => {
      if (menu.hidden) return;
      if (e.key === 'Escape') {
        close();
        btn.focus();
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const items = [...menu.querySelectorAll('.chat-menu-item:not(:disabled)')];
        const at = items.indexOf(document.activeElement);
        const next = e.key === 'ArrowDown' ? at + 1 : at - 1;
        items[(next + items.length) % items.length]?.focus();
      }
    });
    menu.addEventListener('click', e => {
      const item = e.target.closest('.chat-menu-item');
      if (!item || item.disabled) return;
      close();
      const id = state.activeId;
      switch (item.dataset.action) {
        case 'import': fileInput?.click(); break;
        case 'import-clipboard': void importChatClipboard(); break;
        case 'export': void exportThread(); break;
        case 'copy': void copyThread(id); break;
        case 'move': void moveThread(id); break;
        case 'archive': void archiveThread(id); break;
      }
    });
    fileInput?.addEventListener('change', () => {
      const file = fileInput.files?.[0];
      fileInput.value = '';
      if (file) void importChatFile(file);
    });
  }

  const THEME_ORDER = ['dark', 'light', 'cloudera'];
  const THEME_NEXT_UI = {
    dark: { glyph: '☀️', name: 'Light' },
    light: { glyph: 'C', name: 'Cloudera' },
    cloudera: { glyph: '🌙', name: 'Dark' },
  };

  function nextTheme(theme) {
    const i = THEME_ORDER.indexOf(theme);
    return THEME_ORDER[i < 0 ? 0 : (i + 1) % THEME_ORDER.length];
  }

  function applyTheme(theme) {
    const resolved = THEME_ORDER.includes(theme) ? theme : 'dark';
    const prev = document.documentElement.getAttribute('data-theme');
    document.documentElement.dataset.theme = resolved;
    const hl = $('hljs-theme-note');
    if (hl) hl.dataset.theme = resolved;
    const btn = $('chat-theme');
    if (btn) {
      const upcoming = nextTheme(resolved);
      const ui = THEME_NEXT_UI[resolved];
      btn.textContent = ui.glyph;
      btn.dataset.nextTheme = upcoming;
      const currentName = resolved === 'cloudera' ? 'Cloudera' : resolved[0].toUpperCase() + resolved.slice(1);
      const label = `${currentName} theme — click for ${ui.name}`;
      btn.title = label;
      btn.setAttribute('aria-label', `Switch to ${ui.name} theme`);
    }
    if (prev && prev !== resolved) {
      void refreshMermaidDiagramsForTheme();
    }
  }

  function initTheme() {
    let theme = 'dark';
    try {
      const saved = localStorage.getItem(THEME_KEY);
      if (THEME_ORDER.includes(saved)) theme = saved;
      else theme = window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
    } catch { /* ignore */ }
    applyTheme(theme);
  }

  function toggleTheme() {
    const current = document.documentElement.dataset.theme;
    const next = nextTheme(THEME_ORDER.includes(current) ? current : 'dark');
    applyTheme(next);
    try { localStorage.setItem(THEME_KEY, next); } catch { /* ignore */ }
  }

  function resolveSidebarOpen() {
    let open = true;
    try {
      const saved = localStorage.getItem(SIDEBAR_KEY);
      if (saved != null) open = saved === '1';
    } catch { /* ignore */ }
    if (isMobileChatLayout()) open = false;
    return open;
  }

  function setSidebar(open) {
    $('chat-shell')?.classList.toggle('sidebar-collapsed', !open);
    try { localStorage.setItem(SIDEBAR_KEY, open ? '1' : '0'); } catch { /* ignore */ }
  }

  function readSidebarWidth() {
    try {
      const raw = localStorage.getItem(SIDEBAR_WIDTH_KEY);
      const n = raw != null ? Number.parseInt(raw, 10) : SIDEBAR_WIDTH_DEFAULT;
      if (!Number.isFinite(n)) return SIDEBAR_WIDTH_DEFAULT;
      return Math.min(SIDEBAR_WIDTH_MAX, Math.max(SIDEBAR_WIDTH_MIN, n));
    } catch {
      return SIDEBAR_WIDTH_DEFAULT;
    }
  }

  function applySidebarWidth(px) {
    const w = Math.min(SIDEBAR_WIDTH_MAX, Math.max(SIDEBAR_WIDTH_MIN, Math.round(px)));
    document.documentElement.style.setProperty('--chat-sidebar-width', `${w}px`);
    try { localStorage.setItem(SIDEBAR_WIDTH_KEY, String(w)); } catch { /* ignore */ }
    return w;
  }

  function initSidebarWidth() {
    applySidebarWidth(readSidebarWidth());
  }

  function bindSidebarResize() {
    const handle = $('chat-sidebar-resize');
    const shell = $('chat-shell');
    if (!handle || !shell) return;

    const onPointerMove = e => {
      if (!shell.classList.contains('sidebar-resizing')) return;
      const sidebar = $('chat-sidebar');
      const left = sidebar?.getBoundingClientRect().left ?? 0;
      applySidebarWidth(e.clientX - left);
    };

    const endResize = () => {
      shell.classList.remove('sidebar-resizing');
      document.body.classList.remove('chat-sidebar-dragging');
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', endResize);
      window.removeEventListener('pointercancel', endResize);
    };

    const startResize = e => {
      if (isMobileChatLayout() || !sidebarOpen()) return;
      e.preventDefault();
      shell.classList.add('sidebar-resizing');
      document.body.classList.add('chat-sidebar-dragging');
      window.addEventListener('pointermove', onPointerMove);
      window.addEventListener('pointerup', endResize);
      window.addEventListener('pointercancel', endResize);
    };

    handle.addEventListener('pointerdown', startResize);

    handle.addEventListener('keydown', e => {
      if (isMobileChatLayout()) return;
      let delta = 0;
      if (e.key === 'ArrowLeft') delta = -16;
      else if (e.key === 'ArrowRight') delta = 16;
      else if (e.key === 'Home') applySidebarWidth(SIDEBAR_WIDTH_MIN);
      else if (e.key === 'End') applySidebarWidth(SIDEBAR_WIDTH_MAX);
      else return;
      e.preventDefault();
      applySidebarWidth(readSidebarWidth() + delta);
    });

    handle.addEventListener('dblclick', () => {
      if (isMobileChatLayout()) return;
      applySidebarWidth(SIDEBAR_WIDTH_DEFAULT);
    });
  }

  /** Mobile browsers: sync --chat-vh when URL bar / keyboard changes visible viewport. */
  function bindChatViewportHeight() {
    const root = document.documentElement;
    const apply = () => {
      const h = window.visualViewport?.height ?? window.innerHeight;
      if (h > 0) root.style.setProperty('--chat-vh', `${Math.round(h)}px`);
      window.ChatTerminal?.fit?.();
    };
    apply();
    window.visualViewport?.addEventListener('resize', apply);
    window.visualViewport?.addEventListener('scroll', apply);
    window.addEventListener('resize', apply);
    window.addEventListener('orientationchange', () => {
      setTimeout(apply, 100);
    });
  }

  function sidebarOpen() {
    return !$('chat-shell')?.classList.contains('sidebar-collapsed');
  }

  function bind() {
    $('chat-new')?.addEventListener('click', newChat);
    $('chat-attach')?.addEventListener('click', () => $('chat-file-input')?.click());
    $('chat-file-input')?.addEventListener('change', e => {
      void addAttachmentFiles(e.target.files);
      e.target.value = '';
    });
    const composer = $('chat-composer');
    composer?.addEventListener('dragover', e => {
      e.preventDefault();
      composer.classList.add('drag-over');
    });
    composer?.addEventListener('dragleave', () => composer.classList.remove('drag-over'));
    composer?.addEventListener('drop', e => {
      e.preventDefault();
      composer.classList.remove('drag-over');
      void addAttachmentFiles(e.dataTransfer?.files);
    });
    $('chat-send')?.addEventListener('click', sendMessage);
    $('chat-stop')?.addEventListener('click', stopGenerating);
    setupChatMenu();
    $('chat-theme')?.addEventListener('click', toggleTheme);
    $('chat-active-filter')?.addEventListener('click', toggleActiveFilter);
    $('chat-show-archived')?.addEventListener('click', toggleShowArchived);
    syncShowArchivedButton();
    $('chat-source-filter')?.addEventListener('click', toggleSourceFilter);
    $('chat-backdrop')?.addEventListener('click', () => setSidebar(false));
    $('chat-sidebar-toggle')?.addEventListener('click', () => setSidebar(!sidebarOpen()));
    $('chat-sidebar-collapse')?.addEventListener('click', () => setSidebar(false));
    $('chat-scroll-bottom')?.addEventListener('click', () => {
      state.stickToBottom = true;
      scrollToBottom(true);
    });

    const search = $('chat-search');
    search?.addEventListener('input', () => {
      state.searchQuery = search.value;
      if (state.searchDebounce) clearTimeout(state.searchDebounce);
      state.searchDebounce = setTimeout(() => {
        state.searchDebounce = null;
        const run = async () => {
          if (state.searchQuery.trim()) {
            renderThreadList();
            await loadUnloadedWorkspaces();
          }
          renderThreadList();
        };
        void run();
      }, 120);
    });
    $('chat-new-workspace')?.addEventListener('click', () => void createWorkspace());
    $('chat-workspace-templates')?.addEventListener('click', () => void openWorkspaceTemplates());

    const wrap = messagesWrap();
    wrap?.addEventListener('scroll', () => {
      state.stickToBottom = isNearBottom(wrap, 120);
      updateScrollButton();
    }, { passive: true });

    wrap?.addEventListener('click', e => {
      const a = e.target.closest?.('a[href^="#"]');
      if (a) e.preventDefault();
    });

    const input = $('chat-input');
    input?.addEventListener('input', () => autoResizeInput(input));
    input?.addEventListener('keydown', e => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        sendMessage();
      } else if (e.key === 'Escape') {
        if (isBusy()) stopGenerating();
        else input.blur();
      } else if (e.key === 'ArrowUp' && !input.value) {
        e.preventDefault();
        editLastUserMessage();
      }
    });

    $('chat-account')?.addEventListener('change', e => {
      if (isReadOnlySession() || e.target.disabled) return;
      const t = ensureActiveThread();
      const before = accountRows().find(a => a.configDir === t.accountConfigDir);
      const after = accountRows().find(a => a.configDir === e.target.value);
      t.accountConfigDir = e.target.value;
      // Model ids differ per provider; fall back to the new account's default.
      // The history is resent on the next turn, so the context carries over.
      if (before && after && (before.provider || 'cursor') !== (after.provider || 'cursor')) {
        t.model = '';
      }
      markThreadDirty(t.id);
      updateAccountVisible();
      void loadModels(t.accountConfigDir, { showProgress: true });
    });
    $('chat-mode')?.addEventListener('change', e => {
      if (isReadOnlySession()) return;
      const t = ensureActiveThread();
      t.mode = e.target.value;
      markThreadDirty(t.id);
    });
    $('chat-model')?.addEventListener('change', e => {
      if (isReadOnlySession()) return;
      const t = ensureActiveThread();
      const cur = splitModelChoices(t.model || '');
      t.model = composeModelId(e.target.value, cur.effort, cur.fast);
      renderModelChoices(splitModelChoices(t.model));
      markThreadDirty(t.id);
    });

    document.addEventListener('keydown', e => {
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.shiftKey && e.key.toLowerCase() === 'o') {
        e.preventDefault();
        newChat();
      } else if (mod && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (!sidebarOpen()) setSidebar(true);
        search?.focus();
        search?.select();
      } else if (mod && e.key === '\\') {
        e.preventDefault();
        setSidebar(!sidebarOpen());
      } else if (
        e.key === '/' &&
        !mod &&
        !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '')
      ) {
        e.preventDefault();
        input?.focus();
      }
    });

    window.addEventListener('beforeunload', () => {
      stopSessionSync();
      if (state.persistTimer) {
        clearTimeout(state.persistTimer);
        state.persistTimer = null;
      }
      try {
        const groups = dirtyThreadsByWorkspace();
        for (const [workspaceId, threads] of groups) {
          const payload = { workspaceId, threads };
          if (state.dirtyActiveId && workspaceId === (state.dirtyActiveWorkspaceId || state.currentWorkspaceId)) {
            payload.activeId = state.activeByWorkspace[workspaceId] ?? state.activeId;
          }
          apiFetch('/api/chat/threads', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
            keepalive: true,
          }).catch(() => undefined);
        }
      } catch {
        /* ignore */
      }
    });
  }

  async function start() {
    setChatPageLoading(true);
    initTheme();
    initMarked();
    bindChatViewportHeight();
    initSidebarWidth();
    setSidebar(resolveSidebarOpen());
    bind();
    bindSidebarResize();
    try {
      MOBILE_LAYOUT_MQ.addEventListener('change', e => {
        if (e.matches) setSidebar(false);
      });
    } catch { /* ignore */ }
    let activeGens = [];
    try {
      activeGens = await loadThreads();
      ensureActiveThread();
      if (state.activeId) await ensureExternalSessionLoaded(state.activeId);
      await reconnectActiveGenerations(activeGens);

      setSidebar(resolveSidebarOpen());

      await refreshAccounts();
      renderAll();
      void loadConfig();
      startAccountUsagePolling();
      startSessionSync();
      startAgentStatusPolling();
      void pollSessionUpdates();
    } finally {
      setChatPageLoading(false);
    }
    const input = $('chat-input');
    if (input) {
      autoResizeInput(input);
      if (!isReadOnlySession()) input.focus();
    }
    updateScrollButton();
  }

  const MOBILE_LAYOUT_MQ = window.matchMedia('(max-width: 768px)');

  function isMobileChatLayout() {
    return MOBILE_LAYOUT_MQ.matches;
  }

  /** Collapse sidebar on mobile before paint/async work (avoids full-screen backdrop). */
  (function initMobileSidebarCollapsed() {
    try {
      if (!isMobileChatLayout()) return;
      document.getElementById('chat-shell')?.classList.add('sidebar-collapsed');
    } catch { /* ignore */ }
  })();

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();
