'use strict';

/*
 * Shared canvas node card markup for the main canvas and the compact-node
 * window. Every node (Agent root, task Worker, compact) uses the same card
 * architecture: a full-width top status strip, a one-line title, a one-line
 * content preview, a fixed floating toolbar at the bottom center of the canvas
 * shown only while selected (each button is a square with icon above text:
 * loop progress control pause/continue/restart, folder, detail, report; plus
 * expand/collapse for group nodes), inline Enter/Leave Merge progress for task
 * cards, and for task/compact nodes the unified footer with icon stats and the
 * context ring.
 */
(function () {
  const YAH = (window.YAH = window.YAH || {});
  const CONTEXT_LIMIT = 1000 * 1000;
  const STAT_ICONS = {
    time: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>',
    hit: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="3"/></svg>',
    firstToken: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="13" r="7.5"/><path d="M12 9.5V13l2.5 1.5"/><path d="M9.5 3.5h5"/><path d="M12 3.5V5.5"/></svg>',
    speed: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M13 3.5L5.5 13H11l-1 7.5L17.5 11H12l1-7.5Z"/></svg>',
  };
  const OPEN_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5h11v11"/><path d="M19 5 7 17"/></svg>';
  const EXPAND_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4H4v5"/><path d="M15 4h5v5"/><path d="M9 20H4v-5"/><path d="M15 20h5v-5"/></svg>';
  const REPORT_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 4.5h8l4 4v11H6z"/><path d="M14 4.5v4h4"/><path d="M9 13h6M9 16.5h4"/></svg>';
  const FOLDER_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2Z"/></svg>';
  const RESTART_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12a7 7 0 1 1 2.05 4.95"/><path d="M5 4.5v4h4"/></svg>';
  const REDISPATCH_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4.5v6h-6"/></svg>';
  const FORK_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="12" r="2"/><path d="M6 7v10"/><path d="M6 12c0-3 3-5 6-5h4"/></svg>';
  const NEW_CHAIN_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="4"/><path d="M12 8v8M8 12h8"/></svg>';
  const PLAY_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8.5 6.2v11.6l9-5.8z"/></svg>';
  const CHECK_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M8 12.2l2.7 2.7 5.3-5.8"/></svg>';
  const STOP_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>';
  const PROGRESS_RING = '<span class="node-loop-ring" aria-hidden="true"></span>';
  const STATUS_ICONS = {
    done: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M8 12.2l2.7 2.7 5.3-5.8"/></svg>',
    running: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>',
    waiting: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>',
    paused: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M10 9v6M14 9v6"/></svg>',
    error: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M9 9l6 6M15 9l-6 6"/></svg>',
    cancelled: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M7 7l10 10"/></svg>',
    queued: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/></svg>',
    terminated: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><rect x="9" y="9" width="6" height="6" rx="1.2"/></svg>',
  };

  // First toolbar button: loop progress control (pause while active, continue
  // after pause, restart after failure/cancellation; done/ready are static).
  function controlOf(block) {
    const kind = block?.kind || 'task';
    if (kind === 'agent') return { key: 'ready', label: 'Ready', action: '', icon: CHECK_ICON, tip: 'Agent is ready' };
    if (kind === 'compact') return { key: 'done', label: 'Done', action: '', icon: CHECK_ICON, tip: 'Compaction node completed' };
    if (kind === 'group') {
      const gm = block?.inputMeta?.group || {};
      const status = String(block?.status || 'running');
      if (status === 'error' || status === 'cancelled') {
        return { key: 'error', label: 'Restart', action: 'restart', icon: RESTART_ICON, tip: `${Number(gm.failed) || 0} parallel tasks failed · Click to restart failed threads` };
      }
      if (status === 'running' && Number(gm.paused) > 0 && !Number(gm.running) && !Number(gm.queued) && Number(gm.done) < Number(gm.total)) {
        return { key: 'paused', label: 'Resume', action: 'restart', icon: PLAY_ICON, tip: 'Parallel tasks paused · Click to resume all threads' };
      }
      if (status === 'running' || status === 'queued') {
        return { key: 'running', label: 'Pause', action: 'pause', icon: PROGRESS_RING, tip: 'Parallel tasks running · Click to pause all threads' };
      }
      return { key: 'done', label: 'Done', action: '', icon: CHECK_ICON, tip: 'Parallel tasks completed' };
    }
    if (block?.inputMeta?.pausedAt) return { key: 'paused', label: 'Resume', action: 'restart', icon: PLAY_ICON, tip: 'Paused · Click to resume from the latest loop' };
    const status = String(block?.status || 'queued');
    if (status === 'running') return { key: 'running', label: 'Pause', action: 'pause', icon: PROGRESS_RING, tip: 'Running · Click to pause' };
    if (status === 'queued') return { key: 'queued', label: 'Pause', action: 'pause', icon: PROGRESS_RING, tip: 'Queued · Click to pause' };
    if (status === 'waiting') {
      const type = block.pending?.type;
      const what = type === 'approval' ? 'Waiting for approval' : (type === 'question' ? 'Waiting for answer' : 'Waiting');
      return { key: 'waiting', label: 'Pause', action: 'pause', icon: PROGRESS_RING, tip: `${what} · Click to pause` };
    }
    if (status === 'error') return { key: 'error', label: 'Restart', action: 'restart', icon: RESTART_ICON, tip: 'Failed · Click to restart from the latest loop' };
    if (status === 'cancelled') return { key: 'stopped', label: 'Restart', action: 'restart', icon: RESTART_ICON, tip: 'Cancelled · Click to restart from the latest loop' };
    return { key: 'done', label: 'Done', action: '', icon: CHECK_ICON, tip: 'Completed' };
  }

  function progressButton(block) {
    const control = controlOf(block);
    const { esc } = YAH.dom;
    const cls = `node-toolbar-btn node-toolbar-progress ctl-${control.key}${control.action ? '' : ' is-static'}`;
    const inner = `${control.icon}<span>${esc(control.label)}</span>`;
    if (!control.action) return `<span class="${cls}" title="${esc(control.tip)}" aria-label="${esc(control.tip)}">${inner}</span>`;
    return `<button class="${cls}" type="button" data-block-control="${control.action}" title="${esc(control.tip)}" aria-label="${esc(control.tip)}">${inner}</button>`;
  }

  function terminateButton() {
    const { esc } = YAH.dom;
    const tip = 'Terminate node: immediately cut off output and mark as terminated';
    return `<button class="node-toolbar-btn node-toolbar-terminate" type="button" data-block-control="terminate" title="${esc(tip)}" aria-label="${esc(tip)}">${STOP_ICON}<span>Terminate</span></button>`;
  }

  // Every node already owns one worktree id (six chars) and its matching
  // branch `yah/ch/.../<id>`; show the six-char branch code at the right of the first
  // status row, colored with the same worktree color as the canvas edges.
  function branchInfoOf(block) {
    const meta = block?.inputMeta || {};
    const worktreeId = String(meta.worktreeId || '').trim();
    const branch = String(meta.worktreeBranch || '').trim();
    const suffix = branch ? branch.replace(/^yah\//, '') : '';
    const id = worktreeId || suffix;
    if (!id) return null;
    return { id, short: id.slice(0, 6), branch: branch || `yah/${id}`, worktreeId };
  }

  function branchColorOf(block, allBlocks) {
    const wt = String(block?.inputMeta?.worktreeId || '').trim();
    if (!wt || !YAH.worktreeColors?.assign) return '';
    try {
      const source = Array.isArray(allBlocks) && allBlocks.some(item => item?.id === block?.id)
        ? allBlocks
        : [block, ...(Array.isArray(allBlocks) ? allBlocks : [])];
      const colors = YAH.worktreeColors.assign(source);
      return colors?.get?.(wt) || '';
    } catch (_) {
      return '';
    }
  }

  function statusInfoOf(block) {
    const isAgent = block?.kind === 'agent';
    const isGroup = block?.kind === 'group';
    const terminated = String(block?.status || '') === 'done' && !!block?.inputMeta?.terminated;
    const paused = !isAgent && !isGroup && !!block?.inputMeta?.pausedAt;
    const status = terminated ? 'terminated' : isAgent ? 'done' : (paused ? 'paused' : String(block?.status || 'queued'));
    const gm = block?.inputMeta?.group || {};
    const label = terminated ? 'Terminated'
      : isAgent ? 'Ready'
      : paused ? 'Paused'
      : isGroup && status === 'error' ? `Failed · ${Number(gm.failed) || 0} threads`
      : isGroup && status === 'running' ? `Running · ${Number(gm.done) || 0}/${Number(gm.total) || 0}`
      : YAH.dom.statusLabel(block?.status, block);
    return { status, label };
  }

  function branchSpanHtml(block, allBlocks, includeGroup = false) {
    const { esc } = YAH.dom;
    if (!includeGroup && block?.kind === 'group') return '';
    const branch = branchInfoOf(block);
    if (!branch) return '';
    const branchColor = branchColorOf(block, allBlocks);
    return `<span class="node-branch-id" title="${esc(`Branch ${branch.branch} · worktree ${branch.worktreeId}`)}" aria-label="${esc(`Branch ${branch.branch}`)}" style="${branchColor ? `color:${esc(branchColor)}` : ''}">${esc(branch.branch)}</span>`;
  }

  // Full-width top status strip on every node. Status lives on the left; the
  // node's six-char branch/worktree id sits right-aligned on the same row in
  // the worktree edge color. The toolbar's first button is the action control.
  function statusBar(block, allBlocks) {
    const { esc } = YAH.dom;
    const info = statusInfoOf(block);
    const icon = STATUS_ICONS[info.status] || STATUS_ICONS.queued;
    const branchHtml = branchSpanHtml(block, allBlocks);
    return `<div class="node-status status-${esc(info.status)}" title="${esc(info.label)}" role="img" aria-label="${esc(info.label)}">${icon}<span class="node-status-text">${esc(info.label)}</span>${branchHtml}</div>`;
  }

  // The node toolbar is docked at the bottom of the chain panel while
  // selected. Lifecycle controls (pause/continue + terminate) only appear
  // while the node is unfinished, and are placed at the far right behind a
  // vertical divider. Finished nodes only expose navigation/actions.
  function nodeToolbar(block) {
    const { esc } = YAH.dom;
    if (block?.kind === 'background') {
      if (String(block.status || 'running') !== 'running') return '';
      return `<div class="node-toolbar"><button class="node-toolbar-btn node-toolbar-stop" type="button" data-stop-background="${esc(block.id || '')}" title="Stop background task" aria-label="Stop background task">${STOP_ICON}<span>Stop</span></button></div>`;
    }
    const newChain = `<button class="node-toolbar-btn node-toolbar-newchain" type="button" data-new-chain title="Create a new chain in the current workspace" aria-label="New Chain">${NEW_CHAIN_ICON}<span>New Chain</span></button>`;
    const fork = `<button class="node-toolbar-btn node-toolbar-fork" type="button" data-block-control="fork" title="Fork a new workspace from this Block" aria-label="Fork a new workspace from this Block">${FORK_ICON}<span>Fork</span></button>`;
    const lead = `${newChain}${fork}<span class="node-toolbar-sep" aria-hidden="true"></span>`;
    let primary = '';
    if (block?.kind === 'group') {
      const open = `<button class="node-toolbar-btn node-toolbar-open" type="button" data-open-block="${esc(block.id || '')}" title="Open detailed Block info" aria-label="Open detailed Block info">${OPEN_ICON}<span>Details</span></button>`;
      primary = `${lead}${open}`;
    } else {
      const folder = block?.inputMeta?.worktreeId && block?.inputMeta?.worktreeCleaned !== true
        ? `<button class="node-toolbar-btn node-toolbar-folder" type="button" data-open-worktree="${esc(block.id || '')}" title="Open worktree folder" aria-label="Open worktree folder">${FOLDER_ICON}<span>Folder</span></button>`
        : '';
      const report = block?.kind === 'task' && String(block?.result || '').trim()
        ? `<button class="node-toolbar-btn node-toolbar-report" type="button" data-open-report="${esc(block.id || '')}" title="Open final result report" aria-label="Open final result report">${REPORT_ICON}<span>Report</span></button>`
        : '';
      primary = `${lead}${folder}<button class="node-toolbar-btn node-toolbar-open" type="button" data-open-block="${esc(block.id || '')}" title="Open detailed Block info" aria-label="Open detailed Block info">${OPEN_ICON}<span>Details</span></button>${report}`;
    }
    const info = statusInfoOf(block);
    const finished = info.status === 'done' || info.status === 'terminated' || block?.kind === 'compact';
    const control = controlOf(block);
    const lifecycle = [];
    if (!finished) {
      if (control.action) lifecycle.push(progressButton(block));
      if (info.status !== 'error' && info.status !== 'cancelled') lifecycle.push(terminateButton());
    }
    const sep = lifecycle.length && primary ? '<span class="node-toolbar-sep" aria-hidden="true"></span>' : '';
    return `<div class="node-toolbar">${primary}${sep}${lifecycle.join('')}</div>`;
  }

  function idleToolbar() {
    const { esc } = YAH.dom;
    const staticBtn = (icon, label) => `<span class="node-toolbar-btn is-static">${icon}<span>${label}</span></span>`;
    const newChain = `<button class="node-toolbar-btn node-toolbar-newchain" type="button" data-new-chain title="Create a new chain in the current workspace" aria-label="New Chain">${NEW_CHAIN_ICON}<span>New Chain</span></button>`;
    const fork = `<button class="node-toolbar-btn node-toolbar-fork" type="button" data-block-control="fork" title="Fork a new workspace from the last Block in this chain" aria-label="Fork a new workspace from the last Block in this chain">${FORK_ICON}<span>Fork</span></button>`;
    return `<div class="node-toolbar node-toolbar-idle" aria-label="Toolbar">${newChain}${fork}<span class="node-toolbar-sep" aria-hidden="true"></span>${staticBtn(FOLDER_ICON, 'Folder')}${staticBtn(OPEN_ICON, 'Details')}${staticBtn(REPORT_ICON, 'Report')}</div>`;
  }

  function softLimit(text, max) {
    const value = String(text || '');
    return value.length > max ? `${value.slice(0, max - 1)}…` : value;
  }

  function cleanInline(value) {
    return String(value || '')
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/\*\*/g, '')
      .replace(/`/g, '')
      .replace(/^#+\s*/gm, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function firstLine(value, max = 34) {
    const lines = String(value || '').split(/\r?\n/).map(line => line.replace(/^#+\s*/, '').trim()).filter(Boolean);
    const text = cleanInline(lines[0] || '');
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
  }

  function toolArgSummary(args) {
    let value = args;
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (!trimmed) return '';
      try { value = JSON.parse(trimmed); } catch (_) { return trimmed.replace(/\s+/g, ' '); }
    }
    if (value == null) return '';
    if (Array.isArray(value)) return JSON.stringify(value).replace(/\s+/g, ' ');
    if (typeof value !== 'object') return String(value);
    const entries = Object.entries(value).filter(([, item]) => item !== undefined && item !== null);
    if (!entries.length) return '';
    return entries
      .map(([key, item]) => `${key}: ${typeof item === 'string' ? item : JSON.stringify(item)}`)
      .join(' · ')
      .replace(/\s+/g, ' ');
  }

  function roleOf(block) {
    if (!block) return 'worker';
    if (block.kind === 'compact') return 'compact';
    if (block.kind === 'agent') return 'agent';
    if (block.kind === 'group') return 'group';
    return 'worker';
  }

  /* ---------------- stats / context ring ---------------- */
  function statsOf(block) {
    const stats = block?.stats || {};
    const inputHit = Number(stats.inputHit) || 0;
    const inputMiss = Number(stats.inputMiss) || 0;
    const totalInput = inputHit + inputMiss;
    return {
      hitRate: totalInput > 0 ? Math.round((inputHit / totalInput) * 100) : null,
    };
  }

  function avgFirstTokenMs(block) {
    const stats = block?.stats || {};
    const rounds = Number(stats.firstTokenRounds) || 0;
    if (rounds <= 0) return null;
    return (Number(stats.firstTokenMsSum) || 0) / rounds;
  }

  function formatTokens(value) {
    const n = Math.max(0, Number(value) || 0);
    if (n >= 1000000) return `${(n / 1000000).toFixed(n >= 10000000 ? 0 : 1)}M`;
    if (n >= 1000) return `${(n / 1000).toFixed(n >= 100000 ? 0 : 1)}k`;
    return String(Math.round(n));
  }

  function currentContextTokens(block, allBlocks) {
    const byId = new Map((allBlocks || []).map(item => [item.id, item]));
    const seen = new Set();
    let current = block;
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      const value = Number(current.stats?.contextTokens) || 0;
      if (value > 0) return value;
      current = current.parentBlockId ? byId.get(current.parentBlockId) : null;
    }
    return 0;
  }

  function contextRing(block, allBlocks) {
    const esc = YAH.dom.esc;
    const total = currentContextTokens(block, allBlocks);
    const ratio = Math.max(0, Math.min(1, total / CONTEXT_LIMIT));
    const rawPct = (total / CONTEXT_LIMIT) * 100;
    const label = total <= 0
      ? '0'
      : rawPct < 0.1
        ? '<0.1'
        : rawPct < 10
          ? rawPct.toFixed(1).replace(/\.0$/, '')
          : String(Math.round(rawPct));
    const radius = 10;
    const circumference = 2 * Math.PI * radius;
    const offset = circumference * (1 - ratio);
    const exactPct = Math.round(rawPct * 10) / 10;
    const title = `Context: ${formatTokens(total)} / 1M (${exactPct}%)`;
    return `<span class="context-ring" title="${esc(title)}" aria-label="${esc(title)}">
      <svg viewBox="0 0 28 28" aria-hidden="true">
        <circle class="ring-track" cx="14" cy="14" r="${radius}"></circle>
        <circle class="ring-fill" cx="14" cy="14" r="${radius}" stroke-dasharray="${circumference.toFixed(2)}" stroke-dashoffset="${offset.toFixed(2)}" transform="rotate(-90 14 14)"></circle>
      </svg>
      <span class="ring-label">${esc(label)}%</span>
    </span>`;
  }

  function speedOf(block) {
    const stats = block?.stats || {};
    const output = Number(stats.outputTokens) || 0;
    const modelMs = Number(stats.modelDurationMs) || 0;
    const firstMs = Number(stats.firstTokenMsSum) || 0;
    let genMs = Math.max(0, Number(stats.outputDurationMs) || 0);
    if (!genMs) genMs = Math.max(0, modelMs - firstMs) || modelMs || Number(stats.durationMs) || 0;
    if (output <= 0 || genMs <= 0) return null;
    return output / (genMs / 1000);
  }

  function formatSpeed(speed) {
    if (speed == null || !Number.isFinite(speed) || speed <= 0) return '—';
    return `${speed >= 100 ? Math.round(speed) : speed.toFixed(1)} tok/s`;
  }

  function footHtml(block, allBlocks) {
    const { formatDuration, esc } = YAH.dom;
    const stats = statsOf(block);
    const durationMs = Number(block.stats?.durationMs) || 0;
    const duration = formatDuration(durationMs);
    const hit = stats.hitRate == null ? '—' : `${stats.hitRate}%`;
    const firstToken = avgFirstTokenMs(block);
    const firstTokenText = firstToken == null ? '—' : formatDuration(firstToken);
    const speed = formatSpeed(speedOf(block));
    return `<div class="node-foot">
      <span class="node-stat" title="Duration ${esc(duration)}">${STAT_ICONS.time}<span>${esc(duration)}</span></span>
      <span class="node-stat" title="Hit rate ${esc(hit)}">${STAT_ICONS.hit}<span>${esc(hit)}</span></span>
      <span class="node-stat" title="Avg first-token latency ${esc(firstTokenText)}">${STAT_ICONS.firstToken}<span>${esc(firstTokenText)}</span></span>
      <span class="node-stat" title="Avg speed ${esc(speed)}">${STAT_ICONS.speed}<span>${esc(speed)}</span></span>
      ${contextRing(block, allBlocks)}
    </div>`;
  }

  /* ---------------- live thinking / step ---------------- */
  function liveStep(block, allBlocks) {
    const { errorText } = YAH.dom;
    if (block.status !== 'done' && block.inputMeta?.pausedAt) return { text: 'Paused · Click "Resume" to continue from the latest loop', kind: 'muted' };
    if (block.status === 'error') return { text: errorText(block.error), kind: 'error' };
    if (block.status === 'cancelled') return { text: 'Cancelled', kind: 'muted' };
    if (block.status === 'queued') {
      if (block.inputMeta?.threadGroupId) return { text: 'Queued', kind: 'muted' };
      if (block.parentBlockId) {
        const parent = (allBlocks || []).find(item => item.id === block.parentBlockId);
        return { text: parent && parent.status !== 'done' ? 'Waiting for parent node to finish' : 'Queued', kind: 'muted' };
      }
      return { text: 'Queued', kind: 'muted' };
    }
    if (block.status === 'waiting') {
      if (block.pending?.type === 'approval') return { text: `Waiting for approval · ${block.pending.payload?.tool || 'tool'}`, kind: 'step' };
      if (block.pending?.type === 'question') return { text: 'Waiting for your answer…', kind: 'step' };
      return { text: 'Waiting', kind: 'muted' };
    }
    if (block.status === 'running') {
      const phase = String(block.inputMeta?.pipelinePhase || '');
      if (phase === 'merging') return { text: 'Merging back…', kind: 'step', streaming: true };
      if (phase === 'pending-merge') return { text: 'Waiting to merge back…', kind: 'step', streaming: true };
    }

    const process = YAH.dom?.processItemsForDisplay ? YAH.dom.processItemsForDisplay(block.process) : (Array.isArray(block.process) ? block.process : []);
    const resultIds = new Set(process.filter(item => item && item.kind === 'tool_result' && item.callId).map(item => item.callId));
    for (let i = process.length - 1; i >= 0; i -= 1) {
      const item = process[i];
      if (item && item.kind === 'tool_call' && item.callId && !resultIds.has(item.callId)) {
        const summary = toolArgSummary(item.arguments);
        const label = softLimit(summary ? `${item.name || 'tool'} · ${summary}` : String(item.name || 'tool'), 64);
        return { text: `Tool call · ${label}`, kind: 'step', streaming: true };
      }
    }
    for (let i = process.length - 1; i >= 0; i -= 1) {
      const item = process[i];
      if ((item?.kind === 'thinking' || item?.kind === 'text') && item.streaming && String(item.text || '').trim()) {
        const text = String(item.text || '');
        return { text: text.length > 420 ? `…${text.slice(-420)}` : text, kind: item.kind, streaming: true };
      }
    }
    for (let i = process.length - 1; i >= 0; i -= 1) {
      const item = process[i];
      if ((item?.kind === 'thinking' || item?.kind === 'text') && String(item.text || '').trim()) {
        const text = String(item.text || '');
        return { text: text.length > 420 ? `…${text.slice(-420)}` : text, kind: item.kind, streaming: false };
      }
    }
    if (process.some(item => item && item.kind === 'tool_result')) return { text: 'Tool returned, continuing to think…', kind: 'step', streaming: true };
    return { text: 'Requesting model…', kind: 'step', streaming: true };
  }

  function bodyHtml(block, allBlocks) {
    const { esc, rich } = YAH.dom;
    if (block.status === 'done') {
      const result = String(block.result || '').trim();
      if (!result) return '<div class="node-body"><div class="node-live kind-muted">(No reply)</div></div>';
      return `<div class="node-body"><div class="node-report" title="Open detailed Block info to view the full report">${rich(result)}</div></div>`;
    }
    const step = liveStep(block, allBlocks);
    const caret = step.streaming ? '<span class="node-caret" aria-hidden="true"></span>' : '';
    return `<div class="node-body"><div class="node-live kind-${esc(step.kind)}${step.streaming ? ' streaming' : ''}">${esc(step.text)}${caret}</div></div>`;
  }

  /* ---------------- node markup ---------------- */
  // Every node shares the same card architecture: a full-width top status
  // strip, a one-line title, a one-line content preview, and (for task/compact
  // nodes) the unified footer with icon stats and the context ring.
  // `parts()` returns each region separately so the canvas can patch only the
  // region that changed — streaming updates must never rebuild the toolbar DOM.
  function compactParts(block, allBlocks) {
    const { esc } = YAH.dom;
    const rows = Array.isArray(block.compactSkills) ? block.compactSkills : [];
    const names = rows.map(row => String(row?.name || '').trim()).filter(Boolean);
    const title = names.length
      ? `${names.slice(0, 2).join(' · ')}${names.length > 2 ? ` (${names.length} items)` : ''}`
      : 'Compacted Context';
    const preview = rows.length ? cleanInline(rows[0]?.content || '') : 'No compacted content yet';
    return {
      status: statusBar(block, allBlocks),
      toolbar: '',
      title: `<div class="node-title">${esc(title)}</div>`,
      body: `<div class="node-body"><div class="node-sub">${esc(rows.length ? `${rows.length} compacted Skills · ${preview}` : 'Waiting for compact to write compacted Skills')}</div></div>`,
      merge: '',
      foot: footHtml(block, allBlocks),
    };
  }

  function agentParts(block, allBlocks) {
    const { esc } = YAH.dom;
    const meta = block.inputMeta || {};
    const name = meta.agentName || meta.agentId || 'Agent';
    const prompts = Array.isArray(block.skills) ? block.skills.length : 0;
    const branch = branchInfoOf(block);
    const branchColor = branch ? branchColorOf(block, allBlocks) : '';
    const branchHtml = branch
      ? `<span class="agent-root-branch" title="${esc(`Branch ${branch.branch} · worktree ${branch.worktreeId}`)}" aria-label="${esc(`Branch ${branch.branch}`)}" style="${branchColor ? `color:${esc(branchColor)}` : ''}">${esc(branch.branch)}</span>`
      : '';
    return {
      status: '',
      toolbar: '',
      title: `<div class="node-title agent-root-title"><span class="node-role-tag">AGENT</span><span class="goal-title-text">${esc(name)}</span>${branchHtml}</div>`,
      body: `<div class="node-body agent-root-body"><span class="goal-dot agent-root-dot" aria-hidden="true"></span><span class="goal-meta">${esc(`Ready · ${prompts} prompts`)}</span></div>`,
      merge: '',
      foot: '',
    };
  }

  function groupBodyHtml(block, allBlocks, includeRing = true) {
    const { esc } = YAH.dom;
    const meta = block.inputMeta || {};
    const gm = meta.group || {};
    const threads = (allBlocks || []).filter(item => item && item.kind === 'task' && String(item.inputMeta?.threadGroupId || '') === block.id);
    const total = threads.length || Number(gm.total) || 0;
    const counts = { done: 0, running: 0, queued: 0, error: 0, paused: 0 };
    let outputTokens = 0;
    let toolCalls = 0;
    for (const thread of threads) {
      const paused = thread.status !== 'done' && (thread.inputMeta?.pausedAt || thread.inputMeta?.pauseRequestedAt);
      if (thread.status === 'done') counts.done += 1;
      else if (paused) counts.paused += 1;
      else if (thread.status === 'error' || thread.status === 'cancelled') counts.error += 1;
      else if (thread.status === 'running' || thread.status === 'waiting') counts.running += 1;
      else counts.queued += 1;
      outputTokens += Number(thread.stats?.outputTokens) || 0;
      toolCalls += Number(thread.stats?.toolCalls) || 0;
    }
    const startedAt = Number(block.startedAt) || 0;
    const endAt = Number(block.endedAt) || Date.now();
    const durationMs = startedAt > 0 ? Math.max(0, endAt - startedAt) : 0;
    const rows = [];
    rows.push(`<span class="group-stat group-stat-done">Done ${counts.done}/${total}</span>`);
    if (counts.running) rows.push(`<span class="group-stat group-stat-run">Running ${counts.running}</span>`);
    if (counts.queued) rows.push(`<span class="group-stat group-stat-queued">Queued ${counts.queued}</span>`);
    if (counts.error) rows.push(`<span class="group-stat group-stat-error">Failed ${counts.error}</span>`);
    if (counts.paused) rows.push(`<span class="group-stat group-stat-paused">Paused ${counts.paused}</span>`);
    return `<div class="node-body group-body">
        <div class="group-meta">${rows.join('')}</div>
        <div class="group-meta group-stats">
          <span class="node-stat" title="Total duration ${esc(YAH.dom.formatDuration(durationMs))}">${STAT_ICONS.time}<span>${esc(YAH.dom.formatDuration(durationMs))}</span></span>
          <span class="node-stat" title="Total output tokens">${STAT_ICONS.speed}<span>${esc(formatTokens(outputTokens))} tok</span></span>
          <span class="node-stat" title="Tool calls ${toolCalls}"><span>Tools ${toolCalls}</span></span>
          ${includeRing ? contextRing(block, allBlocks) : ''}
        </div>
      </div>`;
  }

  function groupParts(block, allBlocks) {
    const meta = block.inputMeta || {};
    const gm = meta.group || {};
    const threads = (allBlocks || []).filter(item => item && item.kind === 'task' && String(item.inputMeta?.threadGroupId || '') === block.id);
    const total = threads.length || Number(gm.total) || 0;
    return {
      status: statusBar(block, allBlocks),
      toolbar: '',
      title: `<div class="node-title group-title"><span>Parallel Tasks</span><span class="group-count-badge">${total} threads</span></div>`,
      body: groupBodyHtml(block, allBlocks, true),
      merge: '',
      foot: '',
    };
  }

  /* ---------------- goal-frame cards (minimal: status + title + stats) ---------------- */
  function fusionGroupIdOf(block, allBlocks) {
    if (!block || block.kind !== 'task') return '';
    const direct = String(block.inputMeta?.groupResultOf || '').trim();
    if (direct) return direct;
    // Legacy fallback only for the auto-created next node of a group; a new
    // requirement submitted under a group is a new goal, not a fusion/merge node.
    if (block.inputMeta?.requirement) return '';
    const parent = (allBlocks || []).find(item => item && item.id === block.parentBlockId);
    if (!parent || parent.kind !== 'group') return '';
    return String(parent.inputMeta?.group?.nextBlockId || '') === block.id ? parent.id : '';
  }

  function canRedispatch(block, allBlocks) {
    if (!block || block.kind !== 'task') return false;
    if (String(block.inputMeta?.agentId || '') !== 'orch') return false;
    if (!fusionGroupIdOf(block, allBlocks)) return false;
    if (block.status !== 'done' || block.inputMeta?.terminated) return false;
    if (String(block.inputMeta?.dispatchGroupId || '').trim()) return false;
    return !(allBlocks || []).some(item => item
      && item.parentBlockId === block.id
      && item.kind !== 'background'
      && !item.inputMeta?.threadGroupId);
  }

  function mergeStatusOf(thread) {
    if (!thread) return 'pending';
    const meta = thread.inputMeta || {};
    if (meta.mergedMain) return 'merged';
    if (meta.mergeConflict || meta.terminated || thread.status === 'error' || thread.status === 'cancelled') return 'conflict';
    return 'pending';
  }

  function mergeLedgerHtml(block, allBlocks) {
    const groupId = fusionGroupIdOf(block, allBlocks);
    if (!groupId) return '';
    const threads = (allBlocks || [])
      .filter(item => item && item.kind === 'task' && String(item.inputMeta?.threadGroupId || '') === groupId)
      .sort((a, b) => (Number(a.inputMeta?.threadIndex) || 0) - (Number(b.inputMeta?.threadIndex) || 0) || (Number(a.seq) || 0) - (Number(b.seq) || 0));
    if (!threads.length) return '';
    const { esc } = YAH.dom;
    const rows = threads.map(thread => {
      const meta = thread.inputMeta || {};
      const branch = String(meta.worktreeBranch || (meta.worktreeId ? `yah/${meta.worktreeId}` : '')).trim();
      if (!branch) return '';
      const status = mergeStatusOf(thread);
      const icon = status === 'merged' ? '✓' : status === 'conflict' ? '!' : '○';
      const tip = status === 'merged' ? 'Merged' : status === 'conflict' ? 'Merge conflict' : 'Pending merge';
      return `<span class="node-merge-row ${status}" title="${esc(`${branch} · ${tip}`)}"><i>${icon}</i>${esc(branch)}</span>`;
    }).filter(Boolean).join('');
    if (!rows) return '';
    return `<div class="node-merges">${rows}</div>`;
  }

  function goalTitleHtml(block, role, allBlocks, options = {}) {
    const { esc } = YAH.dom;
    const kind = block?.kind || 'task';
    const isOrch = kind === 'task' && String(block?.inputMeta?.agentId || '') === 'orch';
    const roleLabel = kind === 'group' ? 'PARALLEL'
      : kind === 'agent' ? 'AGENT'
      : kind === 'compact' ? 'COMPACT'
      : isOrch ? 'ORCH' : 'WORKER';
    const tag = `<span class="node-role-tag${isOrch ? ' orch' : ''}">${roleLabel}</span>`;
    if (kind === 'group') {
      const threads = (allBlocks || []).filter(item => item && item.kind === 'task' && String(item.inputMeta?.threadGroupId || '') === block.id);
      const total = threads.length || Number(block.inputMeta?.group?.total) || 0;
      const expandIcon = EXPAND_ICON;
      return `<div class="node-title goal-title-row">${tag}<span class="goal-title-text">Parallel Tasks</span><span class="group-count-badge">${total}</span><button class="node-mini-btn" type="button" data-group-toggle title="Expand parallel tasks" aria-label="Expand parallel tasks">${expandIcon}</button></div>`;
    }
    const meta = block?.inputMeta || {};
    const question = options?.question === true;
    const questionText = question && kind === 'task'
      ? (cleanInline(meta.question || meta.title || '') || cleanInline(block?.input || '') || firstLine(block?.input, 64) || (isOrch ? 'Orchestrator' : 'Worker'))
      : '';
    const title = question
      ? questionText
      : (kind === 'compact' ? 'Compacted Context'
        : kind === 'agent' ? (meta.agentName || meta.agentId || 'Agent')
        : (meta.title || firstLine(block?.input, 32) || (isOrch ? 'Orchestrator' : 'Worker')));
    const redispatch = canRedispatch(block, allBlocks)
      ? `<button class="node-mini-btn node-redispatch-btn" type="button" data-redispatch title="Redispatch parallel tasks" aria-label="Redispatch parallel tasks">${REDISPATCH_ICON}</button>`
      : '';
    const qmark = question && kind === 'task' ? '<span class="chain-qmark" aria-hidden="true">Q</span>' : '';
    const titleAttr = question ? ` title="${esc(questionText)}"` : '';
    return `<div class="node-title goal-title-row">${qmark}${tag}<span class="goal-title-text"${titleAttr}>${esc(title)}</span>${redispatch}</div>`;
  }

  // Card markup inside a goal frame. Every statistic from the normal card is
  // kept (duration / hit rate / first token / speed / context ring; group
  // counts + duration + tokens + tools + ring); only the text preview and the
  // enter/leave merge lips are removed, and the fusion Orchestrator shows the
  // child-branch merge ledger instead.
  function goalParts(block, role, allBlocks, options = {}) {
    if (block?.inputMeta?.virtual) return virtualParts(block);
    if (block?.inputMeta?.optimistic) return optimisticParts();
    const resolvedRole = role || roleOf(block);
    const status = statusBar(block, allBlocks);
    if (block?.kind === 'group' || resolvedRole === 'group') {
      const base = groupParts(block, allBlocks);
      return {
        status,
        toolbar: '',
        title: goalTitleHtml(block, 'group', allBlocks, options),
        body: base.body,
        merge: '',
        foot: '',
      };
    }
    return {
      status,
      toolbar: '',
      title: goalTitleHtml(block, resolvedRole, allBlocks, options),
      body: '',
      merge: block?.kind === 'task' ? mergeLedgerHtml(block, allBlocks) : '',
      foot: footHtml(block, allBlocks),
    };
  }

  /* ---------------- middle chain nodes: title line + stats/status line ---------------- */
  function chainStatsHtml(block) {
    const { formatDuration, esc } = YAH.dom;
    const stats = statsOf(block);
    const durationMs = Number(block.stats?.durationMs) || 0;
    const duration = formatDuration(durationMs);
    const hit = stats.hitRate == null ? '—' : `${stats.hitRate}%`;
    const firstToken = avgFirstTokenMs(block);
    const firstTokenText = firstToken == null ? '—' : formatDuration(firstToken);
    const speed = formatSpeed(speedOf(block));
    return `<span class="node-stat" title="Duration ${esc(duration)}">${STAT_ICONS.time}<span>${esc(duration)}</span></span>
      <span class="node-stat" title="Hit rate ${esc(hit)}">${STAT_ICONS.hit}<span>${esc(hit)}</span></span>
      <span class="node-stat" title="Avg first-token latency ${esc(firstTokenText)}">${STAT_ICONS.firstToken}<span>${esc(firstTokenText)}</span></span>
      <span class="node-stat" title="Avg speed ${esc(speed)}">${STAT_ICONS.speed}<span>${esc(speed)}</span></span>`;
  }

  function chainGroupStatsHtml(block, threads) {
    const { formatDuration, esc } = YAH.dom;
    const gm = block?.inputMeta?.group || {};
    const total = threads.length || Number(gm.total) || 0;
    let done = 0;
    let outputTokens = 0;
    let toolCalls = 0;
    for (const thread of threads) {
      if (thread.status === 'done') done += 1;
      outputTokens += Number(thread.stats?.outputTokens) || 0;
      toolCalls += Number(thread.stats?.toolCalls) || 0;
    }
    const startedAt = Number(block.startedAt) || 0;
    const endAt = Number(block.endedAt) || Date.now();
    const durationMs = startedAt > 0 ? Math.max(0, endAt - startedAt) : 0;
    const duration = formatDuration(durationMs);
    return `<span class="node-stat" title="Completed threads ${done}/${total}"><span>Done ${done}/${total}</span></span>
      <span class="node-stat" title="Total duration ${esc(duration)}">${STAT_ICONS.time}<span>${esc(duration)}</span></span>
      <span class="node-stat" title="Total output tokens">${STAT_ICONS.speed}<span>${esc(formatTokens(outputTokens))} tok</span></span>
      <span class="node-stat" title="Tool calls ${toolCalls}"><span>Tools ${toolCalls}</span></span>`;
  }

  function chainStatusHtml(block) {
    const { esc } = YAH.dom;
    const info = statusInfoOf(block);
    let icon = '';
    if (info.status === 'running' || info.status === 'waiting' || info.status === 'queued') {
      icon = '<span class="chain-spinner" aria-hidden="true"></span>';
    } else if (info.status === 'done') {
      icon = CHECK_ICON;
    } else {
      icon = STATUS_ICONS[info.status] || STATUS_ICONS.queued;
    }
    return `<span class="chain-status status-${esc(info.status)}" title="${esc(info.label)}" role="img" aria-label="${esc(info.label)}">${icon}<span class="chain-status-label">${esc(info.label)}</span></span>`;
  }

  function chainMetaRowHtml(block, statsHtml) {
    return `<div class="chain-meta-row"><div class="chain-stats">${statsHtml}</div>${chainStatusHtml(block)}</div>`;
  }

  function chainTitleText(block, options = {}) {
    const kind = block?.kind || 'task';
    if (kind === 'group') return 'Parallel Tasks';
    const meta = block?.inputMeta || {};
    const isOrch = kind === 'task' && String(meta.agentId || '') === 'orch';
    if (kind === 'compact') {
      const rows = Array.isArray(block.compactSkills) ? block.compactSkills : [];
      const names = rows.map(row => String(row?.name || '').trim()).filter(Boolean);
      return names.length ? `${names.slice(0, 2).join(' · ')}${names.length > 2 ? ` (${names.length} items)` : ''}` : 'Compacted Context';
    }
    if (options?.question && kind === 'task') {
      return cleanInline(meta.question || meta.title || '') || cleanInline(block?.input || '') || firstLine(block?.input, 64) || (isOrch ? 'Orchestrator' : 'Worker');
    }
    return meta.title || cleanInline(block?.input || '').slice(0, 120) || firstLine(block?.input, 64) || (isOrch ? 'Orchestrator' : 'Worker');
  }

  function designBadgeHtml(block) {
    const { esc } = YAH.dom;
    const meta = block?.inputMeta || {};
    if (!meta.designId) return '';
    const status = String(meta.designStatus || 'in_review');
    const label = status === 'approved' ? 'Approved'
      : status === 'changes_requested' ? 'Changes'
      : 'Review';
    const version = Number(meta.designVersion) || 0;
    const tip = `Design${meta.designTitle ? `: ${meta.designTitle}` : ''} · ${label}${version ? ` · v${version}` : ''}`;
    return `<span class="chain-design-badge ${esc(status)}" title="${esc(tip)}">DESIGN${version ? ` v${version}` : ''} · ${esc(label)}</span>`;
  }

  function chainTitleHtml(block, options = {}) {
    const { esc } = YAH.dom;
    const text = chainTitleText(block, options);
    const qmark = options?.question && (block?.kind || 'task') === 'task' ? '<span class="chain-qmark" aria-hidden="true">Q</span>' : '';
    return `<div class="node-title chain-node-title" title="${esc(text)}">${qmark}<span class="chain-node-title-text">${esc(text)}</span>${designBadgeHtml(block)}</div>`;
  }

  function chainParts(block, role, allBlocks, options = {}) {
    if (block?.inputMeta?.virtual) return virtualParts(block);
    if (block?.inputMeta?.optimistic) return optimisticParts();
    const kind = block?.kind || 'task';
    if (kind === 'group') {
      const threads = (allBlocks || [])
        .filter(item => item && item.kind === 'task' && String(item.inputMeta?.threadGroupId || '') === block.id)
        .sort((a, b) => (Number(a.inputMeta?.threadIndex) || 0) - (Number(b.inputMeta?.threadIndex) || 0) || (Number(a.seq) || 0) - (Number(b.seq) || 0));
      const total = threads.length || Number(block.inputMeta?.group?.total) || 0;
      let doneCount = 0;
      const pills = [];
      for (let i = 0; i < total; i += 1) {
        const thread = threads[i];
        const done = thread ? thread.status === 'done' : block.status === 'done';
        const running = !done && !!thread && (thread.status === 'running' || thread.status === 'waiting');
        if (done) doneCount += 1;
        pills.push(`<i class="thread-pill ${done ? 'done' : 'open'}${running ? ' running' : ''}"></i>`);
      }
      const pillHtml = pills.length
        ? `<span class="group-thread-pills" title="${doneCount}/${total} threads completed">${pills.join('')}</span>`
        : '';
      const title = `<div class="node-title chain-node-title"><span class="chain-node-title-text">Parallel Tasks</span>${pillHtml}</div>`;
      return {
        status: '',
        toolbar: '',
        title,
        body: '',
        merge: '',
        foot: chainMetaRowHtml(block, chainGroupStatsHtml(block, threads)),
      };
    }
    return {
      status: '',
      toolbar: '',
      title: chainTitleHtml(block, options),
      body: '',
      merge: '',
      foot: chainMetaRowHtml(block, chainStatsHtml(block)),
    };
  }

  function virtualParts(block) {
    const { esc } = YAH.dom;
    const text = String(block?.input || '').trim();
    const agentName = String(block?.inputMeta?.agentName || 'Orchestrator');
    return {
      status: `<div class="node-status status-queued" title="To be published" role="img" aria-label="To be published">${STATUS_ICONS.queued}<span class="node-status-text">To be published</span></div>`,
      toolbar: '',
      title: `<div class="node-title">${esc(agentName)}</div>`,
      body: `<div class="node-body"><div class="node-sub virtual-preview">${esc(text || 'Enter a requirement and press Enter to publish')}</div></div>`,
      merge: '',
      foot: '',
    };
  }

  function optimisticParts() {
    const line = (width, extra = '') => `<span class="skeleton-line${extra ? ` ${extra}` : ''}" style="width:${width}"></span>`;
    return {
      status: `<div class="node-status status-loading">${line('34%')}${line('22%', 'skeleton-right')}</div>`,
      toolbar: '',
      title: `<div class="node-title">${line('68%', 'skeleton-title-line')}</div>`,
      body: `<div class="node-body"><div class="skeleton-body-line">${line('90%')}</div></div>`,
      merge: '',
      foot: `<div class="node-foot optimistic-foot">${line('16%')}${line('16%')}${line('16%')}${line('18%')}<span class="skeleton-ring"></span></div>`,
    };
  }

  function backgroundCard(block) {
    const { esc } = YAH.dom;
    const bg = block.inputMeta?.background || {};
    const note = bg.note || block.inputMeta?.title || firstLine(block.input, 32) || 'Background Task';
    const command = String(bg.command || block.input || '').trim();
    const pid = bg.pid != null && bg.pid !== '' ? String(bg.pid) : '—';
    const cwd = String(bg.cwd || '').trim();
    const port = bg.port != null && bg.port !== '' ? String(bg.port) : '';
    const branch = branchInfoOf(block);
    const branchHtml = branch
      ? `<span class="node-branch-id background-card-branch" title="${esc(`Branch ${branch.branch}`)}">${esc(branch.branch)}</span>`
      : '';
    const row = (name, value, tip = '') => `<div class="background-card-row"${tip ? ` title="${esc(tip)}"` : ''}><span class="background-card-row-label">${esc(name)}: </span><span class="background-card-row-value">${esc(value)}</span></div>`;
    return `<div class="background-card-status"><span class="background-card-status-text"><span class="background-card-dot" aria-hidden="true"></span>Running</span>${branchHtml}</div>
      <div class="node-title background-card-title">${esc(note)}</div>
      <div class="node-body"><div class="node-sub background-card-command">${esc(command || '—')}</div></div>
      <div class="background-card-detail">${row('PID', pid)}${row('Directory', cwd || '—', cwd)}</div>
      <div class="node-foot background-card-foot"><span class="node-stat"><span>Background Services</span></span>${port ? `<span class="node-stat"><span>Port ${esc(port)}</span></span>` : ''}</div>`;
  }

  function parts(block, role, allBlocks) {
    if (block?.inputMeta?.virtual) return virtualParts(block);
    if (block?.inputMeta?.optimistic) return optimisticParts();
    const resolvedRole = role || roleOf(block);
    if (resolvedRole === 'agent' || block.kind === 'agent') return agentParts(block, allBlocks);
    if (resolvedRole === 'compact' || block.kind === 'compact') return compactParts(block, allBlocks);
    if (resolvedRole === 'group' || block.kind === 'group') return groupParts(block, allBlocks);
    const { esc } = YAH.dom;
    const meta = block.inputMeta || {};
    const title = meta.title || firstLine(block.input, 32) || 'Worker';
    return {
      status: statusBar(block, allBlocks),
      toolbar: '',
      title: `<div class="node-title">${esc(title)}</div>`,
      body: bodyHtml(block, allBlocks),
      merge: '',
      foot: footHtml(block, allBlocks),
    };
  }

  function markup(block, role, allBlocks) {
    const p = parts(block, role, allBlocks);
    return `${p.status}${p.toolbar}${p.title}${p.body}${p.merge || ''}${p.foot}`;
  }

  YAH.nodeCard = { markup, parts, goalParts, chainParts, roleOf, toolbarHtml: nodeToolbar, idleToolbarHtml: idleToolbar, backgroundCard, cleanInline, firstLine };
})();
