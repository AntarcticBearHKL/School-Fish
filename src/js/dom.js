'use strict';

(function () {
  const TMF = (window.TMF = window.TMF || {});

  const ICONS = {
    plus: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
    sliders: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h9"/><circle cx="15.5" cy="7" r="2.2"/><path d="M17.7 7H20"/><path d="M4 12h2.3"/><circle cx="8.5" cy="12" r="2.2"/><path d="M10.7 12H20"/><path d="M4 17h10"/><circle cx="16.2" cy="17" r="2.2"/><path d="M18.4 17H20"/></svg>',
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
    if (!sender) return 'Input';
    const name = String(sender.name || '').trim();
    if (name) return name;
    const kind = String(sender.kind || 'user');
    return ({ user: 'User', agent: 'Agent', system: 'System', api: 'API' })[kind] || kind;
  }
  function blockTitle(block) {
    if (!block) return 'Untitled Block';
    if (!block.parentBlockId) {
      const first = String(block.input || '').trim().split(/\r?\n/)[0] || '';
      return first.slice(0, 80) || 'New conversation';
    }
    const lines = String(block.input || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (!lines.length) return 'Untitled Block';
    const first = lines[0];
    if (/^##\s*(Branches|Branch|\u5206\u652f)/.test(first)) {
      const next = lines.find(l => !/^##\s*(Branches|Branch|\u5206\u652f)/.test(l));
      if (next) return next.slice(0, 60);
    }
    return first.slice(0, 60);
  }
  // Turn technical failure strings persisted by the engine into readable causes.
  function errorText(error) {
    const raw = String(error == null ? '' : error).trim();
    if (!raw) return 'Execution failed';
    if (raw === 'interrupted by restart') return 'Task interrupted by app restart';
    if (raw === 'parent block did not complete') return 'Upstream node did not complete; downstream cancelled';
    if (raw === 'parent block was cancelled') return 'Upstream node cancelled; downstream cancelled';
    if (raw === 'model returned an empty reply' || raw === 'model returned an empty final reply') return 'Model returned an empty reply';
    if (raw === 'no active provider/model configured') return 'No available Provider or model configured';
    if (raw === 'provider runtime unavailable') return 'Provider runtime unavailable';
    return raw;
  }
  function blockSubtitle(block) {
    if (!block) return '';
    const lines = String(block.input || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    let rest = '';
    if (!block.parentBlockId) rest = lines.slice(1).join(' ');
    else rest = lines.slice(1).filter(l => !/^##\s*(Branches|Branch|\u5206\u652f)/.test(l)).join(' ');
    if (!rest) rest = String(block.result || '').trim().split(/\r?\n/)[0] || '';
    if (!rest) {
      if (block.status !== 'done' && block.inputMeta?.pausedAt) rest = 'Paused';
      else if (block.pending?.type === 'approval') rest = `Waiting for approval · ${block.pending.payload?.tool || ''}`;
      else if (block.pending?.type === 'question') rest = 'Waiting for user answer';
      else if (block.status === 'queued') rest = block.parentBlockId ? 'Waiting for parent Block' : 'Queued';
      else if (block.status === 'running') rest = 'Running…';
      else if (block.status === 'error') rest = errorText(block.error);
      else if (block.status === 'cancelled') rest = 'Cancelled';
      else if (block.status === 'done' && block.inputMeta?.terminated) rest = 'Terminated';
      else if (block.status === 'done') rest = String(block.result || '').trim().slice(0, 120) || 'Done';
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
    if (block.status !== 'done' && block.inputMeta?.pausedAt) return 'Paused';
    if (block.status === 'done' && block.inputMeta?.terminated) return 'Terminated';
    if (block.status === 'waiting') {
      if (block.pending?.type === 'approval') return `Waiting for approval · ${block.pending.payload?.tool || 'tool'}`;
      return 'Waiting for user answer';
    }
    const process = processItemsForDisplay(block.process);
    for (let i = process.length - 1; i >= 0; i -= 1) {
      const item = process[i];
      if (item.kind === 'thinking' && item.streaming) return 'Thinking…';
      if (item.kind === 'tool_call') {
        const hasResult = process.some(p => p.kind === 'tool_result' && p.callId === item.callId);
        if (!hasResult) return `Tool call · ${item.name}`;
      }
      if (item.kind === 'tool_result') return `Tool result · ${item.name}`;
    }
    if (block.status === 'running') return Array.isArray(block.process) && block.process.length ? 'Generating…' : 'Requesting model…';
    return '';
  }
  function statusLabel(status, block = null) {
    if (status !== 'done' && block?.inputMeta?.pausedAt) return 'Paused';
    if (status === 'done' && block?.inputMeta?.terminated) return 'Terminated';
    if (status === 'waiting') {
      if (block?.pending?.type === 'question') return 'Waiting for answer';
      if (block?.pending?.type === 'approval') return 'Waiting for approval';
      return 'Waiting';
    }
    return ({ queued: 'Queued', running: 'Running', done: 'Done', error: 'Failed', cancelled: 'Cancelled', paused: 'Paused' })[status] || status;
  }
  // Apply a lightweight `block-stream` edit list to a local Block transcript.
  // Server indices are absolute positions in the full process array; a Block
  // loaded from a compact conversation response may only carry a recent tail,
  // tracked by `processOffset`. Local memory is capped to the same tail size.
  const MAX_LOCAL_PROCESS_ITEMS = 80;
  function applyBlockStream(block, event) {
    if (!block || !event) return false;
    const ops = Array.isArray(event.ops) ? event.ops : [];
    if (!Array.isArray(block.process)) block.process = [];
    const process = block.process;
    let offset = Math.max(0, Number(block.processOffset) || 0);
    for (const op of ops) {
      if (!op || typeof op !== 'object') continue;
      if (op.op === 'update') {
        const abs = Math.max(0, Number(op.index) || 0);
        const local = abs - offset;
        if (local < 0 || local >= process.length) continue;
        const item = process[local];
        if (!item || typeof item !== 'object') continue;
        if (op.item && typeof op.item === 'object') {
          process[local] = op.item;
          continue;
        }
        if (typeof op.append === 'string') item.text = String(item.text || '') + op.append;
        if (op.text !== undefined) item.text = String(op.text || '');
        if (op.streaming !== undefined) item.streaming = !!op.streaming;
        if (op.ms !== undefined) item.ms = op.ms;
      } else if (op.op === 'splice') {
        const abs = Math.max(0, Number(op.index) || 0);
        const del = Math.max(0, Number(op.deleteCount) || 0);
        const items = Array.isArray(op.items) ? op.items : [];
        if (abs + del <= offset) {
          offset = Math.max(0, offset + items.length - del);
          continue;
        }
        if (abs >= offset) {
          const localIndex = abs - offset;
          const localDel = Math.min(del, Math.max(0, process.length - localIndex));
          process.splice(localIndex, localDel, ...items);
          continue;
        }
        // The edit overlaps the start of the retained local tail: keep old
        // items before the splice, inserted items that land at/after offset,
        // then the surviving old suffix.
        const keepBefore = process.slice(0, Math.max(0, abs - offset));
        const insertedStart = Math.max(0, offset - abs);
        const inserted = insertedStart < items.length ? items.slice(insertedStart) : [];
        const suffixStart = Math.max(0, abs + del - offset);
        const suffix = process.slice(suffixStart);
        process.splice(0, process.length, ...keepBefore, ...inserted, ...suffix);
        if (!process.length) offset = Math.max(0, Number(event.processCount) || 0);
      }
    }
    if (process.length > MAX_LOCAL_PROCESS_ITEMS) {
      const drop = process.length - MAX_LOCAL_PROCESS_ITEMS;
      process.splice(0, drop);
      offset += drop;
    }
    block.processOffset = offset;
    if (event.stats && typeof event.stats === 'object') {
      block.stats = { ...(block.stats || {}), ...event.stats };
    }
    if (event.updatedAt) block.updatedAt = event.updatedAt;
    return true;
  }

  function formatDateTime(ts) {
    const n = Number(ts) || 0;
    if (!n) return '—';
    const d = new Date(n);
    if (Number.isNaN(d.getTime())) return '—';
    const p = value => String(value).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  function formatElapsed(ms) {
    let total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    const days = Math.floor(total / 86400);
    total %= 86400;
    const hours = Math.floor(total / 3600);
    total %= 3600;
    const minutes = Math.floor(total / 60);
    const seconds = total % 60;
    if (days) return `${days}d ${hours}h ${minutes}m ${seconds}s`;
    if (hours) return `${hours}h ${minutes}m ${seconds}s`;
    if (minutes) return `${minutes}m ${seconds}s`;
    return `${seconds}s`;
  }

  function requirementTimeHtml(raw) {
    const created = Number(raw?.createdAt) || 0;
    const finished = raw?.status === 'done' || raw?.status === 'cancelled';
    const completed = finished
      ? (Number(raw?.completedAt) || Number(raw?.updatedAt) || created)
      : 0;
    const elapsed = formatElapsed(finished ? completed - created : Date.now() - created);
    const shortTime = ts => {
      const n = Number(ts) || 0;
      if (!n) return '—';
      const d = new Date(n);
      if (Number.isNaN(d.getTime())) return '—';
      const p = value => String(value).padStart(2, '0');
      return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
    };
    return `<span class="req-times">
      <span class="req-time"><span class="req-time-label">Issued</span><span class="req-time-value">${esc(shortTime(created))}</span></span>
      ${finished ? `<span class="req-time"><span class="req-time-label">Ended</span><span class="req-time-value">${esc(shortTime(completed))}</span></span>` : ''}
      <span class="req-time req-duration" data-req-duration data-created="${esc(created)}" data-completed="${esc(completed)}" data-finished="${finished ? '1' : '0'}"><span class="req-time-label">${finished ? 'Took' : 'Elapsed'}</span><span class="req-time-value req-duration-value">${esc(elapsed)}</span></span>
    </span>`;
  }

  function refreshElapsedTimes(root = document) {
    const scope = root && typeof root.querySelectorAll === 'function' ? root : document;
    const now = Date.now();
    for (const el of scope.querySelectorAll('[data-req-duration]')) {
      if (el.dataset.finished === '1') continue;
      const created = Number(el.dataset.created) || 0;
      const valueEl = el.querySelector('.req-duration-value');
      if (!valueEl) continue;
      valueEl.textContent = created ? formatElapsed(now - created) : '—';
    }
  }

  // Live work strip for the Goal Board views. It is intentionally empty when
  // no goal is claimed/in progress, so the board stays blank until work exists.
  function goalActivityHtml(board) {
    const goals = Array.isArray(board?.goals) ? board.goals : [];
    const doing = goals.filter(goal => goal && goal.status === 'doing');
    if (!doing.length) return '';
    const conversations = board?.conversations && typeof board.conversations === 'object' ? board.conversations : {};
    const rows = doing.map(goal => {
      const workspaceId = String(goal.claimedByConversationId || '').trim();
      const workspace = workspaceId ? (conversations[workspaceId]?.title || workspaceId) : 'Workspace';
      const tasks = Array.isArray(goal.tasks) ? goal.tasks : [];
      const running = tasks.filter(task => task && (task.blockStatus === 'running' || task.blockStatus === 'waiting'));
      const rawWhat = running[0]?.title || goal.progressNote || goal.title || 'Working';
      const what = String(rawWhat).replace(/\s+/g, ' ').trim().slice(0, 180);
      const meta = [];
      if (running.length > 1) meta.push(`${running.length} running tasks`);
      const progress = Math.max(0, Math.min(100, Number(goal.progress) || 0));
      if (progress > 0) meta.push(`${progress}%`);
      const title = `${workspace} · ${goal.title || ''}`;
      return `<div class="gv-activity-row" title="${esc(title)}">
        <i class="gv-activity-dot" aria-hidden="true"></i>
        <span class="gv-activity-ws">${esc(workspace)}</span>
        <span class="gv-activity-what">${esc(what)}</span>
        ${meta.length ? `<span class="gv-activity-meta">${esc(meta.join(' · '))}</span>` : ''}
      </div>`;
    }).join('');
    return `<section class="gv-heartbeat" aria-label="Current work">
      <div class="gv-heartbeat-head">
        <span class="gv-heartbeat-pulse" aria-hidden="true"></span>
        <span class="gv-heartbeat-title">Working now</span>
        <span class="gv-heartbeat-sub">${doing.length} active goal${doing.length === 1 ? '' : 's'}</span>
      </div>
      <div class="gv-activity-list">${rows}</div>
    </section>`;
  }

  TMF.dom = { ICONS, esc, rich, formatTime, formatDuration, formatDateTime, formatElapsed, requirementTimeHtml, refreshElapsedTimes, senderName, blockTitle, blockSubtitle, errorText, liveText, statusLabel, processItemsForDisplay, applyBlockStream, goalActivityHtml };
})();
