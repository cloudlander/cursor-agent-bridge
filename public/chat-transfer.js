(() => {
  'use strict';

  const FORMAT = 'cursor-bridge-chat';
  const VERSION = 1;
  const KEPT_FIELDS = [
    'reasoning', 'ts', 'durationMs', 'thinkMs', 'runInfo',
    'candidate', 'picked', 'reviews', 'error', 'errorDetail',
  ];

  /** Attachments and generated files are not exported; their names stay in the text. */
  function exportMessageContent(m) {
    const names = (m.attachments || []).map(a => a?.name).filter(Boolean);
    const note = names.length ? `[Attached: ${names.join(', ')}]` : '';
    return [m.content || '', note].filter(Boolean).join('\n\n');
  }

  function exportableMessages(messages) {
    return (messages || []).filter(m => !m.streaming && (m.content || m.attachments?.length));
  }

  function chatToJson(thread, title, opts = {}) {
    const includeReasoning = !!opts.includeReasoning;
    const messages = exportableMessages(thread.messages).map(m => {
      const out = { role: m.role, content: exportMessageContent(m) };
      for (const key of KEPT_FIELDS) {
        if (key === 'reasoning' && !includeReasoning) continue;
        if (m[key] !== undefined && m[key] !== null && m[key] !== false) out[key] = m[key];
      }
      return out;
    });
    return JSON.stringify({
      format: FORMAT,
      version: VERSION,
      title,
      exportedAt: new Date().toISOString(),
      model: thread.model || '',
      mode: thread.mode || '',
      messages,
    }, null, 2);
  }

  function chatToMarkdown(thread, title, opts = {}) {
    const includeReasoning = !!opts.includeReasoning;
    const parts = [`# ${title}`, ''];
    for (const m of exportableMessages(thread.messages)) {
      const role = m.role === 'user' ? 'You' : 'Agent';
      const sections = [];
      if (includeReasoning && m.role === 'assistant' && m.reasoning) {
        sections.push(`> **Thought process**\n> ${String(m.reasoning).trim().replace(/\n/g, '\n> ')}`);
      }
      if (m.content) sections.push(m.content);
      if (!sections.length) continue;
      parts.push(`## ${role}\n\n${sections.join('\n\n')}\n`);
    }
    return parts.join('\n');
  }

  /** Returns `{ title, model, mode, messages }` or throws an Error with a readable message. */
  function parseChatJson(text) {
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error('Not a valid JSON file');
    }
    if (!data || data.format !== FORMAT) throw new Error('Not a Cursor Bridge chat export');
    if (data.version !== VERSION) throw new Error(`Unsupported export version: ${data.version}`);
    if (!Array.isArray(data.messages)) throw new Error('The export has no messages');
    const messages = data.messages.map((m, i) => {
      if (!m || (m.role !== 'user' && m.role !== 'assistant') || typeof m.content !== 'string') {
        throw new Error(`Invalid message #${i + 1}`);
      }
      const out = { role: m.role, content: m.content };
      for (const key of KEPT_FIELDS) if (m[key] !== undefined) out[key] = m[key];
      return out;
    });
    if (!messages.length) throw new Error('The export has no messages');
    return {
      title: typeof data.title === 'string' ? data.title.trim() : '',
      model: typeof data.model === 'string' ? data.model : '',
      mode: typeof data.mode === 'string' ? data.mode : '',
      messages,
    };
  }

  /** Reads the format `chatToMarkdown` writes: `# Title`, then `## You` / `## Agent` sections; `## User` / `## Assistant` (any case, optional trailing colon) are accepted too. */
  function parseChatMarkdown(text) {
    const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
    let title = '';
    const messages = [];
    let current = null;
    let fence = null;
    const flush = () => {
      if (current) {
        const content = current.lines.join('\n').trim();
        if (content) messages.push({ role: current.role, content });
      }
      current = null;
    };
    for (const line of lines) {
      const fenceMatch = /^\s*(```+|~~~+)/.exec(line);
      if (fenceMatch) {
        if (!fence) fence = fenceMatch[1][0];
        else if (fenceMatch[1][0] === fence) fence = null;
      }
      if (!fence) {
        const section = /^##\s+(You|User|Agent|Assistant)\s*:?\s*$/i.exec(line);
        if (section) {
          flush();
          current = { role: /^(you|user)$/i.test(section[1]) ? 'user' : 'assistant', lines: [] };
          continue;
        }
        const heading = /^#\s+(.+?)\s*$/.exec(line);
        if (heading && !current && !title) {
          title = heading[1];
          continue;
        }
      }
      if (current) current.lines.push(line);
    }
    flush();
    if (!messages.length) throw new Error('No "## User" / "## Assistant" (or "## You" / "## Agent") sections found in this file');
    return { title, model: '', mode: '', messages };
  }

  /** JSON files (by extension or leading `{`) use the JSON reader, anything else is read as Markdown. */
  function parseChatFile(filename, text) {
    const isJson = /\.json$/i.test(filename || '') || /^\s*\{/.test(text);
    return isJson ? parseChatJson(text) : parseChatMarkdown(text);
  }

  function exportFileName(title, ext) {
    return `${String(title || '').replace(/[^\w\-]+/g, '_').slice(0, 40) || 'chat'}.${ext}`;
  }

  window.ChatTransfer = {
    chatToJson,
    chatToMarkdown,
    parseChatJson,
    parseChatMarkdown,
    parseChatFile,
    exportFileName,
  };
})();
