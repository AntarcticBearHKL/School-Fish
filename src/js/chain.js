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
  const taskBtn = document.getElementById('chain-task-btn');
  const chainCurrentBtn = document.getElementById('chain-current');
  const chainCurrentNameEl = document.getElementById('chain-current-name');
  const chainCurrentBranchEl = document.getElementById('chain-current-branch');
  const chainDrawerEl = document.getElementById('chain-drawer');
  const chainDrawerListEl = document.getElementById('chain-drawer-list');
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
    onNewQuestion: () => {},
    onToast: () => {},
  };

  const scrollPositions = new Map();
  const selectedChainByConv = new Map();
  const expandedGroups = new Set();
  let lastConvId = '';
  let lastChainId = '';
  let selectedChainId = '';
  let chainDrawerOpen = false;
  let lastListKey = '';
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

  function chainNameOf(root) {
    const meta = root?.inputMeta || {};
    if (String(meta.agentId || '') === 'orch') return 'ORCH';
    return String(meta.agentName || meta.agentId || 'CHAIN');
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
        name: chainNameOf(root),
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
        name: root ? chainNameOf(root) : 'CHAIN',
        branch: chainBranchOf(root, entry.blocks),
        branchColor: colors.get(String(meta.worktreeId || '')) || '',
        status: chainStatusOf(entry.blocks),
        blocks: entry.blocks,
      });
    }
    return chains;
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

  function setHeader(conv, allBlocks, chains, currentChainId) {
    if (taskTitleEl) taskTitleEl.textContent = conv ? (conv.title || conv.requirementInput || '未命名任务') : '未选择任务';
    const current = chains.find(chain => chain.id === currentChainId) || null;
    if (chainCurrentBtn) chainCurrentBtn.hidden = !conv;
    if (chainCurrentNameEl) chainCurrentNameEl.textContent = current ? current.name : '—';
    if (chainCurrentBranchEl) {
      chainCurrentBranchEl.textContent = current?.branch || '';
      chainCurrentBranchEl.hidden = !current?.branch;
      chainCurrentBranchEl.style.color = current?.branchColor || '';
    }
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
      forkOriginBtn.innerHTML = `<span class="fork-origin-text">↳ 分叉自 <b>${YAH.dom.esc(ff.taskTitle || '任务')}</b><span class="fork-origin-block"> · ${YAH.dom.esc(ff.blockTitle || ff.blockId || 'Block')}</span></span>`;
      forkOriginBtn.title = '回到来源任务并定位来源 Block';
    } else if (forkOriginBtn) {
      forkOrigin = null;
      forkOriginBtn.hidden = true;
      forkOriginBtn.textContent = '';
    }
  }

  function setChainDrawer(open) {
    chainDrawerOpen = !!open;
    if (chainDrawerEl) {
      chainDrawerEl.classList.toggle('open', chainDrawerOpen);
      chainDrawerEl.setAttribute('aria-hidden', chainDrawerOpen ? 'false' : 'true');
    }
    if (taskBtn) taskBtn.setAttribute('aria-expanded', chainDrawerOpen ? 'true' : 'false');
    if (chainCurrentBtn) chainCurrentBtn.setAttribute('aria-expanded', chainDrawerOpen ? 'true' : 'false');
  }

  function renderChainDrawer(chains, currentChainId) {
    if (!chainDrawerListEl) return;
    if (!chains.length) {
      chainDrawerListEl.innerHTML = '<div class="chain-drawer-empty">暂无链</div>';
      return;
    }
    const { esc } = YAH.dom;
    chainDrawerListEl.innerHTML = chains.map(chain => {
      const dot = chain.status === 'running' ? 'run' : chain.status === 'error' ? 'error' : 'done';
      const active = chain.id === currentChainId;
      const branch = chain.branch
        ? `<em class="chain-drawer-branch" style="${chain.branchColor ? `color:${esc(chain.branchColor)}` : ''}">${esc(chain.branch)}</em>`
        : '';
      return `<button class="chain-drawer-item${active ? ' active' : ''}" type="button" data-chain-id="${esc(chain.id)}">
        <span class="chain-drawer-item-head"><i class="chain-drawer-dot ${dot}"></i><span class="chain-drawer-name">${esc(chain.name)}</span>${branch}</span>
      </button>`;
    }).join('');
  }

  function cardClass(block, isQ, selectedSet, flashIds) {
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
      selectedSet.has(block.id) ? 'selected' : '',
      flashIds?.has(block.id) ? 'flash' : '',
    ].filter(Boolean).join(' ');
  }

  function renderCard(block, allBlocks, isQ, selectedSet) {
    const role = block.kind === 'group' ? 'group' : block.kind === 'compact' ? 'compact' : YAH.nodeCard.roleOf(block);
    const parts = YAH.nodeCard.chainParts
      ? YAH.nodeCard.chainParts(block, role, allBlocks, { question: isQ })
      : YAH.nodeCard.goalParts(block, role, allBlocks, { question: isQ });
    const inner = `${parts.status || ''}${parts.title || ''}${parts.body || ''}${parts.merge || ''}${parts.foot || ''}`;
    const draggable = !(block.inputMeta?.optimistic || block.inputMeta?.virtual);
    const cls = cardClass(block, isQ, selectedSet, null);
    return `<div class="${cls}" data-block-id="${YAH.dom.esc(block.id)}"${draggable ? ' draggable="true"' : ''}>${inner}</div>`;
  }

  function renderGroupChildren(group, allBlocks, selectedSet) {
    const threads = (allBlocks || [])
      .filter(item => item && item.kind === 'task' && String(item.inputMeta?.threadGroupId || '') === group.id)
      .sort((a, b) => (Number(a.inputMeta?.threadIndex) || 0) - (Number(b.inputMeta?.threadIndex) || 0) || (Number(a.seq) || 0) - (Number(b.seq) || 0));
    const open = expandedGroups.has(group.id);
    const inner = threads.length
      ? threads.map(thread => renderCard(thread, allBlocks, false, selectedSet)).join('')
      : '<div class="chain-children-empty">暂无工作节点</div>';
    return `<div class="chain-children${open ? ' open' : ''}" data-group-children="${YAH.dom.esc(group.id)}"><div class="chain-children-inner"><div class="chain-children-list">${inner}</div></div></div>`;
  }

  function toggleGroupExpanded(groupId) {
    if (!groupId) return;
    if (expandedGroups.has(groupId)) expandedGroups.delete(groupId);
    else expandedGroups.add(groupId);
    const wrap = listEl?.querySelector(`.chain-children[data-group-children="${CSS.escape(groupId)}"]`);
    if (wrap) wrap.classList.toggle('open', expandedGroups.has(groupId));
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
        // Follow a newly added root chain when the user was on the latest one.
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
    const blocks = currentChain ? currentChain.blocks : [];
    const chainChanged = convChanged || chainId !== previousChainId;
    if (convChanged) setChainDrawer(false);
    if (chainChanged && !options.preserveGroups) expandedGroups.clear();
    setHeader(conv, allBlocks, chains, chainId);
    renderChainDrawer(chains, chainId);

    const byId = new Map(allBlocks.map(block => [block.id, block]));
    const selectedSet = new Set(selectedIds());
    const html = blocks.length
      ? blocks.map(block => {
        const card = renderCard(block, allBlocks, isQuestionStart(block, byId), selectedSet);
        return block.kind === 'group' ? `${card}${renderGroupChildren(block, allBlocks, selectedSet)}` : card;
      }).join('')
      : `<div class="chain-empty">${conv ? '这个任务还没有 Block' : '从左栏选择一个任务'}</div>`;

    const wasNearBottom = scrollEl ? (scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight < 96) : false;
    const previousScroll = scrollEl ? scrollEl.scrollTop : 0;
    const listKey = `${convId}|${chainId}|${html}`;

    if (listKey !== lastListKey) {
      lastListKey = listKey;
      if (listEl) listEl.innerHTML = html;
    }
    lastConvId = convId;
    if (chainChanged) {
      closeFork();
      const saved = scrollPositions.get(`${convId}:${chainId}`);
      if (scrollEl) scrollEl.scrollTop = Number.isFinite(saved) ? saved : 0;
    } else if (scrollEl && wasNearBottom && !options.keepScroll) {
      scrollEl.scrollTop = scrollEl.scrollHeight;
    } else if (scrollEl && options.keepScroll) {
      scrollEl.scrollTop = previousScroll;
    }

    renderBackgroundDock((allBlocks || []).filter(block => block && block.kind === 'background' && String(block.status || 'running') === 'running'), selectedSet);
    updateFloatingToolbar();
    try { YAH.board?.render?.(); } catch (_) {}
  }

  function selectChain(chainId, { keepSelection = false } = {}) {
    if (!chainId) return false;
    const conv = YAH.state.state.conversation;
    const convId = conv?.id || '';
    if (!convId) return false;
    const resolved = resolveChainId(chainsOf(conv.blocks || []), chainId);
    if (!resolved) return false;
    if (!keepSelection) YAH.state.clearSelection();
    selectedChainByConv.set(convId, resolved);
    selectedChainId = resolved;
    render({ chainId: resolved });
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
    const btn = ev.target.closest?.('[data-block-control],[data-open-worktree],[data-open-report],[data-open-block],[data-expand-group],[data-stop-background]');
    if (!btn) return;
    ev.preventDefault();
    const ownerId = floatingToolbarEl.dataset.blockId || '';
    if (btn.dataset.stopBackground) callbacks.onStopBackground?.(btn.dataset.stopBackground);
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
  function openFork(blockId) {
    const block = allBlocksOfActive().find(item => item.id === blockId) || YAH.state.blockById(blockId);
    if (!block) return;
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
      callbacks.onToast?.(error.message || '分叉任务创建失败', 'error');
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
  scrollEl?.addEventListener('scroll', () => {
    if (lastConvId) scrollPositions.set(`${lastConvId}:${selectedChainId}`, scrollEl.scrollTop);
  });

  taskBtn?.addEventListener('click', ev => {
    ev.stopPropagation();
    setChainDrawer(!chainDrawerOpen);
  });
  chainCurrentBtn?.addEventListener('click', ev => {
    ev.stopPropagation();
    setChainDrawer(!chainDrawerOpen);
  });
  chainDrawerListEl?.addEventListener('click', ev => {
    const item = ev.target.closest('[data-chain-id]');
    if (!item) return;
    ev.stopPropagation();
    setChainDrawer(false);
    selectChain(item.dataset.chainId);
  });
  document.addEventListener('click', ev => {
    if (!chainDrawerOpen) return;
    if (ev.target.closest?.('#chain-drawer') || ev.target.closest?.('#chain-task-btn') || ev.target.closest?.('#chain-current')) return;
    setChainDrawer(false);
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
    const groupId = block.kind === 'task' && block.inputMeta?.threadGroupId ? String(block.inputMeta.threadGroupId) : '';
    if (owner.id !== selectedChainId || (groupId && !expandedGroups.has(groupId))) {
      if (groupId) expandedGroups.add(groupId);
      selectedChainByConv.set(conv.id, owner.id);
      selectedChainId = owner.id;
      render({ chainId: owner.id, keepScroll: true, preserveGroups: true });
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
  };
})();
