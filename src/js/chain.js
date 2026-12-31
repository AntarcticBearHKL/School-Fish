'use strict';

// Middle task-chain panel: one active task's O -> W -> O -> W -> O blocks as a
// flat linear list (no goal frames, no connector lines). Block cards are still
// the basic units: select, drag to the project board, fork, and double-click
// to open the original Block detail/report window.
(function () {
  const YAH = (window.YAH = window.YAH || {});

  const chainPanel = document.getElementById('chain-panel');
  const scrollEl = document.getElementById('chain-scroll');
  const listEl = document.getElementById('chain-list');
  const taskTitleEl = document.getElementById('chain-task-title');
  const chainHeadBtn = document.getElementById('chain-head');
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
  const boardPanelEl = document.getElementById('board-panel');

  const floatingToolbarEl = document.createElement('div');
  floatingToolbarEl.className = 'floating-toolbar';
  floatingToolbarEl.setAttribute('role', 'toolbar');
  floatingToolbarEl.setAttribute('aria-label', '节点工具条');
  if (chainPanel) chainPanel.appendChild(floatingToolbarEl);

  const backgroundDockEl = document.createElement('div');
  backgroundDockEl.className = 'background-dock';
  backgroundDockEl.setAttribute('role', 'region');
  backgroundDockEl.setAttribute('aria-label', '后台服务');
  if (boardPanelEl) boardPanelEl.appendChild(backgroundDockEl);

  const BG_CARD_HEIGHT = 180;
  const BG_STACK_STEP = 58;
  const BG_CHEVRON_UP = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 14l6-6 6 6"/></svg>';
  const BG_CHEVRON_DOWN = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 10l6 6 6-6"/></svg>';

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
  let currentTaskTitle = '未命名工作区';
  let popoverSandboxCache = new Map();
  let popoverSandboxSeq = 0;
  let auxSelectedId = '';
  let floatingToolbarSig = '';
  let backgroundDockSig = '';
  let backgroundDockCollapsed = false;
  let backgroundDockItems = [];
  let backgroundDockSelected = new Set();
  let backgroundDrag = null;
  let forkBlockId = '';
  let forkOrigin = null;
  let flashTimers = new Map();

  function configure(next) {
    callbacks = { ...callbacks, ...(next || {}) };
  }

  function selectedIds() {
    const state = YAH.state.state;
    if (Array.isArray(state.selectedBlockIds) && state.selectedBlockIds.length) return state.selectedBlockIds;
    return state.selectedBlockId ? [state.selectedBlockId] : [];
  }

  function allBlocksOfActive() {
    return YAH.state.state.conversation?.blocks || [];
  }

  function visibleChainBlocks(allBlocks) {
    const byId = new Map((allBlocks || []).map(block => [block.id, block]));
    const isThread = block => !!(YAH.groupUi && YAH.groupUi.isThreadBlock(block));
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
    const fromRoot = String(meta.worktreeBranch || (meta.worktreeId ? `yah/${meta.worktreeId}` : '')).trim();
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
    try { colors = YAH.worktreeColors?.assign ? YAH.worktreeColors.assign(list) : new Map(); } catch (_) {}
    const chains = [];
    const seen = new Set();
    const roots = list
      .filter(block => block.kind === 'agent' && !block.parentBlockId)
      .sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0));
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
        || YAH.nodeCard.cleanInline(block.input || '')
        || meta.title
        || block.id;
      reqs.push({ id: block.id, title, status: chainStatusOf(segment), blocks: segment });
    });
    if (!reqs.length) {
      const first = blocks[0];
      reqs.push({
        id: first.id,
        title: first.inputMeta?.title || YAH.nodeCard.cleanInline(first.input || '') || '当前需求',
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
    return { label, pct, title: `上下文 ${tokens} / 1M（${pct.toFixed(1)}%）` };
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
    if (taskTitleEl) taskTitleEl.textContent = conv ? (conv.title || conv.requirementInput || '未命名工作区') : '未选择工作区';
    if (chainBranchEl) {
      chainBranchEl.textContent = currentChain ? (currentChain.branch || '—') : '—';
      chainBranchEl.style.color = currentChain?.branchColor || '';
    }
    if (chainRunDotEl) chainRunDotEl.hidden = !(currentChain && currentChain.status === 'running');
    if (chainContextEl) setContextRing(conv ? chainContextInfo(currentChain, allBlocks) : null);
    if (!conv) {
      if (forkOriginBtn) { forkOriginBtn.hidden = true; forkOriginBtn.textContent = ''; }
      forkOrigin = null;
      return;
    }
    const forked = (allBlocks || []).find(b => b && b.inputMeta?.forkedFrom);
    if (forked && forkOriginBtn) {
      const ff = forked.inputMeta.forkedFrom;
      forkOrigin = ff;
      forkOriginBtn.hidden = false;
      forkOriginBtn.innerHTML = `<span class="fork-origin-text">↳ 分叉自 <b>${YAH.dom.esc(ff.taskTitle || '工作区')}</b><span class="fork-origin-block"> · ${YAH.dom.esc(ff.blockTitle || ff.blockId || 'Block')}</span></span>`;
      forkOriginBtn.title = '回到来源工作区并定位来源 Block';
    } else if (forkOriginBtn) {
      forkOrigin = null;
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
    try { YAH.sandbox?.close?.(); } catch (_) {}
  }

  function setChainPopover(open) {
    const next = !!open;
    if (next) {
      try { YAH.sandbox?.close?.(); } catch (_) {}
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
      try { YAH.sandbox?.close?.(); } catch (_) {}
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

  function popoverSandboxOf(chain) {
    try {
      const ctx = YAH.sandbox?.getContext?.();
      const current = YAH.sandbox?.getStatus?.();
      if (ctx?.chainId === chain.id && current) {
        const unavailable = current.available === false || !!current.error;
        const state = { unavailable, error: unavailable ? `沙箱不可用：${current.error || 'helper 不可用'}` : '' };
        popoverSandboxCache.set(chain.id, state);
        return state;
      }
    } catch (_) {}
    return popoverSandboxCache.get(chain.id) || { unavailable: false, error: '' };
  }

  async function refreshPopoverSandbox(chains) {
    const api = YAH.api;
    if (!api?.getSandboxStatus || !Array.isArray(chains) || !chains.length) return;
    const seq = ++popoverSandboxSeq;
    await Promise.all(chains.map(async chain => {
      try {
        const status = await api.getSandboxStatus({ chainId: chain.id });
        const unavailable = status?.available === false || !!status?.error;
        popoverSandboxCache.set(chain.id, {
          unavailable,
          error: unavailable ? `沙箱不可用：${status?.error || 'helper 不可用'}` : '',
        });
      } catch (error) {
        popoverSandboxCache.set(chain.id, {
          unavailable: true,
          error: `沙箱不可用：${String(error?.message || error || '状态读取失败')}`,
        });
      }
    }));
    if (seq !== popoverSandboxSeq || !chainPopoverOpen) return;
    renderChainPopover(currentChains, allBlocksOfActive(), currentChainId, currentTaskTitle);
  }

  function renderChainPopover(chains, allBlocks, chainId, taskTitle) {
    if (!chainPopoverListEl) return;
    if (!chains.length) {
      chainPopoverListEl.innerHTML = '<div class="chain-popover-empty">暂无链</div>';
      return;
    }
    const { esc } = YAH.dom;
    const title = taskTitle || '未命名工作区';
    const ringSize = 2 * Math.PI * 6.5;
    chainPopoverListEl.innerHTML = chains.map(chain => {
      const active = chain.id === chainId;
      const running = chain.status === 'running';
      const branch = chain.branch || '未命名分支';
      const colorStyle = chain.branchColor ? ` style="color:${esc(chain.branchColor)}"` : '';
      const sandbox = popoverSandboxOf(chain);
      const sandboxLabel = '沙箱';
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
    const { esc } = YAH.dom;
    const running = req.status === 'running';
    const label = running ? '运行中' : req.status === 'error' ? '失败' : '已完成';
    railPreviewEl.innerHTML = `<small><i class="${running ? 'run' : ''}"></i>需求 ${index + 1} / ${currentReqs.length} · ${label}</small><b>${esc(req.title)}</b>`;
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
      .filter(({ req }) => !q || `${req.title} 需求 ${req.id}`.toLowerCase().includes(q));
    if (!rows.length) {
      reqPopoverListEl.innerHTML = '<div class="req-empty">没有匹配的需求</div>';
      return;
    }
    const { esc } = YAH.dom;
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
    const role = block.kind === 'group' ? 'group' : block.kind === 'compact' ? 'compact' : YAH.nodeCard.roleOf(block);
    const parts = YAH.nodeCard.chainParts
      ? YAH.nodeCard.chainParts(block, role, allBlocks, { question: isQ })
      : YAH.nodeCard.goalParts(block, role, allBlocks, { question: isQ });
    const inner = `${parts.status || ''}${parts.title || ''}${parts.body || ''}${parts.merge || ''}${parts.foot || ''}`;
    const draggable = !(block.inputMeta?.optimistic || block.inputMeta?.virtual);
    const cls = cardClass(block, isQ, null);
    return `<div class="${cls}" data-block-id="${YAH.dom.esc(block.id)}"${draggable ? ' draggable="true"' : ''}>${inner}</div>`;
  }

  function renderGroupChildren(group, allBlocks) {
    const threads = (allBlocks || [])
      .filter(item => item && item.kind === 'task' && String(item.inputMeta?.threadGroupId || '') === group.id)
      .sort((a, b) => (Number(a.inputMeta?.threadIndex) || 0) - (Number(b.inputMeta?.threadIndex) || 0) || (Number(a.seq) || 0) - (Number(b.seq) || 0));
    const open = expandedGroups.has(group.id);
    const inner = threads.length
      ? threads.map(thread => renderCard(thread, allBlocks, false)).join('')
      : '<div class="chain-children-empty">暂无工作节点</div>';
    return `<div class="chain-children${open ? ' open' : ''}" data-group-children="${YAH.dom.esc(group.id)}"><div class="chain-children-inner"><div class="chain-children-list">${inner}</div></div></div>`;
  }

  function applyChainSelection(selectedSet) {
    if (!listEl) return;
    for (const el of listEl.querySelectorAll('.chain-card[data-block-id]')) {
      const id = el.dataset.blockId || '';
      el.classList.toggle('selected', !!selectedSet && selectedSet.has(id));
    }
  }

  function applyChainEntries(entries, selectedSet) {
    if (!listEl) return;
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
    const group = allBlocksOfActive().find(block => block.id === groupId);
    if (group) chainEntrySigs.set(`children:${groupId}`, renderGroupChildren(group, allBlocksOfActive()));
  }

  function render(options = {}) {
    const conv = YAH.state.state.conversation;
    const allBlocks = conv?.blocks || [];
    const convId = conv?.id || '';
    const chains = chainsOf(allBlocks);
    const convChanged = convId !== lastConvId;
    const previousChainId = selectedChainId;
    const previousLastChainId = lastChainId;
    const newLastChainId = chains[chains.length - 1]?.id || '';

    let chainId = '';
    const requested = resolveChainId(chains, options.chainId || '');
    if (requested) {
      chainId = requested;
    } else if (convChanged) {
      const stored = resolveChainId(chains, selectedChainByConv.get(convId) || '');
      chainId = stored || newLastChainId;
    } else {
      const stored = resolveChainId(chains, selectedChainByConv.get(convId) || selectedChainId);
      if (stored) {
        chainId = stored;
        if (previousLastChainId && newLastChainId && newLastChainId !== previousLastChainId && stored === previousLastChainId) {
          chainId = newLastChainId;
        }
      } else {
        chainId = newLastChainId;
      }
    }
    selectedChainId = chainId;
    if (convId) selectedChainByConv.set(convId, chainId);
    lastChainId = newLastChainId;

    const currentChain = chains.find(chain => chain.id === chainId) || null;
    const chainChanged = convChanged || chainId !== previousChainId;
    const reqs = requirementsOfChain(currentChain, allBlocks);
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

    const currentReq = reqs.find(req => req.id === reqId) || null;
    const blocks = currentReq ? currentReq.blocks : [];
    const reqChanged = chainChanged || reqId !== previousReqId;
    if (convChanged) closePopovers();
    if (reqChanged && !options.preserveGroups) expandedGroups.clear();

    currentChains = chains;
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
      document.dispatchEvent(new CustomEvent('yah:chain-changed', {
        detail: { chain: currentChain, conversation: conv },
      }));
    }
    currentTaskTitle = conv ? (conv.title || conv.requirementInput || '未命名工作区') : '未命名工作区';
    if (chainPopoverOpen) renderChainPopover(chains, allBlocks, chainId, currentTaskTitle);
    renderReqRail(reqs, reqId);
    if (reqPopoverOpen) renderReqPopover(reqs, reqId, reqSearchInput?.value || '');

    const byId = new Map(allBlocks.map(block => [block.id, block]));
    const selectedSet = new Set(selectedIds());
    const entries = [];
    if (blocks.length) {
      for (const block of blocks) {
        entries.push({ key: `card:${block.id}`, html: renderCard(block, allBlocks, isQuestionStart(block, byId)) });
        if (block.kind === 'group') entries.push({ key: `children:${block.id}`, html: renderGroupChildren(block, allBlocks) });
      }
    } else {
      entries.push({ key: 'empty', html: `<div class="chain-empty">${conv ? '这个工作区还没有 Block' : '从左栏选择一个工作区'}</div>` });
    }

    const wasNearBottom = scrollEl ? (scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight < 96) : false;
    const previousScroll = scrollEl ? scrollEl.scrollTop : 0;
    const listScope = `${convId}|${chainId}|${reqId}`;
    if (listScope !== lastListScope) {
      lastListScope = listScope;
      chainEntryEls.clear();
      chainEntrySigs.clear();
      if (listEl) listEl.innerHTML = '';
    }
    applyChainEntries(entries, selectedSet);
    lastConvId = convId;
    if (reqChanged) {
      closeFork();
      if (scrollEl) scrollEl.scrollTop = 0;
    } else if (scrollEl && wasNearBottom && !options.keepScroll) {
      scrollEl.scrollTop = scrollEl.scrollHeight;
    } else if (scrollEl && options.keepScroll) {
      scrollEl.scrollTop = previousScroll;
    }

    renderBackgroundDock((allBlocks || []).filter(block => block && block.kind === 'background' && String(block.status || 'running') === 'running'), selectedSet);
    updateFloatingToolbar();
    try { YAH.board?.render?.(); } catch (_) {}
  }

  function selectChain(chainId, { keepSelection = false, reqId = '' } = {}) {
    if (!chainId) return false;
    const conv = YAH.state.state.conversation;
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
    if (!keepSelection) YAH.state.clearSelection();
    selectedChainByConv.set(convId, resolved);
    selectedChainId = resolved;
    if (targetReqId) {
      selectedReqByChain.set(`${convId}:${resolved}`, targetReqId);
      selectedReqId = targetReqId;
    }
    render({ chainId: resolved, reqId: targetReqId });
    return true;
  }

  function selectReq(reqId) {
    if (!reqId) return false;
    const convId = YAH.state.state.conversation?.id || '';
    YAH.state.clearSelection();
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
    if (!block || !YAH.nodeCard?.toolbarHtml) return '';
    if (block.inputMeta?.optimistic || block.inputMeta?.virtual) return '';
    return YAH.nodeCard.toolbarHtml(block) || '';
  }
  function updateFloatingToolbar() {
    const state = YAH.state.state;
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
        floatingToolbarEl.innerHTML = YAH.nodeCard?.idleToolbarHtml ? YAH.nodeCard.idleToolbarHtml() : '';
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
    else if (btn.dataset.expandGroup) YAH.groupUi?.toggle?.(btn.dataset.expandGroup);
    else if (btn.dataset.blockControl === 'fork') openFork(ownerId);
    else if (btn.dataset.blockControl) callbacks.onBlockControl(ownerId, btn.dataset.blockControl);
    else if (btn.dataset.openWorktree) callbacks.onOpenWorktree(btn.dataset.openWorktree || ownerId);
    else if (btn.dataset.openReport) callbacks.onOpenReport(btn.dataset.openReport || ownerId);
    else if (btn.dataset.openBlock) callbacks.onOpen(btn.dataset.openBlock || ownerId);
  });

  /* ---------------- background services dock ---------------- */
  function renderBackgroundDock(list, selected) {
    const items = (Array.isArray(list) ? list.slice() : []).sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0));
    backgroundDockItems = items;
    backgroundDockSelected = selected || new Set();
    const sig = [
      backgroundDockCollapsed ? 'c' : 'e',
      ...items.map(block => [
        block.id,
        block.status,
        block.inputMeta?.background?.note,
        block.inputMeta?.background?.command,
        block.inputMeta?.background?.cwd,
        block.inputMeta?.background?.pid,
        block.inputMeta?.background?.port,
        block.inputMeta?.worktreeBranch,
        selected?.has(block.id) ? 1 : 0,
      ].join('~')),
    ].join('|');
    if (sig === backgroundDockSig) return;
    backgroundDockSig = sig;
    if (!items.length) {
      backgroundDockEl.classList.remove('active', 'collapsed');
      backgroundDockEl.innerHTML = '';
      return;
    }
    const { esc } = YAH.dom;
    const stackHeight = BG_CARD_HEIGHT + (items.length - 1) * BG_STACK_STEP;
    const cards = backgroundDockCollapsed ? '' : items.map((block, index) => {
      const isSelected = !!selected?.has(block.id);
      return `<div class="background-card${isSelected ? ' selected' : ''}" data-background-id="${esc(block.id)}" style="top:${index * BG_STACK_STEP}px;--bg-z:${index + 1}" role="button" tabindex="0" aria-label="${esc(block.inputMeta?.background?.note || '后台服务')}">${YAH.nodeCard.backgroundCard(block)}</div>`;
    }).join('');
    const toggleTitle = backgroundDockCollapsed ? '展开后台服务' : '折叠后台服务';
    const toggleIcon = backgroundDockCollapsed ? BG_CHEVRON_DOWN : BG_CHEVRON_UP;
    backgroundDockEl.innerHTML = `<button class="background-dock-head" type="button" data-background-toggle aria-expanded="${backgroundDockCollapsed ? 'false' : 'true'}" title="${toggleTitle}" aria-label="${toggleTitle}"><span class="background-dock-title">后台服务</span><span class="background-dock-count">${items.length}</span>${toggleIcon}</button>${backgroundDockCollapsed ? '' : `<div class="background-stack" style="height:${stackHeight}px">${cards}</div>`}`;
    backgroundDockEl.classList.toggle('collapsed', backgroundDockCollapsed);
    backgroundDockEl.classList.add('active');
  }
  function beginBackgroundDrag(card, ev) {
    if (ev.button !== 0) return;
    if (backgroundDrag) endBackgroundDrag();
    backgroundDrag = { card, pointerId: ev.pointerId, sx: ev.clientX, sy: ev.clientY, moved: false };
  }
  function moveBackgroundDrag(ev) {
    if (!backgroundDrag || ev.pointerId !== backgroundDrag.pointerId) return;
    const dx = ev.clientX - backgroundDrag.sx;
    const dy = ev.clientY - backgroundDrag.sy;
    if (!backgroundDrag.moved) {
      if (Math.hypot(dx, dy) < 4) return;
      backgroundDrag.moved = true;
      backgroundDrag.card.classList.add('background-card-dragging');
      document.body.classList.add('background-dragging-active');
    }
    ev.preventDefault();
    backgroundDrag.card.style.transform = `translate(${dx}px, ${dy}px)`;
  }
  function endBackgroundDrag() {
    if (!backgroundDrag) return;
    const drag = backgroundDrag;
    backgroundDrag = null;
    if (!drag.moved) return;
    drag.card.style.transform = '';
    drag.card.classList.remove('background-card-dragging');
    document.body.classList.remove('background-dragging-active');
  }
  window.addEventListener('pointermove', moveBackgroundDrag, { passive: false });
  window.addEventListener('pointerup', endBackgroundDrag);
  window.addEventListener('pointercancel', endBackgroundDrag);
  window.addEventListener('blur', endBackgroundDrag);
  backgroundDockEl.addEventListener('pointerdown', ev => {
    ev.stopPropagation();
    if (ev.button !== 0) return;
    const card = ev.target.closest?.('.background-card[data-background-id]');
    if (!card) return;
    beginBackgroundDrag(card, ev);
  });
  backgroundDockEl.addEventListener('mousedown', ev => ev.stopPropagation());
  backgroundDockEl.addEventListener('wheel', ev => ev.stopPropagation(), { passive: true });
  backgroundDockEl.addEventListener('click', ev => {
    ev.stopPropagation();
    const toggle = ev.target.closest?.('[data-background-toggle]');
    if (toggle) {
      ev.preventDefault();
      const selectedBg = backgroundDockItems.some(block => backgroundDockSelected?.has(block.id));
      backgroundDockCollapsed = !backgroundDockCollapsed;
      if (backgroundDockCollapsed && selectedBg) callbacks.onClearSelection?.();
      renderBackgroundDock(backgroundDockItems, backgroundDockSelected);
      return;
    }
    const card = ev.target.closest?.('[data-background-id]');
    if (!card) return;
    ev.preventDefault();
    clearAuxSelection();
    callbacks.onSelect(card.dataset.backgroundId, { additive: false });
  });
  backgroundDockEl.addEventListener('keydown', ev => {
    if (ev.key !== 'Enter' && ev.key !== ' ') return;
    const card = ev.target.closest?.('[data-background-id]');
    if (!card) return;
    ev.preventDefault();
    ev.stopPropagation();
    clearAuxSelection();
    callbacks.onSelect(card.dataset.backgroundId, { additive: false });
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
    const selected = blockId ? (blocks.find(item => item.id === blockId) || YAH.state.blockById(blockId)) : null;
    if (selected && selected.kind !== 'agent' && selected.kind !== 'background') return selected.id;
    const tailId = activeTailId();
    if (tailId) return tailId;
    const visible = visibleChainBlocks(blocks);
    return visible[visible.length - 1]?.id || '';
  }
  function openFork(blockId) {
    const sourceId = forkSourceId(blockId);
    const block = sourceId ? (allBlocksOfActive().find(item => item.id === sourceId) || YAH.state.blockById(sourceId)) : null;
    if (!block || block.kind === 'agent' || block.kind === 'background') {
      callbacks.onToast?.('当前没有可用的分叉节点', 'error');
      return;
    }
    forkBlockId = block.id;
    const branch = block.inputMeta?.worktreeBranch || '';
    forkChipEl.textContent = `来源：${YAH.nodeCard.cleanInline(block.inputMeta?.question || block.inputMeta?.title || block.input || '') || block.id}${branch ? ` · ${branch}` : ''}`;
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
    try {
      const res = await YAH.api.forkBlock(forkBlockId, text);
      closeFork();
      callbacks.onTaskForked?.(res);
    } catch (error) {
      callbacks.onToast?.(error.message || '分叉工作区创建失败', 'error');
    } finally {
      forkCreateBtn.disabled = false;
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
      YAH.state.setSelection([blockId], blockId);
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
    const block = allBlocksOfActive().find(item => item.id === card.dataset.blockId);
    if (!block) return;
    if (block.kind === 'group') return;
    const finished = block.kind === 'task' && block.status === 'done' && !!String(block.result || '').trim();
    if (finished) callbacks.onOpenReport?.(block.id);
    else callbacks.onOpen?.(block.id);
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
    const payload = JSON.stringify({ blockId: block.id, conversationId: block.conversationId || YAH.state.state.conversation?.id || '' });
    ev.dataTransfer.setData('text/plain', payload);
    ev.dataTransfer.setData('application/x-yah-block', payload);
    card.classList.add('dragging');
  });
  listEl.addEventListener('dragend', ev => {
    const card = ev.target.closest('.chain-card');
    if (card) card.classList.remove('dragging');
  });
  chainHeadBtn?.addEventListener('click', ev => {
    if (ev.target.closest?.('#sb-trigger')) return;
    ev.stopPropagation();
    try { YAH.sandbox?.close?.(); } catch (_) {}
    setChainPopover(!chainPopoverOpen);
  });
  chainHeadBtn?.addEventListener('keydown', ev => {
    if (ev.target !== chainHeadBtn) return;
    if (ev.key !== 'Enter' && ev.key !== ' ') return;
    ev.preventDefault();
    ev.stopPropagation();
    try { YAH.sandbox?.close?.(); } catch (_) {}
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
    const conv = YAH.state.state.conversation;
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
      render({ chainId: owner.id, reqId, keepScroll: true, preserveGroups: true });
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
  function openReportFor(blockId) {
    if (!blockId) return false;
    const block = (YAH.state.state.conversation?.blocks || []).find(item => item.id === blockId);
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
      const raw = Number(localStorage.getItem('yah.chainWidth'));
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
      try { localStorage.setItem('yah.chainWidth', String(chainWidth)); } catch (_) {}
      notifyChainResize();
    };
    chainResizerEl.addEventListener('pointerup', endResize);
    chainResizerEl.addEventListener('pointercancel', endResize);
    chainResizerEl.addEventListener('dblclick', () => {
      applyChainWidth(CHAIN_DEFAULT);
      try { localStorage.setItem('yah.chainWidth', String(chainWidth)); } catch (_) {}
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

  YAH.canvas = {
    configure,
    render,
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
