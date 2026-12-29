'use strict';

// Middle task-chain panel: one active task's O -> W -> O -> W -> O blocks as a
// flat linear list (no goal frames, no connector lines). Block cards are still
// the basic units: select, drag to the project board, fork, and double-click
// to open the original Block detail/report window.
(function () {
  const YAH = (window.YAH = window.YAH || {});

  const chainPanel = document.getElementById('chain-panel');
  const chainHeadEl = chainPanel?.querySelector('.chain-head') || null;
  const scrollEl = document.getElementById('chain-scroll');
  const listEl = document.getElementById('chain-list');
  const taskTitleEl = document.getElementById('chain-task-title');
  const taskBtn = document.getElementById('chain-task-btn');
  const switchHint = document.getElementById('chain-switch-hint');
  const statusEl = document.getElementById('chain-status');
  const branchEl = document.getElementById('chain-branch');
  const dotEl = document.getElementById('chain-dot');
  const qJumpBtn = document.getElementById('chain-question-jump');
  const qJumpEl = document.getElementById('chain-qjump');
  const qJumpListEl = document.getElementById('chain-qjump-list');
  const prevChainBtn = document.getElementById('chain-prev');
  const nextChainBtn = document.getElementById('chain-next');
  const newQuestionBtn = document.getElementById('chain-new-question');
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
  let lastConvId = '';
  let lastChainId = '';
  let selectedChainId = '';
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

  function chainsOf(blocks, allBlocks) {
    const byId = new Map((allBlocks || []).map(block => [block.id, block]));
    const chains = [];
    blocks.forEach((block, index) => {
      if (!isQuestionStart(block, byId)) return;
      const nextIndex = blocks.findIndex((item, j) => j > index && isQuestionStart(item, byId));
      const segment = blocks.slice(index, nextIndex > 0 ? nextIndex : blocks.length);
      const meta = block.inputMeta || {};
      const draft = meta.virtual === true;
      const title = String(meta.question || '').trim()
        || (draft ? '新问题' : '')
        || YAH.nodeCard.cleanInline(block.input || '')
        || meta.title
        || block.id;
      chains.push({
        id: block.id,
        blockId: block.id,
        title,
        status: block.status || 'done',
        paused: !!(meta.pausedAt || meta.pauseRequestedAt),
        virtual: draft,
        optimistic: meta.optimistic === true,
        o: segment.filter(item => item.kind === 'task').length,
        w: segment.filter(item => item.kind === 'group').length,
        blocks: segment,
      });
    });
    if (!chains.length && blocks.length) {
      const first = blocks[0];
      chains.push({
        id: first.id,
        blockId: first.id,
        title: '当前链',
        status: first.status || 'done',
        paused: false,
        virtual: false,
        optimistic: false,
        o: blocks.filter(item => item.kind === 'task').length,
        w: blocks.filter(item => item.kind === 'group').length,
        blocks: blocks.slice(),
      });
    }
    return chains;
  }

  function setHeader(conv, allBlocks, chains, currentChainId) {
    if (taskTitleEl) taskTitleEl.textContent = conv ? (conv.title || conv.requirementInput || '未命名任务') : '未选择任务';
    const chainIndex = chains.findIndex(chain => chain.id === currentChainId);
    const currentChain = chainIndex >= 0 ? chains[chainIndex] : null;
    if (qJumpBtn) {
      qJumpBtn.textContent = chains.length ? `链 ${chainIndex + 1}/${chains.length}` : '链 0';
      qJumpBtn.disabled = !chains.length;
      qJumpBtn.title = currentChain ? `切换链 · ${currentChain.title}` : '切换链';
    }
    if (prevChainBtn) prevChainBtn.disabled = !chains.length || chainIndex <= 0;
    if (nextChainBtn) nextChainBtn.disabled = !chains.length || chainIndex < 0 || chainIndex >= chains.length - 1;
    if (!conv) {
      if (statusEl) statusEl.textContent = '—';
      if (branchEl) branchEl.textContent = '';
      if (dotEl) dotEl.className = 'chain-dot';
      if (forkOriginBtn) { forkOriginBtn.hidden = true; forkOriginBtn.textContent = ''; }
      forkOrigin = null;
      return;
    }
    const blocks = visibleChainBlocks(allBlocks);
    const active = blocks.some(b => ['running', 'waiting', 'queued'].includes(b.status) && !b.inputMeta?.pausedAt);
    const paused = blocks.some(b => b.inputMeta?.pausedAt && b.status !== 'done');
    const error = blocks.some(b => b.status === 'error' || (b.status === 'cancelled' && !b.inputMeta?.pausedAt));
    const queued = blocks.some(b => b.status === 'queued');
    let label = '已完成';
    let dotClass = 'done';
    if (active) { label = '进行中'; dotClass = 'run'; }
    else if (paused) { label = '已暂停'; dotClass = 'paused'; }
    else if (error) { label = '有异常'; dotClass = 'error'; }
    else if (queued) { label = '排队中'; dotClass = 'idle'; }
    else if (!blocks.length) { label = '空白'; dotClass = 'idle'; }
    if (statusEl) statusEl.textContent = label;
    if (dotEl) dotEl.className = `chain-dot ${dotClass}`;
    const agent = (allBlocks || []).find(b => b.kind === 'agent');
    const branch = String(agent?.inputMeta?.worktreeBranch || blocks[0]?.inputMeta?.worktreeBranch || '').trim();
    if (branchEl) {
      branchEl.textContent = branch;
      branchEl.title = branch ? `画布分支 ${branch}` : '';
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
    const parts = block.kind === 'compact'
      ? YAH.nodeCard.parts(block, 'compact', allBlocks)
      : YAH.nodeCard.goalParts(block, role, allBlocks, { question: isQ });
    const inner = `${parts.status || ''}${parts.title || ''}${parts.body || ''}${parts.merge || ''}${parts.foot || ''}`;
    const draggable = !(block.inputMeta?.optimistic || block.inputMeta?.virtual);
    const cls = cardClass(block, isQ, selectedSet, null);
    return `<div class="${cls}" data-block-id="${YAH.dom.esc(block.id)}"${draggable ? ' draggable="true"' : ''}>${inner}</div>`;
  }

  function render(options = {}) {
    const conv = YAH.state.state.conversation;
    const allBlocks = conv?.blocks || [];
    const convId = conv?.id || '';
    const allVisible = visibleChainBlocks(allBlocks);
    const chains = chainsOf(allVisible, allBlocks);
    const convChanged = convId !== lastConvId;
    const previousChainId = selectedChainId;
    const previousLastChainId = lastChainId;
    const newLastChainId = chains[chains.length - 1]?.id || '';

    let chainId = '';
    if (options.chainId && chains.some(chain => chain.id === options.chainId)) {
      chainId = options.chainId;
    } else if (convChanged) {
      const stored = selectedChainByConv.get(convId) || '';
      chainId = chains.some(chain => chain.id === stored) ? stored : newLastChainId;
    } else {
      const stored = selectedChainByConv.get(convId) || selectedChainId;
      if (chains.some(chain => chain.id === stored)) {
        chainId = stored;
        // If the user was on the latest chain, follow a newly appended chain
        // (new question, optimistic block, or draft) automatically.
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
    setHeader(conv, allBlocks, chains, chainId);

    const byId = new Map(allBlocks.map(block => [block.id, block]));
    const selectedSet = new Set(selectedIds());
    const html = blocks.length
      ? blocks.map(block => renderCard(block, allBlocks, isQuestionStart(block, byId), selectedSet)).join('')
      : `<div class="chain-empty">${conv ? '这个任务还没有 Block' : '从左栏选择一个任务'}</div>`;

    const chainChanged = convChanged || chainId !== previousChainId;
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
      if (convChanged) closeQuestionJump();
      const saved = scrollPositions.get(`${convId}:${chainId}`);
      if (scrollEl) scrollEl.scrollTop = Number.isFinite(saved) ? saved : 0;
    } else if (scrollEl && wasNearBottom && !options.keepScroll) {
      scrollEl.scrollTop = scrollEl.scrollHeight;
    } else if (scrollEl && options.keepScroll) {
      scrollEl.scrollTop = previousScroll;
    }

    // Keep an open parallel-thread overlay in sync with streaming updates.
    for (const block of allVisible) {
      if (block.kind === 'group' && YAH.groupUi?.isExpanded?.(block.id)) {
        try { YAH.groupUi.sync(null, block, allBlocks); } catch (_) {}
      }
    }

    renderBackgroundDock((allBlocks || []).filter(block => block && block.kind === 'background' && String(block.status || 'running') === 'running'), selectedSet);
    updateFloatingToolbar();
    if (!qJumpEl?.hidden) renderQuestionJump();
    try { YAH.board?.render?.(); } catch (_) {}
  }

  function selectChain(chainId, { keepSelection = false } = {}) {
    if (!chainId) return false;
    const convId = YAH.state.state.conversation?.id || '';
    if (!convId) return false;
    if (!keepSelection) YAH.state.clearSelection();
    selectedChainByConv.set(convId, chainId);
    selectedChainId = chainId;
    render({ chainId });
    return true;
  }

  function stepChain(delta) {
    const conv = YAH.state.state.conversation;
    if (!conv) return;
    const chains = chainsOf(visibleChainBlocks(conv.blocks || []), conv.blocks || []);
    const index = chains.findIndex(chain => chain.id === selectedChainId);
    const next = chains[index + delta];
    if (next) selectChain(next.id);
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
      if (floatingToolbarSig) {
        floatingToolbarSig = '';
        floatingToolbarEl.innerHTML = '';
      }
      floatingToolbarEl.classList.remove('active');
      delete floatingToolbarEl.dataset.blockId;
      return;
    }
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

  /* ---------------- chain switcher ---------------- */
  function renderQuestionJump() {
    if (!qJumpListEl) return;
    const allBlocks = allBlocksOfActive();
    const chains = chainsOf(visibleChainBlocks(allBlocks), allBlocks);
    qJumpListEl.innerHTML = chains.map(chain => {
      const dot = chain.virtual || chain.optimistic
        ? 'idle'
        : chain.status === 'running' || chain.status === 'waiting'
          ? 'run'
          : chain.status === 'error'
            ? 'error'
            : 'done';
      const active = chain.id === selectedChainId;
      return `<button class="chain-qjump-item${dot === 'run' ? ' run' : ''}${active ? ' active' : ''}" type="button" data-qblock="${YAH.dom.esc(chain.id)}"><i class="${dot}"></i><span>${YAH.dom.esc(chain.title)}</span><em>O${chain.o}·W${chain.w}</em></button>`;
    }).join('');
  }
  function closeQuestionJump() {
    if (qJumpEl) qJumpEl.hidden = true;
  }
  qJumpBtn?.addEventListener('click', ev => {
    ev.stopPropagation();
    if (!qJumpEl) return;
    if (!qJumpEl.hidden) { closeQuestionJump(); return; }
    renderQuestionJump();
    qJumpEl.style.top = `${(chainHeadEl?.offsetHeight || 74) + 4}px`;
    qJumpEl.hidden = false;
  });
  qJumpListEl?.addEventListener('click', ev => {
    const item = ev.target.closest('[data-qblock]');
    if (!item) return;
    closeQuestionJump();
    selectChain(item.dataset.qblock);
    highlightBlock(item.dataset.qblock, { scroll: true, center: false });
  });
  prevChainBtn?.addEventListener('click', ev => {
    ev.stopPropagation();
    stepChain(-1);
  });
  nextChainBtn?.addEventListener('click', ev => {
    ev.stopPropagation();
    stepChain(1);
  });
  document.addEventListener('click', ev => {
    if (!ev.target.closest?.('#chain-qjump') && !ev.target.closest?.('#chain-question-jump')) closeQuestionJump();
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
    closeQuestionJump();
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
    if (ev.target.closest('[data-group-toggle]')) {
      ev.preventDefault();
      ev.stopPropagation();
      YAH.groupUi?.toggle?.(blockId);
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
    if (block.kind === 'group') {
      clearAuxSelection();
      YAH.groupUi?.open?.(block.id);
      return;
    }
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

  taskBtn?.addEventListener('click', () => callbacks.onOpenTaskSwitcher?.());
  switchHint?.addEventListener('click', () => callbacks.onOpenTaskSwitcher?.());
  newQuestionBtn?.addEventListener('click', () => callbacks.onNewQuestion?.());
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
    const chains = chainsOf(visibleChainBlocks(allBlocks), allBlocks);
    const owner = chains.find(chain => chain.blocks.some(block => block.id === blockId));
    if (!owner) return false;
    if (owner.id !== selectedChainId) {
      selectedChainByConv.set(conv.id, owner.id);
      selectedChainId = owner.id;
      render({ chainId: owner.id, keepScroll: true });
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
    stepChain,
  };
})();
