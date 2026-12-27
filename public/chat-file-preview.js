(() => {
  'use strict';

  const B64_RE = /\/api\/workspace-file\/b64\/([A-Za-z0-9_-]+)/;

  const IMAGE = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg']);
  const VIDEO = new Set(['mp4', 'webm', 'mov', 'ogv']);
  const AUDIO = new Set(['mp3', 'wav', 'ogg', 'm4a']);
  const MARKDOWN = new Set(['md', 'markdown']);
  const MERMAID = new Set(['mmd', 'mermaid']);
  /** Extension -> highlight.js language ('' = plain text). */
  const TEXT = {
    txt: '', log: '', out: '', csv: '', tsv: '', conf: '', cfg: '', ini: '', properties: '', env: '',
    json: 'json', jsonl: 'json', yaml: 'yaml', yml: 'yaml', toml: 'ini', xml: 'xml', html: 'xml', htm: 'xml',
    py: 'python', js: 'javascript', mjs: 'javascript', ts: 'typescript', sh: 'bash', bash: 'bash',
    sql: 'sql', java: 'java', go: 'go', rs: 'rust', c: 'c', h: 'c', cpp: 'cpp', cs: 'csharp',
    css: 'css', diff: 'diff', patch: 'diff', scala: 'scala', rb: 'ruby', php: 'php', r: 'r',
  };

  function decodeB64Path(token) {
    try {
      const b64 = token.replace(/-/g, '+').replace(/_/g, '/');
      const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
      return new TextDecoder().decode(Uint8Array.from(bin, c => c.charCodeAt(0)));
    } catch {
      return '';
    }
  }

  /** Local file path behind a `/api/workspace-file` URL, or ''. */
  function workspaceFilePath(href) {
    const s = String(href || '');
    const b64 = B64_RE.exec(s);
    if (b64) return decodeB64Path(b64[1]);
    if (!s.includes('/api/workspace-file')) return '';
    const q = /[?&]path=([^&#]+)/.exec(s);
    if (!q) return '';
    try {
      return decodeURIComponent(q[1]);
    } catch {
      return '';
    }
  }

  function withParams(href, drop, add) {
    const u = new URL(href, 'http://bridge.invalid');
    for (const k of drop) u.searchParams.delete(k);
    for (const [k, v] of Object.entries(add || {})) u.searchParams.set(k, v);
    const qs = u.searchParams.toString();
    const base = /^https?:\/\//i.test(href) ? `${u.origin}${u.pathname}` : u.pathname;
    return qs ? `${base}?${qs}` : base;
  }

  /**
   * Whether a workspace-file link can be shown in the Chat preview window, guessed from the file
   * extension. Returns { kind, name, lang, previewUrl, downloadUrl } or null.
   * kind: image | video | audio | pdf | markdown | mermaid | text.
   */
  function previewInfo(href) {
    const filePath = workspaceFilePath(href);
    if (!filePath) return null;
    const name = filePath.replace(/\\/g, '/').split('/').pop() || '';
    const m = /\.([A-Za-z0-9]+)$/.exec(name);
    if (!m) return null;
    const ext = m[1].toLowerCase();
    const strip = ['download', 'inline', 'kind'];
    const plain = withParams(href, strip);
    const downloadUrl = withParams(href, strip, { download: '1' });
    const inline = withParams(href, strip, { inline: '1' });
    let kind = '';
    let lang = '';
    let previewUrl = plain;
    if (IMAGE.has(ext)) kind = 'image';
    else if (VIDEO.has(ext)) { kind = 'video'; previewUrl = inline; }
    else if (AUDIO.has(ext)) { kind = 'audio'; previewUrl = inline; }
    else if (ext === 'pdf') { kind = 'pdf'; previewUrl = inline; }
    else if (MARKDOWN.has(ext)) kind = 'markdown';
    else if (MERMAID.has(ext)) kind = 'mermaid';
    else if (Object.prototype.hasOwnProperty.call(TEXT, ext)) { kind = 'text'; lang = TEXT[ext]; }
    if (!kind) return null;
    return { kind, name, lang, previewUrl, downloadUrl };
  }

  window.ChatFilePreview = { previewInfo, workspaceFilePath };
})();
