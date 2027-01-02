'use strict';

// Middle chain panel: every chain of the active workspace is listed newest
// first. Clicking a chain expands its blocks inline; the expanded chain is the
// active chain for block selection and the resident bottom toolbar.
(function () {
  const TMF = (window.TMF = window.TMF || {});

  const chainPanel = document.getElementById('chain-panel');
  const scrollEl = document.getElementById('chain-scroll');
  const listEl = document.getElementById('chain-list');
  const taskTitleEl = document.getElementById('chain-task-title');
  const chainHeadBtn = null;
  const chainBranchEl = document.getElementById('chain-branch');
  const chainRunDotEl = document.getElementById('chain-run-dot');
  const chainContextEl = document.getElementById('chain-context');
  const chainContextFillEl = document.getElementById('chain-context-fill');
  const chainContextValEl = document.getElementById('chain-context-val');
  const chainPopoverEl = document.getElementById('chain-popover');
  const chainPopoverListEl = document.getElementById('chain-popover-list');
  const reqPopoverEl = document.getElementById('req-popover');
  const reqPopoverListEl = document.getElementById('req-popover-list');
  const reqSearchInput = document.getElementById('req-search-input');
  const reqFilterBtn = document.getElementById('req-filter');
  const reqRailEl = document.getElementById('req-rail');
  const reqTrackEl = document.getElementById('req-track');
  const railPreviewEl = document.getElementById('rail-preview');
  const forkOriginBtn = document.getElementById('chain-fork-origin');
  const forkBoxEl = document.getElementById('chain-fork-box');
  const forkChipEl = document.getElementById('chain-fork-chip');
  const forkInputEl = document.getElementById('chain-fork-input');
  const forkCloseBtn = document.getElementById('chain-fork-close');
  const forkCancelBtn = document.getElementById('chain-fork-cancel');
  const forkCreateBtn = document.getElementById('chain-fork-create');

  const floatingToolbarEl = document.createElement('div');
  floatingToolbarEl.className = 'floating-toolbar';
  floatingToolbarEl.setAttribute('role', 'toolbar');
  floatingToolbarEl.setAttribute('aria-label', 'Node toolbar');
  if (chainPanel) chainPanel.appendChild(floatingToolbarEl);

  let callbacks = {
    onSelect: () => {},
    onOpen: () => {},
    onOpenReport: () => {},
    onOpenWorktree: () => {},
    onBlockControl: () => {},
    onStopBackground: () => {},
    onContextMenu: () => {},
    onClearSelection: () => {},
    onOpenTaskSwitcher: () => {},
    onSwitchTask: () => {},
    onTaskForkPending: () => {},
    onTaskForked: () => {},
    onNewChain: () => {},
    onNewQuestion: () => {},
    onToast: () => {},
    onChainChanged: () => {},
  };

  const selectedChainByConv = new Map();
  const selectedReqByChain = new Map();
  const expandedGroups = new Set();
  let lastConvId = '';
  let lastChainId = '';
  let selectedChainId = '';
  let lastReqId = '';
  let selectedReqId = '';
  let chainPopoverOpen = false;
  let reqPopoverOpen = false;
  let currentChains = [];
  let currentReqs = [];
  let currentChainId = '';
  let currentReqId = '';
  let activeChain = null;
  let railScrub = null;
  let lastChainNotifyKey = '';
  let lastSandboxChainKey = '';
  let lastListScope = '';
  let chainEntryEls = new Map();
  let chainEntrySigs = new Map();
  const chainGroupEls = new Map();
  let chainEmptySig = '';
  let currentTaskTitle = 'Untitled Workspace';
  let popoverSandboxState = { unavailable: false, error: '' };
  let popoverSandboxSeq = 0;
  const scrollByScope = new Map();
  let lastRailSig = '';
  let lastPopoverSig = '';
  let lastBoardProjectId = null;
  let lastForkOriginSig = '';
  let cardHtmlCache = new WeakMap();
  let auxSelectedId = '';
  let floatingToolbarSig = '';
  let forkBlockId = '';
  let forkOrigin = null;
  let flashTimers = new Map();

  function configure(next) {
    callbacks = { ...callbacks, ...(next || {}) };
  }

  function selectedIds() {
    const state = TMF.state.state;
    if (Array.isArray(state.selectedBlockIds) && state.selectedBlockIds.length) return state.selectedBlockIds;
    return state.selectedBlockId ? [state.selectedBlockId] : [];
  }

  function allBlocksOfActive() {
    return TMF.state.state.conversation?.blocks || [];
  }

  function visibleChainBlocks(allBlocks) {
    const byId = new Map((allBlocks || []).map(block => [block.id, block]));
    const isThread = block => !!(TMF.groupUi && TMF.groupUi.isThreadBlock(block));
    const inThreadBranch = block => {
      let cur = block;
      const seen = new Set();
      while (cur && !seen.has(cur.id)) {
        seen.add(cur.id);
        if (isThread(cur)) return true;
        cur = cur.parentBlockId ? byId.get(cur.parentBlockId) : null;
      }
      return false;
    };
    return (allBlocks || [])
      .filter(block => block && !block.archivedAt && block.kind !== 'agent' && block.kind !== 'background' && !inThreadBranch(block))
      .slice()
      .sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0));
  }

  function isQuestionStart(block, byId) {
    if (!block || block.kind !== 'task') return false;
    const meta = block.inputMeta || {};
    if (meta.requirement === true) return true;
    if (meta.optimistic === true || meta.virtual === true) return false;
    const parent = block.parentBlockId ? byId.get(block.parentBlockId) : null;
    return !parent || parent.kind === 'agent';
  }

  function chainBranchOf(root, blocks) {
    const meta = root?.inputMeta || {};
    const fromRoot = String(meta.worktreeBranch || (meta.worktreeId ? `tmf/${meta.worktreeId}` : '')).trim();
    if (fromRoot) return fromRoot;
    const withBranch = (blocks || []).find(block => String(block?.inputMeta?.worktreeBranch || '').trim());
    return String(withBranch?.inputMeta?.worktreeBranch || '').trim();
  }

  function chainStatusOf(blocks) {
    const list = blocks || [];
    if (list.some(block => block.status === 'error')) return 'error';
    if (list.some(block => ['running', 'waiting', 'queued'].includes(block.status) && !block.inputMeta?.pausedAt)) return 'running';
    return 'done';
  }

  // A chain is everything descending from one root Agent node. All
  // requirements (questions) under that root live on the same chain.
  function chainsOf(allBlocks) {
    const list = (allBlocks || []).filter(block => block && !block.archivedAt);
    const byId = new Map(list.map(block => [block.id, block]));
    const visible = visibleChainBlocks(list);
    const groups = new Map();
    for (const block of visible) {
      let cur = block;
      const seen = new Set();
      let root = null;
      let topId = block.id;
      while (cur && !seen.has(cur.id)) {
        seen.add(cur.id);
        topId = cur.id;
        if (cur.kind === 'agent') { root = cur; break; }
        cur = cur.parentBlockId ? byId.get(cur.parentBlockId) : null;
      }
      const id = root ? root.id : topId;
      if (!groups.has(id)) groups.set(id, { id, root, blocks: [] });
      groups.get(id).blocks.push(block);
    }
    let colors = new Map();
    try { colors = TMF.worktreeColors?.assign ? TMF.worktreeColors.assign(list) : new Map(); } catch (_) {}
    const chains = [];
    const seen = new Set();
    const isMainRoot = block => block?.inputMeta?.mainChain === true || block?.inputMeta?.workspaceMain === true;
    const roots = list
      .filter(block => block.kind === 'agent' && (isMainRoot(block) || !block.parentBlockId))
      .sort((a, b) => {
        const am = isMainRoot(a) ? 0 : 1;
        const bm = isMainRoot(b) ? 0 : 1;
        return am - bm || (Number(a.seq) || 0) - (Number(b.seq) || 0);
      });
    for (const root of roots) {
      const entry = groups.get(root.id) || { id: root.id, root, blocks: [] };
      const meta = root.inputMeta || {};
      chains.push({
        id: root.id,
        root,
        branch: chainBranchOf(root, entry.blocks),
        branchColor: colors.get(String(meta.worktreeId || '')) || '',
        status: chainStatusOf(entry.blocks),
        blocks: entry.blocks,
      });
      seen.add(root.id);
    }
    for (const [id, entry] of groups) {
      if (seen.has(id)) continue;
      const root = entry.root || null;
      const meta = root?.inputMeta || {};
      chains.push({
        id,
        root,
        branch: chainBranchOf(root, entry.blocks),
        branchColor: colors.get(String(meta.worktreeId || '')) || '',
        status: chainStatusOf(entry.blocks),
        blocks: entry.blocks,
      });
    }
    let normalIndex = 0;
    for (const chain of chains) {
      const isMain = isMainRoot(chain.root);
      chain.isMain = isMain;
      if (isMain) chain.name = 'Main Chain';
      else {
        normalIndex += 1;
        chain.name = `Chain ${normalIndex}`;
      }
    }
    chains.sort((a, b) => {
      if (a.isMain !== b.isMain) return a.isMain ? -1 : 1;
      const an = Number(String(a.name || '').match(/(\d+)$/)?.[1] || 0);
      const bn = Number(String(b.name || '').match(/(\d+)$/)?.[1] || 0);
      return an - bn || (Number(a.root?.seq) || 0) - (Number(b.root?.seq) || 0);
    });
    return chains;
  }

  // Requirements are the pages inside one chain: each requirement starts at a
  // requirement block and runs until the next requirement starts.
  function requirementsOfChain(chain, allBlocks) {
    const blocks = chain?.blocks || [];
    if (!blocks.length) return [];
    const byId = new Map((allBlocks || []).map(block => [block.id, block]));
    const reqs = [];
    blocks.forEach((block, index) => {
      if (!isQuestionStart(block, byId)) return;
      const nextIndex = blocks.findIndex((item, j) => j > index && isQuestionStart(item, byId));
      const segment = blocks.slice(index, nextIndex > 0 ? nextIndex : blocks.length);
      const meta = block.inputMeta || {};
      const title = String(meta.question || '').trim()
        || TMF.nodeCard.cleanInline(block.input || '')
        || meta.title
        || block.id;
      reqs.push({ id: block.id, title, status: chainStatusOf(segment), blocks: segment });
    });
    if (!reqs.length) {
      const first = blocks[0];
      reqs.push({
        id: first.id,
        title: first.inputMeta?.title || TMF.nodeCard.cleanInline(first.input || '') || 'Current requirement',
        status: chainStatusOf(blocks),
        blocks: blocks.slice(),
      });
    }
    return reqs;
  }

  function requirementForBlock(reqs, allBlocks, blockId) {
    const byId = new Map((allBlocks || []).map(block => [block.id, block]));
    let cur = byId.get(blockId) || null;
    const seen = new Set();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      const req = reqs.find(item => item.id === cur.id || item.blocks.some(block => block.id === cur.id));
      if (req) return req;
      cur = cur.parentBlockId ? byId.get(cur.parentBlockId) : null;
    }
    return null;
  }

  function resolveChainId(chains, chainId) {
    if (!chainId) return '';
    if (chains.some(chain => chain.id === chainId)) return chainId;
    const direct = chains.find(chain => chain.blocks.some(block => block.id === chainId));
    return direct ? direct.id : '';
  }

  function chainForBlock(chains, allBlocks, blockId) {
    const byId = new Map((allBlocks || []).map(block => [block.id, block]));
    let cur = byId.get(blockId) || null;
    const seen = new Set();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      const chain = chains.find(item => item.id === cur.id || item.blocks.some(block => block.id === cur.id));
      if (chain) return chain;
      cur = cur.parentBlockId ? byId.get(cur.parentBlockId) : null;
    }
    return null;
  }

  function formatContextLabel(total) {
    const pct = Math.max(0, (Number(total) || 0) / 1000000 * 100);
    const label = total <= 0
      ? '0%'
      : pct < 0.1
        ? '<0.1%'
        : pct < 10
          ? `${pct.toFixed(1).replace(/\.0$/, '')}%`
          : `${Math.round(pct)}%`;
    const tokens = total >= 1000000 ? `${(total / 1000000).toFixed(total >= 10000000 ? 0 : 1)}M`
      : total >= 1000 ? `${(total / 1000).toFixed(total >= 100000 ? 0 : 1)}k`
        : String(Math.round(total));
    return { label, pct, title: `Context ${tokens} / 1M (${pct.toFixed(1)}%)` };
  }

  function chainContextInfo(chain, allBlocks) {
    let total = 0;
    const chainBlocks = chain?.blocks || [];
    for (let i = chainBlocks.length - 1; i >= 0; i -= 1) {
      const value = Number(chainBlocks[i]?.stats?.contextTokens) || 0;
      if (value > 0) { total = value; break; }
    }
    if (!total) {
      const all = allBlocks || [];
      for (let i = all.length - 1; i >= 0; i -= 1) {
        const value = Number(all[i]?.stats?.contextTokens) || 0;
        if (value > 0) { total = value; break; }
      }
    }
    return formatContextLabel(total);
  }

  function setContextRing(info) {
    const circumference = 2 * Math.PI * 6.5;
    if (!info) {
      if (chainContextValEl) chainContextValEl.textContent = '—';
      if (chainContextFillEl) {
        chainContextFillEl.style.strokeDashoffset = String(circumference);
        chainContextFillEl.style.stroke = '';
      }
      if (chainContextEl) chainContextEl.title = '';
      return;
    }
    if (chainContextValEl) chainContextValEl.textContent = info.label;
    if (chainContextFillEl) {
      const clamped = Math.max(0, Math.min(100, Number(info.pct) || 0));
      chainContextFillEl.style.strokeDashoffset = String(circumference * (1 - clamped / 100));
      chainContextFillEl.style.stroke = clamped >= 85 ? '#c4534a' : clamped >= 70 ? '#c98a52' : '';
    }
    if (chainContextEl) chainContextEl.title = info.title;
  }

  function setHeader(conv, allBlocks, currentChain) {
    if (taskTitleEl) {
      taskTitleEl.textContent = conv ? (conv.title || conv.requirementInput || 'Untitled Workspace') : 'No workspace selected';
    }
    if (!conv) {
      if (forkOriginBtn) { forkOriginBtn.hidden = true; forkOriginBtn.textContent = ''; }
      forkOrigin = null;
      lastForkOriginSig = '';
      return;
    }
    const forked = (allBlocks || []).find(b => b && b.inputMeta?.forkedFrom);
    if (forked && forkOriginBtn) {
      const ff = forked.inputMeta.forkedFrom;
      forkOrigin = ff;
      forkOriginBtn.hidden = false;
      const forkSig = `${ff.conversationId || ''}|${ff.blockId || ''}|${ff.taskTitle || ''}|${ff.blockTitle || ''}`;
      if (forkSig !== lastForkOriginSig) {
        lastForkOriginSig = forkSig;
        forkOriginBtn.innerHTML = `<span class="fork-origin-text">↳ Forked from <b>${TMF.dom.esc(ff.taskTitle || 'Workspace')}</b><span class="fork-origin-block"> · ${TMF.dom.esc(ff.blockTitle || ff.blockId || 'Block')}</span></span>`;
      }
      forkOriginBtn.title = 'Go back to the source workspace and locate the source Block';
    } else if (forkOriginBtn) {
      forkOrigin = null;
      lastForkOriginSig = '';
      forkOriginBtn.hidden = true;
      forkOriginBtn.textContent = '';
    }
  }

  function closeChainMenus() {
    chainPopoverOpen = false;
    reqPopoverOpen = false;
    if (chainPopoverEl) chainPopoverEl.hidden = true;
    if (reqPopoverEl) reqPopoverEl.hidden = true;
    if (reqFilterBtn) reqFilterBtn.classList.remove('on');
    if (chainHeadBtn) {
      chainHeadBtn.classList.remove('open');
      chainHeadBtn.setAttribute('aria-expanded', 'false');
    }
  }

  function closePopovers() {
    closeChainMenus();
    try { TMF.sandbox?.close?.(); } catch (_) {}
  }

  function setChainPopover(open) {
    const next = !!open;
    if (next) {
      try { TMF.sandbox?.close?.(); } catch (_) {}
      reqPopoverOpen = false;
      if (reqPopoverEl) reqPopoverEl.hidden = true;
      if (reqFilterBtn) reqFilterBtn.classList.remove('on');
      renderChainPopover(currentChains, allBlocksOfActive(), currentChainId, currentTaskTitle);
    }
    chainPopoverOpen = next;
    if (chainPopoverEl) chainPopoverEl.hidden = !chainPopoverOpen;
    if (chainHeadBtn) {
      chainHeadBtn.classList.toggle('open', chainPopoverOpen);
      chainHeadBtn.setAttribute('aria-expanded', chainPopoverOpen ? 'true' : 'false');
    }
    if (chainPopoverOpen) refreshPopoverSandbox(currentChains);
  }

  function setReqPopover(open) {
    const next = !!open;
    if (next) {
      try { TMF.sandbox?.close?.(); } catch (_) {}
      chainPopoverOpen = false;
      if (chainPopoverEl) chainPopoverEl.hidden = true;
      if (chainHeadBtn) {
        chainHeadBtn.classList.remove('open');
        chainHeadBtn.setAttribute('aria-expanded', 'false');
      }
      if (reqSearchInput) reqSearchInput.value = '';
      renderReqPopover(currentReqs, currentReqId, '');
    }
    reqPopoverOpen = next;
    if (reqPopoverEl) reqPopoverEl.hidden = !reqPopoverOpen;
    if (reqFilterBtn) reqFilterBtn.classList.toggle('on', reqPopoverOpen);
  }

  function sandboxStateFrom(status) {
    const unavailable = !!status && (status.available === false || !!status.error);
    return {
      unavailable,
      error: unavailable ? `Sandbox unavailable: ${status?.error || 'helper unavailable'}` : '',
    };
  }

  function popoverSandboxOf(chain) {
    try {
      const ctx = TMF.sandbox?.getContext?.();
      const current = TMF.sandbox?.getStatus?.();
      if (ctx?.chainId === chain.id && current) return sandboxStateFrom(current);
    } catch (_) {}
    return popoverSandboxState;
  }

  // Sandbox availability is runtime-wide, so opening the chain popover uses the
  // already loaded status or performs at most one fallback request instead of
  // fanning out one request per chain.
  async function refreshPopoverSandbox(chains) {
    if (!Array.isArray(chains) || !chains.length) return;
    try {
      const current = TMF.sandbox?.getStatus?.();
      if (current) {
        const next = sandboxStateFrom(current);
        const changed = next.unavailable !== popoverSandboxState.unavailable || next.error !== popoverSandboxState.error;
        popoverSandboxState = next;
        if (changed && chainPopoverOpen) {
          lastPopoverSig = '';
          renderChainPopover(currentChains, allBlocksOfActive(), currentChainId, currentTaskTitle);
        }
        return;
      }
    } catch (_) {}
    const api = TMF.api;
    if (!api?.getSandboxStatus) return;
    const seq = ++popoverSandboxSeq;
    try {
      const status = await api.getSandboxStatus({ chainId: currentChainId });
      if (seq !== popoverSandboxSeq) return;
      popoverSandboxState = sandboxStateFrom(status);
    } catch (error) {
      if (seq !== popoverSandboxSeq) return;
      popoverSandboxState = {
        unavailable: true,
        error: `Sandbox unavailable: ${String(error?.message || error || 'Failed to read status')}`,
      };
    }
    if (!chainPopoverOpen) return;
    renderChainPopover(currentChains, allBlocksOfActive(), currentChainId, currentTaskTitle);
  }

  function renderChainPopover(chains, allBlocks, chainId, taskTitle) {
    if (!chainPopoverListEl) return;
    if (!chains.length) {
      if (lastPopoverSig === 'empty') return;
      lastPopoverSig = 'empty';
      chainPopoverListEl.innerHTML = '<div class="chain-popover-empty">No chains yet</div>';
      return;
    }
    const { esc } = TMF.dom;
    const ringSize = 2 * Math.PI * 6.5;
    const html = chains.map(chain => {
      const active = chain.id === chainId;
      const running = chain.status === 'running';
      const title = chain.name || taskTitle || 'Chain';
      const branch = chain.branch || 'Unnamed branch';
      const colorStyle = chain.branchColor ? ` style="color:${esc(chain.branchColor)}"` : '';
      const sandbox = popoverSandboxOf(chain);
      const sandboxLabel = 'Sandbox';
      const context = chainContextInfo(chain, allBlocks);
      const contextPct = Math.max(0, Math.min(100, Number(context.pct) || 0));
      const dashOffset = (ringSize * (1 - contextPct / 100)).toFixed(2);
      const strokeColor = contextPct >= 85 ? '#c4534a' : contextPct >= 70 ? '#c98a52' : '';
      const fillStyle = `stroke-dashoffset:${dashOffset};${strokeColor ? `stroke:${strokeColor};` : ''}`;
      return `<button class="chain-row${active ? ' active' : ''}${running ? ' run' : ''}" type="button" data-chain-id="${esc(chain.id)}">
        <span class="chain-task-title">${esc(title)}</span>
        <span class="chain-sub">
          <span class="sb-trigger${sandbox.unavailable ? ' sb-unavailable' : ''}"${sandbox.error ? ` title="${esc(sandbox.error)}"` : ''}>
            <svg class="sb-shield" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5 5 6.5v5.2c0 4.2 2.8 7.6 7 8.8 4.2-1.2 7-4.6 7-8.8V6.5Z"/><path d="M9 12.2l2.1 2.1 4-4.4"/></svg>
            <span>${esc(sandboxLabel)}</span>
            <i class="sb-dot"></i>
          </span>
          <span class="chain-branch"${colorStyle}>${esc(branch)}</span>
          ${running ? '<i class="chain-run-dot" aria-hidden="true"></i>' : ''}
          <span class="chain-context" title="${esc(context.title)}">
            <svg class="chain-context-ring" viewBox="0 0 18 18" aria-hidden="true">
              <circle class="track" cx="9" cy="9" r="6.5"></circle>
              <circle class="fill" cx="9" cy="9" r="6.5" style="${fillStyle}"></circle>
            </svg>
            <span class="chain-context-val">${esc(context.label)}</span>
          </span>
        </span>
      </button>`;
    }).join('');
    if (html === lastPopoverSig) return;
    lastPopoverSig = html;
    chainPopoverListEl.innerHTML = html;
  }

  function railPositionPct(index) {
    const count = currentReqs.length;
    if (count <= 1) return 50;
    return count > 12
      ? 2 + (index / (count - 1)) * 96
      : 6 + (index / (count - 1)) * 88;
  }

  function hideRailPreview() {
    if (railPreviewEl) railPreviewEl.hidden = true;
    if (reqTrackEl) {
      for (const el of reqTrackEl.querySelectorAll('.rail-tick.hover')) el.classList.remove('hover');
    }
  }

  function showRailPreview(index) {
    const req = currentReqs[index];
    if (!req || !railPreviewEl || !reqTrackEl) return;
    const { esc } = TMF.dom;
    const running = req.status === 'running';
    const label = running ? 'Running' : req.status === 'error' ? 'Failed' : 'Completed';
    railPreviewEl.innerHTML = `<small><i class="${running ? 'run' : ''}"></i>Requirement ${index + 1} / ${currentReqs.length} · ${label}</small><b>${esc(req.title)}</b>`;
    railPreviewEl.hidden = false;
    for (const el of reqTrackEl.querySelectorAll('.rail-tick')) {
      el.classList.toggle('hover', Number(el.dataset.index) === index);
    }
    const railRect = reqRailEl?.getBoundingClientRect();
    const trackRect = reqTrackEl.getBoundingClientRect();
    if (railRect && trackRect) {
      const y = (trackRect.top - railRect.top) + (railPositionPct(index) / 100) * trackRect.height;
      railPreviewEl.style.top = `${Math.max(34, Math.min(railRect.height - 34, y))}px`;
    }
  }

  function railIndexFromEvent(ev) {
    const count = currentReqs.length;
    if (!count || !reqTrackEl) return -1;
    const rect = reqTrackEl.getBoundingClientRect();
    if (!rect.height) return -1;
    const ratio = Math.min(1, Math.max(0, (ev.clientY - rect.top) / rect.height));
    if (count === 1) return 0;
    if (count > 12) return Math.min(count - 1, Math.max(0, Math.round(ratio * (count - 1))));
    const pct = ratio * 100;
    return Math.min(count - 1, Math.max(0, Math.round(((pct - 6) / 88) * (count - 1))));
  }

  function renderReqRail(reqs, reqId) {
    if (!reqTrackEl) return;
    const sig = reqs.map((req, index) => `${req.id}|${req.id === reqId ? '1' : '0'}|${req.status === 'running' ? 'run' : ''}|${index === reqs.length - 1 ? 'last' : ''}`).join(';');
    if (sig === lastRailSig) return;
    lastRailSig = sig;
    hideRailPreview();
    reqTrackEl.classList.toggle('dense', reqs.length > 12);
    if (!reqs.length) {
      reqTrackEl.innerHTML = '';
      return;
    }
    reqTrackEl.innerHTML = reqs.map((req, index) => {
      const active = req.id === reqId;
      const latest = index === reqs.length - 1;
      const running = req.status === 'running';
      return `<span class="rail-tick${active ? ' active' : ''}${latest ? ' latest' : ''}${running ? ' run' : ''}" style="top:${railPositionPct(index).toFixed(2)}%" data-index="${index}"></span>`;
    }).join('');
  }

  function renderReqPopover(reqs, reqId, query) {
    if (!reqPopoverListEl) return;
    const q = String(query || '').trim().toLowerCase();
    const rows = reqs.map((req, index) => ({ req, index }))
      .filter(({ req }) => !q || `${req.title} requirement ${req.id}`.toLowerCase().includes(q));
    if (!rows.length) {
      reqPopoverListEl.innerHTML = '<div class="req-empty">No matching requirements</div>';
      return;
    }
    const { esc } = TMF.dom;
    reqPopoverListEl.innerHTML = rows.map(({ req, index }) => `<button class="req-row${req.id === reqId ? ' active' : ''}" type="button" data-req-id="${esc(req.id)}">
      <span class="idx">${String(index + 1).padStart(2, '0')}</span>
      <span class="txt">${esc(req.title)}</span>
      <i class="sdot${req.status === 'running' ? ' run' : ''}"></i>
    </button>`).join('');
  }

  function cardClass(block, isQ, flashIds) {
    const paused = block.status !== 'done' && !!block.inputMeta?.pausedAt;
    const optimistic = block.inputMeta?.optimistic === true;
    const virtual = block.inputMeta?.virtual === true;
    const role = block.kind === 'group' ? 'group' : block.kind === 'compact' ? 'compact' : 'task';
    return [
      'chain-card',
      `status-${block.status || 'queued'}`,
      `role-${role}`,
      paused ? 'paused' : '',
      optimistic ? 'optimistic' : '',
      virtual ? 'virtual' : '',
      isQ ? 'qcard' : '',
      flashIds?.has(block.id) ? 'flash' : '',
    ].filter(Boolean).join(' ');
  }

  // Selection is intentionally NOT part of the card HTML signature. The list
  // patches only changed cards and syncs `.selected` in place, so a single
  // click never replaces the DOM node under the pointer and double-click
  // reliably reaches the same card.
  function renderCard(block, allBlocks, isQ) {
    const cacheable = !!block && typeof block === 'object' && block.kind !== 'group';
    if (cacheable) {
      const cached = cardHtmlCache.get(block);
      if (cached && cached.isQ === !!isQ) return cached.html;
    }
    const role = block.kind === 'group' ? 'group' : block.kind === 'compact' ? 'compact' : TMF.nodeCard.roleOf(block);
    const parts = TMF.nodeCard.chainParts
      ? TMF.nodeCard.chainParts(block, role, allBlocks, { question: isQ })
      : TMF.nodeCard.goalParts(block, role, allBlocks, { question: isQ });
    const inner = `${parts.status || ''}${parts.title || ''}${parts.body || ''}${parts.merge || ''}${parts.foot || ''}`;
    const draggable = !(block.inputMeta?.optimistic || block.inputMeta?.virtual);
    const cls = cardClass(block, isQ, null);
    const html = `<div class="${cls}" data-block-id="${TMF.dom.esc(block.id)}"${draggable ? ' draggable="true"' : ''}>${inner}</div>`;
    if (cacheable) cardHtmlCache.set(block, { isQ: !!isQ, html });
    return html;
  }

  function renderGroupChildren(group, allBlocks) {
    const threads = (allBlocks || [])
      .filter(item => item && item.kind === 'task' && String(item.inputMeta?.threadGroupId || '') === group.id)
      .sort((a, b) => (Number(a.inputMeta?.threadIndex) || 0) - (Number(b.inputMeta?.threadIndex) || 0) || (Number(a.seq) || 0) - (Number(b.seq) || 0));
    const open = expandedGroups.has(group.id);
    const inner = threads.length
      ? threads.map(thread => renderCard(thread, allBlocks, false)).join('')
      : '<div class="chain-children-empty">No work nodes yet</div>';
    return `<div class="chain-children${open ? ' open' : ''}" data-group-children="${TMF.dom.esc(group.id)}"><div class="chain-children-inner"><div class="chain-children-list">${inner}</div></div></div>`;
  }

  function applyChainSelection(selectedSet) {
    if (!listEl) return;
    for (const el of listEl.querySelectorAll('.chain-card[data-block-id]')) {
      const id = el.dataset.blockId || '';
      el.classList.toggle('selected', !!selectedSet && selectedSet.has(id));
    }
  }

  function applyChainEntries(entries, selectedSet, replaceAll = false) {
    if (!listEl) return;
    if (replaceAll) {
      // Build the whole new chain off-document, then swap it in one operation.
      // This avoids clearing the panel first (no intermediate blank layout).
      const fragment = document.createDocumentFragment();
      const nextEls = new Map();
      const nextSigs = new Map();
      for (const entry of entries) {
        const template = document.createElement('template');
        template.innerHTML = entry.html.trim();
        const next = template.content.firstElementChild;
        if (!next) continue;
        nextEls.set(entry.key, next);
        nextSigs.set(entry.key, entry.html);
        fragment.appendChild(next);
      }
      listEl.replaceChildren(fragment);
      chainEntryEls = nextEls;
      chainEntrySigs = nextSigs;
      applyChainSelection(selectedSet);
      return;
    }
    const seen = new Set();
    let index = 0;
    for (const entry of entries) {
      seen.add(entry.key);
      let el = chainEntryEls.get(entry.key);
      const sig = entry.html;
      if (!el || !el.isConnected || chainEntrySigs.get(entry.key) !== sig) {
        const template = document.createElement('template');
        template.innerHTML = sig.trim();
        const next = template.content.firstElementChild;
        if (!next) continue;
        if (el && el.parentNode === listEl) el.replaceWith(next);
        el = next;
        chainEntryEls.set(entry.key, el);
        chainEntrySigs.set(entry.key, sig);
      }
      const current = listEl.children[index];
      if (current !== el) listEl.insertBefore(el, current || null);
      index += 1;
    }
    for (const [key, el] of [...chainEntryEls.entries()]) {
      if (seen.has(key)) continue;
      el.remove();
      chainEntryEls.delete(key);
      chainEntrySigs.delete(key);
    }
    while (listEl.children.length > index) listEl.lastElementChild.remove();
    applyChainSelection(selectedSet);
  }

  function toggleGroupExpanded(groupId) {
    if (!groupId) return;
    if (expandedGroups.has(groupId)) expandedGroups.delete(groupId);
    else expandedGroups.add(groupId);
    const wrap = listEl?.querySelector(`.chain-children[data-group-children="${CSS.escape(groupId)}"]`);
    if (wrap) wrap.classList.toggle('open', expandedGroups.has(groupId));
  }

  function chainCreatedTs(chain) {
    const root = chain?.root;
    const direct = Number(root?.createdAt) || 0;
    if (direct) return direct;
    const times = (chain?.blocks || []).map(block => Number(block?.createdAt) || 0).filter(Boolean);
    return times.length ? Math.min(...times) : 0;
  }
  function sortChainsNewestFirst(chains) {
    return (Array.isArray(chains) ? chains.slice() : []).sort((a, b) => {
      const at = chainCreatedTs(a);
      const bt = chainCreatedTs(b);
      if (at !== bt) return bt - at;
      const as = Number(a?.root?.seq) || 0;
      const bs = Number(b?.root?.seq) || 0;
      if (as !== bs) return bs - as;
      return String(a?.id || '').localeCompare(String(b?.id || ''));
    });
  }
  function renderChainHeaderHtml(chain, expanded, allBlocks) {
    const { esc } = TMF.dom;
    const context = chainContextInfo(chain, allBlocks);
    const pct = Math.max(0, Math.min(100, Number(context.pct) || 0));
    const dashOffset = (2 * Math.PI * 6.5 * (1 - pct / 100)).toFixed(2);
    const strokeColor = pct >= 85 ? '#c4534a' : pct >= 70 ? '#c98a52' : '';
    const colorStyle = chain.branchColor ? ` style="color:${esc(chain.branchColor)}"` : '';
    const running = chain.status === 'running';
    return `<button class="chain-group-head${expanded ? ' open' : ''}${running ? ' run' : ''}" type="button" data-chain-toggle="${esc(chain.id)}" aria-expanded="${expanded ? 'true' : 'false'}" title="${esc(chain.name || 'Chain')}">` +
      `<span class="chain-group-chevron" aria-hidden="true">›</span>` +
      `<span class="chain-group-main">` +
        `<span class="chain-group-name">${esc(chain.name || 'Chain')}${running ? '<i class="chain-run-dot" aria-hidden="true"></i>' : ''}</span>` +
        `<span class="chain-group-branch"${colorStyle}>${esc(chain.branch || '—')}</span>` +
      `</span>` +
      `<span class="chain-context" title="${esc(context.title)}">` +
        `<svg class="chain-context-ring" viewBox="0 0 18 18" aria-hidden="true"><circle class="track" cx="9" cy="9" r="6.5"></circle><circle class="fill" cx="9" cy="9" r="6.5" style="stroke-dashoffset:${dashOffset};${strokeColor ? `stroke:${strokeColor};` : ''}"></circle></svg>` +
        `<span class="chain-context-val">${esc(context.label)}</span>` +
      `</span>` +
    `</button>`;
  }
  function renderChainBodyHtml(chain, allBlocks, byId) {
    const blocks = chain?.blocks || [];
    if (!blocks.length) return '<div class="chain-empty chain-group-empty">No Blocks in this chain yet</div>';
    let html = '';
    for (const block of blocks) {
      html += renderCard(block, allBlocks, isQuestionStart(block, byId));
      if (block.kind === 'group') html += renderGroupChildren(block, allBlocks);
    }
    return html;
  }
  function replaceChainHeader(entry, html) {
    const old = entry.el.querySelector('.chain-group-head');
    if (!old) return;
    const tpl = document.createElement('template');
    tpl.innerHTML = html.trim();
    const next = tpl.content.firstElementChild;
    if (next) old.replaceWith(next);
  }
  function applyChainGroups(chains, expandedId, allBlocks, byId) {
    if (!listEl) return;
    if (!chains.length) {
      for (const entry of chainGroupEls.values()) entry.el.remove();
      chainGroupEls.clear();
      const html = `<div class="chain-empty">${TMF.state.state.conversation ? 'This workspace has no Blocks yet' : 'Select a workspace from the left sidebar'}</div>`;
      if (chainEmptySig !== html) {
        chainEmptySig = html;
        listEl.innerHTML = html;
      }
      return;
    }
    if (chainEmptySig) {
      chainEmptySig = '';
      for (const child of [...listEl.children]) {
        if (child.classList.contains('chain-empty')) child.remove();
      }
    }
    const keep = new Set();
    let index = 0;
    for (const chain of chains) {
      const expanded = chain.id === expandedId;
      let entry = chainGroupEls.get(chain.id);
      if (!entry) {
        const el = document.createElement('div');
        el.className = 'chain-group';
        el.dataset.chainGroup = chain.id;
        el.innerHTML = '<button class="chain-group-head" type="button"></button><div class="chain-group-body" hidden></div>';
        entry = { el, headHtml: '', bodyHtml: '' };
        chainGroupEls.set(chain.id, entry);
      }
      keep.add(entry.el);
      const headHtml = renderChainHeaderHtml(chain, expanded, allBlocks);
      if (entry.headHtml !== headHtml) {
        entry.headHtml = headHtml;
        replaceChainHeader(entry, headHtml);
      }
      const body = entry.el.querySelector('.chain-group-body');
      if (body) {
        body.hidden = !expanded;
        const bodyHtml = expanded ? renderChainBodyHtml(chain, allBlocks, byId) : '';
        if (entry.bodyHtml !== bodyHtml) {
          entry.bodyHtml = bodyHtml;
          body.innerHTML = bodyHtml;
        }
      }
      entry.el.classList.toggle('expanded', expanded);
      const current = listEl.children[index];
      if (current !== entry.el) listEl.insertBefore(entry.el, current || null);
      index += 1;
    }
    for (const [id, entry] of [...chainGroupEls]) {
      if (keep.has(entry.el)) continue;
      entry.el.remove();
      chainGroupEls.delete(id);
    }
    for (const child of [...listEl.children]) {
      if (!keep.has(child)) child.remove();
    }
    applyChainSelection(new Set(selectedIds()));
  }

  function render(options = {}) {
    const conv = TMF.state.state.conversation;
    const allBlocks = conv?.blocks || [];
    const convId = conv?.id || '';
    const chains = Array.isArray(options.chains) ? options.chains : chainsOf(allBlocks);
    const displayChains = sortChainsNewestFirst(chains);
    const convChanged = convId !== lastConvId;
    const previousChainId = selectedChainId;

    let chainId = '';
    const requested = resolveChainId(displayChains, options.chainId || '');
    if (requested) {
      chainId = requested;
    } else if (convChanged) {
      const stored = selectedChainByConv.has(convId) ? resolveChainId(displayChains, selectedChainByConv.get(convId) || '') : '';
      chainId = stored || displayChains[0]?.id || '';
    } else if (selectedChainId) {
      chainId = resolveChainId(displayChains, selectedChainId) || displayChains[0]?.id || '';
    } else {
      chainId = '';
    }
    selectedChainId = chainId;
    if (convId) selectedChainByConv.set(convId, chainId);
    lastChainId = displayChains[0]?.id || '';

    const currentChain = chainId ? (displayChains.find(chain => chain.id === chainId) || null) : null;
    const chainChanged = convChanged || chainId !== previousChainId;
    const reqs = Array.isArray(options.reqs) ? options.reqs : (currentChain ? requirementsOfChain(currentChain, allBlocks) : []);
    const reqKey = `${convId}:${chainId}`;
    const previousReqId = selectedReqId;
    const previousLastReqId = lastReqId;
    const newLastReqId = reqs[reqs.length - 1]?.id || '';
    let reqId = '';
    if (options.reqId && reqs.some(req => req.id === options.reqId)) {
      reqId = options.reqId;
    } else if (chainChanged) {
      reqId = newLastReqId;
    } else {
      const storedReq = reqs.some(req => req.id === (selectedReqByChain.get(reqKey) || selectedReqId))
        ? (selectedReqByChain.get(reqKey) || selectedReqId)
        : '';
      if (storedReq) {
        reqId = storedReq;
        if (previousLastReqId && newLastReqId && newLastReqId !== previousLastReqId && storedReq === previousLastReqId) {
          reqId = newLastReqId;
        }
      } else {
        reqId = newLastReqId;
      }
    }
    selectedReqId = reqId;
    if (convId) selectedReqByChain.set(reqKey, reqId);
    lastReqId = newLastReqId;

    if (convChanged) closePopovers();
    if (chainChanged && !options.preserveGroups) expandedGroups.clear();

    currentChains = displayChains;
    currentChainId = chainId;
    currentReqs = reqs;
    currentReqId = reqId;
    activeChain = currentChain;

    setHeader(conv, allBlocks, currentChain);
    const chainNotifyKey = `${convId}|${chainId}|${currentChain?.branch || ''}|${currentChain?.status || ''}`;
    if (chainNotifyKey !== lastChainNotifyKey) {
      lastChainNotifyKey = chainNotifyKey;
      callbacks.onChainChanged?.(currentChain);
    }
    const sandboxChainKey = `${convId}|${chainId}`;
    if (sandboxChainKey !== lastSandboxChainKey) {
      lastSandboxChainKey = sandboxChainKey;
      document.dispatchEvent(new CustomEvent('tmf:chain-changed', {
        detail: { chain: currentChain, conversation: conv },
      }));
    }
    currentTaskTitle = conv ? (conv.title || conv.requirementInput || 'Untitled Workspace') : 'Untitled Workspace';

    const byId = new Map(allBlocks.map(block => [block.id, block]));
    const previousScroll = scrollEl ? scrollEl.scrollTop : 0;
    applyChainGroups(displayChains, chainId, allBlocks, byId);
    lastConvId = convId;
    if (scrollEl) {
      if (convChanged) scrollEl.scrollTop = 0;
      else scrollEl.scrollTop = previousScroll;
    }

    updateFloatingToolbar();
    // The design browser is project-scoped: sync it only when the active
    // workspace's project changes, never on every chain/card repaint.
    const boardProjectId = conv?.projectId || '';
    if (boardProjectId !== lastBoardProjectId) {
      lastBoardProjectId = boardProjectId;
      try { TMF.designBrowser?.render?.(); } catch (_) {}
    }
  }

  function replaceChainEntry(key, html) {
    const el = chainEntryEls.get(key);
    if (!el || !el.isConnected || chainEntrySigs.get(key) === html) return false;
    const template = document.createElement('template');
    template.innerHTML = html.trim();
    const next = template.content.firstElementChild;
    if (!next) return false;
    el.replaceWith(next);
    chainEntryEls.set(key, next);
    chainEntrySigs.set(key, html);
    return true;
  }

  function invalidateBlockCache(blockId) {
    const block = (TMF.state.state.conversation?.blocks || []).find(item => item.id === blockId);
    if (block) cardHtmlCache.delete(block);
  }

  // Streaming update: refresh the affected chain header and, when expanded,
  // repaint that chain's inline block list.
  function updateStreamBlock(blockId) {
    const conv = TMF.state.state.conversation;
    const allBlocks = conv?.blocks || [];
    const block = allBlocks.find(item => item.id === blockId);
    if (!block) return false;
    cardHtmlCache.delete(block);
    const chains = chainsOf(allBlocks);
    const chain = chainForBlock(chains, allBlocks, blockId);
    if (!chain) return false;
    const entry = chainGroupEls.get(chain.id);
    if (!entry) return false;
    const byId = new Map(allBlocks.map(item => [item.id, item]));
    const headHtml = renderChainHeaderHtml(chain, chain.id === selectedChainId, allBlocks);
    if (entry.headHtml !== headHtml) {
      entry.headHtml = headHtml;
      replaceChainHeader(entry, headHtml);
    }
    if (chain.id === selectedChainId) {
      const body = entry.el.querySelector('.chain-group-body');
      const bodyHtml = renderChainBodyHtml(chain, allBlocks, byId);
      if (body && entry.bodyHtml !== bodyHtml) {
        entry.bodyHtml = bodyHtml;
        body.innerHTML = bodyHtml;
      }
    }
    applyChainSelection(new Set(selectedIds()));
    setHeader(conv, allBlocks, activeChain);
    updateFloatingToolbar();
    return true;
  }

  function selectChain(chainId, { keepSelection = false, reqId = '' } = {}) {
    if (!chainId) return false;
    const conv = TMF.state.state.conversation;
    const convId = conv?.id || '';
    if (!convId) return false;
    const chains = chainsOf(conv.blocks || []);
    const resolved = resolveChainId(chains, chainId);
    if (!resolved) return false;
    const chain = chains.find(item => item.id === resolved) || null;
    const reqs = requirementsOfChain(chain, conv.blocks || []);
    let targetReqId = reqId && reqs.some(req => req.id === reqId) ? reqId : '';
    if (!targetReqId) {
      const req = requirementForBlock(reqs, conv.blocks || [], chainId);
      if (req) targetReqId = req.id;
    }
    if (!keepSelection) TMF.state.clearSelection();
    selectedChainByConv.set(convId, resolved);
    selectedChainId = resolved;
    if (targetReqId) {
      selectedReqByChain.set(`${convId}:${resolved}`, targetReqId);
      selectedReqId = targetReqId;
    }
    render({ chainId: resolved, reqId: targetReqId, chains, reqs });
    return true;
  }

  function selectReq(reqId) {
    if (!reqId) return false;
    const convId = TMF.state.state.conversation?.id || '';
    TMF.state.clearSelection();
    if (convId) selectedReqByChain.set(`${convId}:${selectedChainId}`, reqId);
    selectedReqId = reqId;
    render({ reqId });
    return true;
  }



  /* ---------------- selection / toolbar ---------------- */
  function clearAuxSelection() {
    auxSelectedId = '';
  }
  function setThreadSelection(blockId) {
    auxSelectedId = blockId || '';
    updateFloatingToolbar();
  }
  function floatingNodeToolbar(block) {
    if (!block || !TMF.nodeCard?.toolbarHtml) return '';
    if (block.inputMeta?.optimistic || block.inputMeta?.virtual) return '';
    return TMF.nodeCard.toolbarHtml(block) || '';
  }
  function updateFloatingToolbar() {
    const state = TMF.state.state;
    const blocks = state.conversation?.blocks || [];
    let target = null;
    if (auxSelectedId) target = blocks.find(block => block.id === auxSelectedId) || null;
    if (!target) {
      const ids = selectedIds();
      const id = state.selectedBlockId || ids[ids.length - 1] || '';
      if (id) target = blocks.find(block => block.id === id) || null;
    }
    const html = target ? floatingNodeToolbar(target) : '';
    if (!target || !html) {
      // Resident toolbar: keep the bar docked at the bottom even without a
      // selected node, showing its actions in a disabled idle state.
      delete floatingToolbarEl.dataset.blockId;
      if (floatingToolbarSig !== 'idle') {
        floatingToolbarSig = 'idle';
        floatingToolbarEl.innerHTML = TMF.nodeCard?.idleToolbarHtml ? TMF.nodeCard.idleToolbarHtml() : '';
      }
      floatingToolbarEl.classList.add('active', 'idle');
      return;
    }
    floatingToolbarEl.classList.remove('idle');
    floatingToolbarEl.dataset.blockId = target.id;
    const sig = `${target.id}|${html}`;
    if (sig !== floatingToolbarSig) {
      floatingToolbarSig = sig;
      floatingToolbarEl.innerHTML = html;
    }
    floatingToolbarEl.classList.add('active');
  }
  floatingToolbarEl.addEventListener('pointerdown', ev => ev.stopPropagation());
  floatingToolbarEl.addEventListener('mousedown', ev => ev.stopPropagation());
  floatingToolbarEl.addEventListener('wheel', ev => ev.stopPropagation(), { passive: true });
  floatingToolbarEl.addEventListener('click', ev => {
    ev.stopPropagation();
    const btn = ev.target.closest?.('[data-new-chain],[data-block-control],[data-open-worktree],[data-open-report],[data-open-block],[data-expand-group],[data-stop-background]');
    if (!btn) return;
    ev.preventDefault();
    const ownerId = floatingToolbarEl.dataset.blockId || '';
    if (btn.hasAttribute('data-new-chain')) callbacks.onNewChain?.();
    else if (btn.dataset.stopBackground) callbacks.onStopBackground?.(btn.dataset.stopBackground);
    else if (btn.dataset.expandGroup) TMF.groupUi?.toggle?.(btn.dataset.expandGroup);
    else if (btn.dataset.blockControl === 'fork') openFork(ownerId);
    else if (btn.dataset.blockControl) callbacks.onBlockControl(ownerId, btn.dataset.blockControl);
    else if (btn.dataset.openWorktree) callbacks.onOpenWorktree(btn.dataset.openWorktree || ownerId);
    else if (btn.dataset.openReport) callbacks.onOpenReport(btn.dataset.openReport || ownerId);
    else if (btn.dataset.openBlock) callbacks.onOpen(btn.dataset.openBlock || ownerId);
  });

  /* ---------------- fork composer ---------------- */
  function activeTailId() {
    const blocks = activeChain?.blocks || [];
    for (let i = blocks.length - 1; i >= 0; i -= 1) {
      const block = blocks[i];
      if (block && block.inputMeta?.optimistic !== true && block.inputMeta?.virtual !== true) return block.id;
    }
    return activeChain?.id || '';
  }
  function forkSourceId(blockId) {
    const blocks = allBlocksOfActive();
    const selected = blockId ? (blocks.find(item => item.id === blockId) || TMF.state.blockById(blockId)) : null;
    if (selected && selected.kind !== 'agent' && selected.kind !== 'background') return selected.id;
    const tailId = activeTailId();
    if (tailId) return tailId;
    const visible = visibleChainBlocks(blocks);
    return visible[visible.length - 1]?.id || '';
  }
  function openFork(blockId) {
    if (!forkBoxEl || !forkChipEl || !forkInputEl) return;
    const sourceId = forkSourceId(blockId);
    const block = sourceId ? (allBlocksOfActive().find(item => item.id === sourceId) || TMF.state.blockById(sourceId)) : null;
    if (!block || block.kind === 'agent' || block.kind === 'background') {
      callbacks.onToast?.('No node available to fork', 'error');
      return;
    }
    forkBlockId = block.id;
    const branch = block.inputMeta?.worktreeBranch || '';
    forkChipEl.textContent = `Source: ${TMF.nodeCard.cleanInline(block.inputMeta?.question || block.inputMeta?.title || block.input || '') || block.id}${branch ? ` · ${branch}` : ''}`;
    forkInputEl.value = '';
    forkBoxEl.hidden = false;
    setTimeout(() => forkInputEl.focus(), 20);
  }
  function closeFork() {
    forkBlockId = '';
    if (forkBoxEl) forkBoxEl.hidden = true;
  }
  async function submitFork() {
    const text = String(forkInputEl.value || '').trim();
    if (!text) { forkInputEl.focus(); return; }
    if (!forkBlockId) return;
    forkCreateBtn.disabled = true;
    callbacks.onTaskForkPending?.(true);
    try {
      const res = await TMF.api.forkBlock(forkBlockId, text);
      closeFork();
      callbacks.onTaskForked?.(res);
    } catch (error) {
      callbacks.onToast?.(error.message || 'Failed to create forked workspace', 'error');
    } finally {
      forkCreateBtn.disabled = false;
      callbacks.onTaskForkPending?.(false);
    }
  }
  forkCloseBtn?.addEventListener('click', closeFork);
  forkCancelBtn?.addEventListener('click', closeFork);
  forkCreateBtn?.addEventListener('click', submitFork);
  forkInputEl?.addEventListener('keydown', ev => {
    if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); submitFork(); }
    else if (ev.key === 'Escape') { ev.preventDefault(); closeFork(); }
  });

  /* ---------------- chain events ---------------- */
  listEl.addEventListener('click', ev => {
    const head = ev.target.closest('.chain-group-head');
    if (head) {
      ev.preventDefault();
      ev.stopPropagation();
      const id = head.dataset.chainToggle || '';
      if (!id) return;
      if (id === selectedChainId) {
        const convId = TMF.state.state.conversation?.id || '';
        selectedChainId = '';
        if (convId) selectedChainByConv.set(convId, '');
        try { TMF.state.clearSelection(); } catch (_) {}
        callbacks.onClearSelection?.();
        render({ preserveGroups: true });
      } else {
        selectChain(id);
      }
      return;
    }
    const card = ev.target.closest('.chain-card');
    if (!card) {
      if (ev.target === listEl || ev.target === scrollEl) callbacks.onClearSelection?.();
      return;
    }
    const blockId = card.dataset.blockId;
    const block = allBlocksOfActive().find(item => item.id === blockId);
    if (block?.kind === 'group') {
      ev.preventDefault();
      ev.stopPropagation();
      TMF.state.setSelection([blockId], blockId);
      for (const el of listEl.querySelectorAll('.chain-card.selected')) el.classList.remove('selected');
      card.classList.add('selected');
      clearAuxSelection();
      updateFloatingToolbar();
      toggleGroupExpanded(blockId);
      return;
    }
    if (ev.target.closest('[data-redispatch]')) {
      ev.preventDefault();
      ev.stopPropagation();
      callbacks.onBlockControl?.(blockId, 'redispatch');
      return;
    }
    if (ev.target.closest('button')) return;
    ev.stopPropagation();
    clearAuxSelection();
    callbacks.onSelect(blockId, { additive: ev.ctrlKey || ev.metaKey || ev.shiftKey });
  });
  listEl.addEventListener('dblclick', ev => {
    const card = ev.target.closest('.chain-card');
    if (!card || ev.target.closest('button')) return;
    ev.preventDefault();
    ev.stopPropagation();
    const blockId = card.dataset.blockId || '';
    if (blockId) callbacks.onOpen?.(blockId);
  });
  listEl.addEventListener('contextmenu', ev => {
    const card = ev.target.closest('.chain-card');
    if (!card) return;
    ev.preventDefault();
    ev.stopPropagation();
    callbacks.onContextMenu?.(card.dataset.blockId, ev.clientX, ev.clientY);
  });
  listEl.addEventListener('dragstart', ev => {
    const card = ev.target.closest('.chain-card');
    if (!card || card.getAttribute('draggable') !== 'true') return;
    const block = allBlocksOfActive().find(item => item.id === card.dataset.blockId);
    if (!block) return;
    ev.dataTransfer.effectAllowed = 'copy';
    const payload = JSON.stringify({ blockId: block.id, conversationId: block.conversationId || TMF.state.state.conversation?.id || '' });
    ev.dataTransfer.setData('text/plain', payload);
    ev.dataTransfer.setData('application/x-tmf-block', payload);
    card.classList.add('dragging');
  });
  listEl.addEventListener('dragend', ev => {
    const card = ev.target.closest('.chain-card');
    if (card) card.classList.remove('dragging');
  });
  chainHeadBtn?.addEventListener('click', ev => {
    if (ev.target.closest?.('#sb-trigger')) return;
    ev.stopPropagation();
    try { TMF.sandbox?.close?.(); } catch (_) {}
    setChainPopover(!chainPopoverOpen);
  });
  function cycleChain(direction) {
    const chains = currentChains.length ? currentChains : chainsOf(allBlocksOfActive());
    if (chains.length < 2) return false;
    const currentId = currentChainId || selectedChainId;
    const index = chains.findIndex(chain => chain.id === currentId);
    const step = direction < 0 ? -1 : 1;
    const nextIndex = index < 0 ? 0 : (index + step + chains.length) % chains.length;
    const next = chains[nextIndex];
    if (!next || next.id === currentId) return false;
    return selectChain(next.id);
  }
  let chainWheelAccum = 0;
  let chainWheelResetTimer = 0;
  let chainWheelSwitchAt = 0;
  chainHeadBtn?.addEventListener('wheel', ev => {
    if (ev.ctrlKey) return;
    const raw = Number(ev.deltaY) || 0;
    if (!raw) return;
    ev.preventDefault();
    ev.stopPropagation();
    const unit = ev.deltaMode === 1 ? 16 : ev.deltaMode === 2 ? window.innerHeight : 1;
    const now = performance.now();
    chainWheelAccum += raw * unit;
    clearTimeout(chainWheelResetTimer);
    chainWheelResetTimer = setTimeout(() => { chainWheelAccum = 0; }, 160);
    if (Math.abs(chainWheelAccum) < 30) return;
    if (now - chainWheelSwitchAt < 120) return;
    const direction = chainWheelAccum > 0 ? 1 : -1;
    chainWheelAccum = 0;
    chainWheelSwitchAt = now;
    cycleChain(direction);
  }, { passive: false });
  chainHeadBtn?.addEventListener('keydown', ev => {
    if (ev.target !== chainHeadBtn) return;
    if (ev.key !== 'Enter' && ev.key !== ' ') return;
    ev.preventDefault();
    ev.stopPropagation();
    try { TMF.sandbox?.close?.(); } catch (_) {}
    setChainPopover(!chainPopoverOpen);
  });
  reqFilterBtn?.addEventListener('click', ev => {
    ev.stopPropagation();
    setReqPopover(!reqPopoverOpen);
  });
  chainPopoverListEl?.addEventListener('click', ev => {
    const row = ev.target.closest('[data-chain-id]');
    if (!row) return;
    ev.stopPropagation();
    setChainPopover(false);
    selectChain(row.dataset.chainId);
  });
  reqPopoverListEl?.addEventListener('click', ev => {
    const row = ev.target.closest('[data-req-id]');
    if (!row) return;
    ev.stopPropagation();
    setReqPopover(false);
    selectReq(row.dataset.reqId);
  });
  reqSearchInput?.addEventListener('input', () => renderReqPopover(currentReqs, currentReqId, reqSearchInput.value || ''));
  reqTrackEl?.addEventListener('pointermove', ev => {
    if (railScrub && ev.pointerId !== railScrub.pointerId) return;
    const index = railIndexFromEvent(ev);
    if (index < 0) return;
    if (railScrub) railScrub.index = index;
    showRailPreview(index);
  });
  reqTrackEl?.addEventListener('pointerleave', () => {
    if (!railScrub) hideRailPreview();
  });
  reqTrackEl?.addEventListener('pointerdown', ev => {
    if (ev.button !== 0) return;
    const index = railIndexFromEvent(ev);
    if (index < 0) return;
    ev.preventDefault();
    ev.stopPropagation();
    railScrub = { pointerId: ev.pointerId, index };
    try { reqTrackEl.setPointerCapture(ev.pointerId); } catch (_) {}
    showRailPreview(index);
  });
  function endRailScrub(ev, commit) {
    if (!railScrub) return;
    const scrub = railScrub;
    railScrub = null;
    try { reqTrackEl.releasePointerCapture(ev.pointerId); } catch (_) {}
    hideRailPreview();
    if (!commit) return;
    const index = ev ? railIndexFromEvent(ev) : scrub.index;
    const req = currentReqs[index >= 0 ? index : scrub.index];
    if (req) {
      closePopovers();
      selectReq(req.id);
    }
  }
  reqTrackEl?.addEventListener('pointerup', ev => {
    if (!railScrub || ev.pointerId !== railScrub.pointerId) return;
    ev.stopPropagation();
    endRailScrub(ev, true);
  });
  reqTrackEl?.addEventListener('pointercancel', ev => {
    if (!railScrub || ev.pointerId !== railScrub.pointerId) return;
    endRailScrub(ev, false);
  });
  reqTrackEl?.addEventListener('click', ev => ev.stopPropagation());
  document.addEventListener('click', ev => {
    if (!chainPopoverOpen && !reqPopoverOpen) return;
    if (ev.target.closest?.('#chain-popover') || ev.target.closest?.('#req-popover') || ev.target.closest?.('#chain-head') || ev.target.closest?.('#req-filter')) return;
    closePopovers();
  });
  document.addEventListener('keydown', ev => {
    if (ev.key !== 'Escape') return;
    if (chainPopoverOpen || reqPopoverOpen) {
      ev.preventDefault();
      closePopovers();
    }
  });
  forkOriginBtn?.addEventListener('click', () => {
    if (!forkOrigin) return;
    callbacks.onSwitchTask?.(forkOrigin.conversationId, forkOrigin.blockId);
  });

  /* ---------------- public navigation helpers ---------------- */
  function scrollCardIntoView(card, center) {
    if (!card || !scrollEl) return;
    const cardRect = card.getBoundingClientRect();
    const boxRect = scrollEl.getBoundingClientRect();
    if (center) {
      const delta = (cardRect.top - boxRect.top) - (boxRect.height - cardRect.height) / 2;
      scrollEl.scrollTop += delta;
      return;
    }
    if (cardRect.top < boxRect.top) scrollEl.scrollTop -= (boxRect.top - cardRect.top) + 12;
    else if (cardRect.bottom > boxRect.bottom) scrollEl.scrollTop += (cardRect.bottom - boxRect.bottom) + 12;
  }
  function highlightBlock(blockId, { scroll = true, center = false } = {}) {
    if (!blockId) return false;
    const conv = TMF.state.state.conversation;
    const allBlocks = conv?.blocks || [];
    const block = allBlocks.find(item => item.id === blockId);
    if (!block) return false;
    const chains = chainsOf(allBlocks);
    const owner = chainForBlock(chains, allBlocks, blockId);
    if (!owner) return false;
    const reqs = requirementsOfChain(owner, allBlocks);
    const req = requirementForBlock(reqs, allBlocks, blockId);
    const reqId = req?.id || '';
    const groupId = block.kind === 'task' && block.inputMeta?.threadGroupId ? String(block.inputMeta.threadGroupId) : '';
    if (owner.id !== selectedChainId || (reqId && reqId !== selectedReqId) || (groupId && !expandedGroups.has(groupId))) {
      if (groupId) expandedGroups.add(groupId);
      selectedChainByConv.set(conv.id, owner.id);
      selectedChainId = owner.id;
      if (reqId) {
        selectedReqByChain.set(`${conv.id}:${owner.id}`, reqId);
        selectedReqId = reqId;
      }
      render({ chainId: owner.id, reqId, keepScroll: true, preserveGroups: true, chains, reqs });
    }
    const card = listEl?.querySelector(`.chain-card[data-block-id="${CSS.escape(blockId)}"]`);
    if (!card) return false;
    // Scroll only the chain list; scrollIntoView would also scroll the
    // overflow-hidden workspace because the closed question drawer extends
    // below it.
    if (scroll) scrollCardIntoView(card, center);
    card.classList.remove('flash');
    void card.offsetWidth;
    card.classList.add('flash');
    const prev = flashTimers.get(blockId);
    if (prev) clearTimeout(prev);
    flashTimers.set(blockId, setTimeout(() => {
      flashTimers.delete(blockId);
      card.classList.remove('flash');
    }, 1400));
    return true;
  }
  function focusBlock(blockId) {
    return highlightBlock(blockId, { scroll: true, center: true });
  }
  function openBlockFor(blockId) {
    if (!blockId) return false;
    callbacks.onOpen?.(blockId);
    return true;
  }
  function openReportFor(blockId) {
    if (!blockId) return false;
    const block = (TMF.state.state.conversation?.blocks || []).find(item => item.id === blockId);
    if (!block || block.kind !== 'task' || !String(block.result || '').trim()) return false;
    callbacks.onOpenReport(blockId);
    return true;
  }

  /* ---------------- middle column width resizer ---------------- */
  const chainResizerEl = document.getElementById('chain-resizer');
  const CHAIN_MIN = 280;
  const CHAIN_MAX = 640;
  const CHAIN_DEFAULT = 356;
  let chainWidth = CHAIN_DEFAULT;
  let chainResizeRaf = 0;

  function maxChainWidth() {
    const workspace = document.getElementById('canvas-wrap');
    const total = workspace?.clientWidth || window.innerWidth;
    return Math.max(CHAIN_MIN, Math.min(CHAIN_MAX, Math.round(total - 320)));
  }

  function applyChainWidth(raw) {
    const value = Number(raw);
    const width = Math.max(CHAIN_MIN, Math.min(maxChainWidth(), Math.round(Number.isFinite(value) && value > 0 ? value : CHAIN_DEFAULT)));
    chainWidth = width;
    document.documentElement.style.setProperty('--chain-w', `${width}px`);
    return width;
  }

  function notifyChainResize() {
    cancelAnimationFrame(chainResizeRaf);
    chainResizeRaf = requestAnimationFrame(() => window.dispatchEvent(new Event('resize')));
  }

  function initChainResizer() {
    let saved = CHAIN_DEFAULT;
    try {
      const raw = Number(localStorage.getItem('tmf.chainWidth'));
      if (Number.isFinite(raw) && raw > 0) saved = raw;
    } catch (_) {}
    applyChainWidth(saved);
    if (!chainResizerEl) return;
    let drag = null;
    chainResizerEl.addEventListener('pointerdown', ev => {
      if (ev.button !== 0) return;
      ev.preventDefault();
      ev.stopPropagation();
      drag = {
        pointerId: ev.pointerId,
        startX: ev.clientX,
        startWidth: chainPanel ? chainPanel.getBoundingClientRect().width : chainWidth,
      };
      document.body.classList.add('chain-resizing');
      try { chainResizerEl.setPointerCapture(ev.pointerId); } catch (_) {}
    });
    chainResizerEl.addEventListener('pointermove', ev => {
      if (!drag || ev.pointerId !== drag.pointerId) return;
      applyChainWidth(drag.startWidth + (ev.clientX - drag.startX));
      notifyChainResize();
    });
    const endResize = ev => {
      if (!drag || (ev && ev.pointerId !== undefined && ev.pointerId !== drag.pointerId)) return;
      drag = null;
      document.body.classList.remove('chain-resizing');
      try { chainResizerEl.releasePointerCapture(ev.pointerId); } catch (_) {}
      try { localStorage.setItem('tmf.chainWidth', String(chainWidth)); } catch (_) {}
      notifyChainResize();
    };
    chainResizerEl.addEventListener('pointerup', endResize);
    chainResizerEl.addEventListener('pointercancel', endResize);
    chainResizerEl.addEventListener('dblclick', () => {
      applyChainWidth(CHAIN_DEFAULT);
      try { localStorage.setItem('tmf.chainWidth', String(chainWidth)); } catch (_) {}
      notifyChainResize();
    });
    window.addEventListener('resize', () => { applyChainWidth(chainWidth); });
  }
  initChainResizer();

  // Compatibility API used by app.js / group-ui.js / space composer.
  function renderStatusPill() {}
  function resetView() {}
  function refit() {}
  function applyTransform() {}
  function getView() { return {}; }
  function restoreView() { return true; }
  function releaseStackSheet() {}

  TMF.canvas = {
    configure,
    render,
    updateStreamBlock,
    invalidateBlock: invalidateBlockCache,
    renderStatusPill,
    resetView,
    refit,
    highlightBlock,
    applyTransform,
    getView,
    restoreView,
    focusBlock,
    releaseStackSheet,
    setThreadSelection,
    refreshFloatingToolbar: updateFloatingToolbar,
    openBlock: openBlockFor,
    openReport: openReportFor,
    openFork,
    selectChain,
    closeChainMenus,
    getActiveChainRootId: () => activeChain?.id || '',
    getActiveChainBranch: () => activeChain?.branch || '',
    getActiveChainTailId: () => {
      const blocks = activeChain?.blocks || [];
      for (let i = blocks.length - 1; i >= 0; i -= 1) {
        const block = blocks[i];
        if (block && block.inputMeta?.optimistic !== true && block.inputMeta?.virtual !== true) return block.id;
      }
      return activeChain?.id || '';
    },
  };
})();
