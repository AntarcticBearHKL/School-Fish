'use strict';

(function () {
  const YAH = (window.YAH = window.YAH || {});

  const ICONS = {
    plus: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
    memory: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 5.5A2.5 2.5 0 0 1 7.5 3H19v15H7.5A2.5 2.5 0 0 0 5 20.5Z"/><path d="M5 20.5A2.5 2.5 0 0 1 7.5 18H19v3H7.5A2.5 2.5 0 0 1 5 20.5Z"/></svg>',
    goal: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="4"/><path d="M12 12l6-6"/></svg>',
    env: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4c-2 0-3 1-3 3v2c0 1.5-1 2.5-2 3 1 .5 2 1.5 2 3v2c0 2 1 3 3 3"/><path d="M15 4c2 0 3 1 3 3v2c0 1.5 1 2.5 2 3-1 .5-2 1.5-2 3v2c0 2-1 3-3 3"/></svg>',
    publish: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 16V4"/><path d="M7.5 8.5 12 4l4.5 4.5"/><path d="M4.5 15.5v3a1.5 1.5 0 0 0 1.5 1.5h12a1.5 1.5 0 0 0 1.5-1.5v-3"/></svg>',
    edit: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>',
    trash: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6M14 11v6"/></svg>',
    agent: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4.5" y="7.5" width="15" height="11" rx="3"/><path d="M12 7.5V4.6"/><circle cx="12" cy="3.7" r="0.9"/><path d="M9 12.5v1.5M15 12.5v1.5"/></svg>',
    folder: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 7.5A2.5 2.5 0 0 1 6 5h4l2 2h6A2.5 2.5 0 0 1 20.5 9.5v7A2.5 2.5 0 0 1 18 19H6a2.5 2.5 0 0 1-2.5-2.5Z"/></svg>',
  };

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function inlineMarkdown(escaped) {
    return escaped
      .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
      .replace(/`([^`\n]+)`/g, '<code>$1</code>');
  }
  function rich(text) {
    const source = String(text == null ? '' : text).replace(/\r\n/g, '\n');
    const codeBlocks = [];
    const tokenized = source.replace(/```([\w-]*)\n([\s\S]*?)```/g, (_, lang, code) => {
      const idx = codeBlocks.push(`<pre class="plain-pre">${esc(code.replace(/\n$/, ''))}</pre>`) - 1;
      return `\u0000CODE${idx}\u0000`;
    });
    const restore = html => html.replace(/\u0000CODE(\d+)\u0000/g, (_, n) => codeBlocks[Number(n)] || '');
    const codeLine = /^\u0000CODE\d+\u0000$/;
    const tableSep = line => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line);
    const tableRow = line => {
      let value = line.trim();
      if (value.startsWith('|')) value = value.slice(1);
      if (value.endsWith('|')) value = value.slice(0, -1);
      return value.split('|').map(cell => cell.trim());
    };
    const lines = tokenized.split('\n');
    const out = [];
    let i = 0;
    while (i < lines.length) {
      const trimmed = lines[i].trim();
      if (!trimmed) { i += 1; continue; }
      if (codeLine.test(trimmed)) { out.push(trimmed); i += 1; continue; }
      const heading = trimmed.match(/^(#{1,6})\s+(.+)$/);
      if (heading) {
        const level = Math.min(4, heading[1].length);
        out.push(`<h${level}>${inlineMarkdown(esc(heading[2]))}</h${level}>`);
        i += 1;
        continue;
      }
      if (/^([-*_])(\s*\1){2,}$/.test(trimmed)) { out.push('<hr>'); i += 1; continue; }
      if (trimmed.startsWith('>')) {
        const parts = [];
        while (i < lines.length && lines[i].trim().startsWith('>')) {
          parts.push(inlineMarkdown(esc(lines[i].trim().replace(/^>\s?/, ''))));
          i += 1;
        }
        out.push(`<blockquote>${parts.join('<br>')}</blockquote>`);
        continue;
      }
      if (trimmed.includes('|') && i + 1 < lines.length && tableSep(lines[i + 1])) {
        const head = tableRow(trimmed).map(cell => `<th>${inlineMarkdown(esc(cell))}</th>`).join('');
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
          rows.push(`<tr>${tableRow(lines[i]).map(cell => `<td>${inlineMarkdown(esc(cell))}</td>`).join('')}</tr>`);
          i += 1;
        }
        out.push(`<table><thead><tr>${head}</tr></thead><tbody>${rows.join('')}</tbody></table>`);
        continue;
      }
      const bullet = trimmed.match(/^[-*+]\s+(.+)$/);
      const numbered = trimmed.match(/^\d+[.)]\s+(.+)$/);
      if (bullet || numbered) {
        const ordered = !!numbered;
        const items = [];
        while (i < lines.length) {
          const current = lines[i].trim();
          const match = ordered ? current.match(/^\d+[.)]\s+(.+)$/) : current.match(/^[-*+]\s+(.+)$/);
          if (!match) break;
          items.push(`<li>${inlineMarkdown(esc(match[1]))}</li>`);
          i += 1;
        }
        out.push(`<${ordered ? 'ol' : 'ul'}>${items.join('')}</${ordered ? 'ol' : 'ul'}>`);
        continue;
      }
      const para = [];
      while (i < lines.length) {
        const line = lines[i];
        const current = line.trim();
        if (!current) break;
        if (codeLine.test(current)) break;
        if (/^#{1,6}\s+/.test(current)) break;
        if (/^([-*_])(\s*\1){2,}$/.test(current)) break;
        if (current.startsWith('>')) break;
        if (/^[-*+]\s+/.test(current) || /^\d+[.)]\s+/.test(current)) break;
        if (current.includes('|') && i + 1 < lines.length && tableSep(lines[i + 1])) break;
        para.push(inlineMarkdown(esc(current)));
        i += 1;
      }
      if (para.length) out.push(`<p>${para.join('<br>')}</p>`);
      else { out.push(inlineMarkdown(esc(trimmed))); i += 1; }
    }
    return restore(out.join(''));
  }

  function formatTime(ts) {
    if (!ts) return '';
    try {
      const d = new Date(ts);
      return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    } catch (_) { return ''; }
  }
  function formatDuration(ms) {
    const n = Number(ms) || 0;
    if (n < 1000) return `${Math.round(n)}ms`;
    if (n < 60000) return `${(n / 1000).toFixed(n < 10000 ? 1 : 0)}s`;
    let m = Math.floor(n / 60000);
    let s = Math.round((n % 60000) / 1000);
    if (s >= 60) { m += 1; s = 0; }
    return `${m}m${s ? `${s}s` : ''}`;
  }
  function senderName(sender) {
    if (!sender) return '输入';
    const name = String(sender.name || '').trim();
    if (name) return name;
    const kind = String(sender.kind || 'user');
    return ({ user: '用户', agent: 'Agent', system: '系统', api: 'API' })[kind] || kind;
  }
  function blockTitle(block) {
    if (!block) return '未命名 Block';
    if (!block.parentBlockId) {
      const first = String(block.input || '').trim().split(/\r?\n/)[0] || '';
      return first.slice(0, 80) || '新对话';
    }
    const lines = String(block.input || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (!lines.length) return '未命名 Block';
    const first = lines[0];
    if (first.startsWith('## 分支')) {
      const next = lines.find(l => !l.startsWith('## 分支'));
      if (next) return next.slice(0, 60);
    }
    return first.slice(0, 60);
  }
  // Turn technical failure strings persisted by the engine into readable causes.
  function errorText(error) {
    const raw = String(error == null ? '' : error).trim();
    if (!raw) return '执行失败';
    if (raw === 'interrupted by restart') return '应用重启导致任务中断';
    if (raw === 'parent block did not complete') return '上游节点未完成，下游已取消';
    if (raw === 'parent block was cancelled') return '上游节点已取消，下游已取消';
    if (raw === 'model returned an empty reply' || raw === 'model returned an empty final reply') return '模型返回了空回复';
    if (raw === 'no active provider/model configured') return '尚未配置可用的 Provider 或模型';
    if (raw === 'provider runtime unavailable') return 'Provider 运行服务不可用';
    return raw;
  }
  function blockSubtitle(block) {
    if (!block) return '';
    const lines = String(block.input || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    let rest = '';
    if (!block.parentBlockId) rest = lines.slice(1).join(' ');
    else rest = lines.slice(1).filter(l => !l.startsWith('## 分支')).join(' ');
    if (!rest) rest = String(block.result || '').trim().split(/\r?\n/)[0] || '';
    if (!rest) {
      if (block.status !== 'done' && block.inputMeta?.pausedAt) rest = '已暂停';
      else if (block.pending?.type === 'approval') rest = `等待审批 · ${block.pending.payload?.tool || ''}`;
      else if (block.pending?.type === 'question') rest = '等待用户回答';
      else if (block.status === 'queued') rest = block.parentBlockId ? '等待父 Block 完成' : '排队中';
      else if (block.status === 'running') rest = '正在执行…';
      else if (block.status === 'error') rest = errorText(block.error);
      else if (block.status === 'cancelled') rest = '已取消';
      else if (block.status === 'done' && block.inputMeta?.terminated) rest = '终止完成';
      else if (block.status === 'done') rest = String(block.result || '').trim().slice(0, 120) || '已完成';
    }
    return rest.slice(0, 140);
  }
  function shellCommandList(item) {
    if (!item || item.kind !== 'tool_call' || String(item.name || '') !== 'shell') return [];
    const args = item.arguments;
    if (!args || typeof args !== 'object') return [];
    if (Array.isArray(args.commands)) return args.commands.map(value => String(value ?? ''));
    if (typeof args.commands === 'string') return [args.commands];
    if (typeof args.command === 'string') return [args.command];
    return [];
  }
  function shellDisplayArgs(args, command) {
    const next = args && typeof args === 'object' ? { ...args } : {};
    delete next.commands;
    next.command = command;
    return next;
  }
  // The model-facing shell tool accepts a commands array in one call, but the
  // UI presents each command as its own ordinary shell tool call/result.
  function processItemsForDisplay(items) {
    const list = Array.isArray(items) ? items : [];
    const results = new Map();
    for (const item of list) {
      if (item && item.kind === 'tool_result' && item.callId) results.set(item.callId, item);
    }
    const expandedCallIds = new Set();
    for (const item of list) {
      if (!item || item.kind !== 'tool_call' || !item.callId) continue;
      if (shellCommandList(item).length > 1) expandedCallIds.add(item.callId);
    }
    const out = [];
    for (const item of list) {
      if (!item) continue;
      if (item.kind === 'tool_call' && String(item.name || '') === 'shell') {
        const commands = shellCommandList(item);
        if (commands.length === 1) {
          out.push({ ...item, arguments: shellDisplayArgs(item.arguments, commands[0]) });
          continue;
        }
        if (commands.length > 1 && item.callId) {
          const paired = results.get(item.callId) || null;
          const subResults = Array.isArray(paired?.subResults) ? paired.subResults : [];
          for (let i = 0; i < commands.length; i += 1) {
            const virtualId = `${item.callId}#${i + 1}`;
            out.push({
              ...item,
              callId: virtualId,
              originalCallId: item.callId,
              pendingCallId: item.callId,
              virtualShellIndex: i,
              arguments: shellDisplayArgs(item.arguments, commands[i]),
            });
            if (!paired) continue;
            const sub = subResults[i] || null;
            const ok = sub ? sub.ok !== false : paired.ok !== false;
            const result = {
              kind: 'tool_result',
              callId: virtualId,
              originalCallId: item.callId,
              name: 'shell',
              ok,
              output: sub ? String(sub.output || '') : String(paired.output || ''),
              durationMs: sub && sub.durationMs != null ? Math.max(0, Number(sub.durationMs) || 0) : Math.max(0, Number(paired.durationMs) || 0),
              at: sub?.at || paired.at || Date.now(),
            };
            if (!ok) {
              result.errorKind = sub?.errorKind || paired.errorKind || 'tool_error';
              result.error = sub?.error || paired.error || 'tool failed';
            }
            out.push(result);
          }
          continue;
        }
      }
      if (item.kind === 'tool_result' && item.callId && expandedCallIds.has(item.callId)) continue;
      out.push(item);
    }
    return out;
  }

  function liveText(block) {
    if (!block) return '';
    if (block.status !== 'done' && block.inputMeta?.pausedAt) return '已暂停';
    if (block.status === 'done' && block.inputMeta?.terminated) return '终止完成';
    if (block.status === 'waiting') {
      if (block.pending?.type === 'approval') return `等待审批 · ${block.pending.payload?.tool || '工具'}`;
      return '等待用户回答';
    }
    const process = processItemsForDisplay(block.process);
    for (let i = process.length - 1; i >= 0; i -= 1) {
      const item = process[i];
      if (item.kind === 'thinking' && item.streaming) return '思考中…';
      if (item.kind === 'tool_call') {
        const hasResult = process.some(p => p.kind === 'tool_result' && p.callId === item.callId);
        if (!hasResult) return `工具调用 · ${item.name}`;
      }
      if (item.kind === 'tool_result') return `工具返回 · ${item.name}`;
    }
    if (block.status === 'running') return Array.isArray(block.process) && block.process.length ? '继续生成中…' : '开始请求模型…';
    return '';
  }
  function statusLabel(status, block = null) {
    if (status !== 'done' && block?.inputMeta?.pausedAt) return '已暂停';
    if (status === 'done' && block?.inputMeta?.terminated) return '终止完成';
    if (status === 'waiting') {
      if (block?.pending?.type === 'question') return '等待回答';
      if (block?.pending?.type === 'approval') return '等待审批';
      return '等待中';
    }
    return ({ queued: '排队中', running: '运行中', done: '完成', error: '失败', cancelled: '已取消', paused: '已暂停' })[status] || status;
  }
  YAH.dom = { ICONS, esc, rich, formatTime, formatDuration, senderName, blockTitle, blockSubtitle, errorText, liveText, statusLabel, processItemsForDisplay };
})();
