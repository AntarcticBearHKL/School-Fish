'use strict';

(function () {
  const YAH = (window.YAH = window.YAH || {});
  const api = YAH.api;
  const params = new URLSearchParams(location.search);
  const conversationId = params.get('conversationId') || '';
  const blockIds = String(params.get('blockIds') || '').split(',').map(id => id.trim()).filter(Boolean);

  const canvasWrap = document.getElementById('folded-canvas-wrap');
  const viewport = document.getElementById('folded-viewport');
  const world = document.getElementById('folded-world');
  const nodesEl = document.getElementById('folded-nodes');
  const emptyEl = document.getElementById('folded-empty');

  const NODE_W = 252;
  const STACK_STEP = 64;
  const MIN_SCALE = 0.12;
  const MAX_SCALE = 2.5;

  let conversation = null;
  let allBlocks = [];
  let foldedIds = blockIds.slice();
  let view = { x: 0, y: 0, scale: 1 };
  let drag = null;
  let contentHeight = 1;
  let fitted = false;

  function setupChrome() {
    if (window.yah || params.get('shell') === 'electron') document.body.classList.add('electron');
    const syncMaximized = () => {
      if (!window.yah?.isMaximized) return;
      Promise.resolve(window.yah.isMaximized()).then(maximized => {
        const next = !!maximized;
        if (document.body.classList.contains('window-maximized') === next) return;
        document.body.classList.toggle('window-maximized', next);
        requestAnimationFrame(() => { if (fitted) fitView(); });
      }).catch(() => {});
    };
    syncMaximized();
    window.yah?.onWindowActivity?.(syncMaximized);
    document.getElementById('win-min')?.addEventListener('click', () => window.yah?.minimize?.());
    document.getElementById('win-max')?.addEventListener('click', () => window.yah?.maximize?.());
    document.getElementById('win-close')?.addEventListener('click', () => {
      if (window.yah?.close) window.yah.close();
      else window.close();
    });
    document.addEventListener('contextmenu', ev => ev.preventDefault());
    window.addEventListener('contextmenu', ev => ev.preventDefault());
  }

  /* ---------------- pan / zoom ---------------- */
  function applyTransform() {
    const tx = Math.round(view.x);
    const ty = Math.round(view.y);
    world.style.transform = `translate(${tx}px, ${ty}px) scale(${view.scale})`;
    canvasWrap.style.backgroundPosition = `${tx}px ${ty}px`;
  }
  function fitView() {
    if (!viewport.clientWidth || !viewport.clientHeight) return;
    const W = viewport.clientWidth;
    const H = viewport.clientHeight;
    const leftPad = 28;
    const rightPad = 28;
    const topPad = 38;
    const bottomPad = 24;
    const availW = Math.max(80, W - leftPad - rightPad);
    const availH = Math.max(80, H - topPad - bottomPad);
    view.scale = Math.max(MIN_SCALE, Math.min(1.15, availW / NODE_W, availH / Math.max(1, contentHeight)));
    view.x = leftPad + (availW - NODE_W * view.scale) / 2;
    view.y = topPad + (availH - contentHeight * view.scale) / 2;
    applyTransform();
  }
  viewport.addEventListener('pointerdown', ev => {
    if (ev.button !== 0 && ev.button !== 1) return;
    if (ev.target.closest?.('.node')) return;
    if (ev.button === 1) ev.preventDefault();
    ev.preventDefault();
    drag = { pointerId: ev.pointerId, x: ev.clientX, y: ev.clientY, vx: view.x, vy: view.y };
    viewport.classList.add('dragging');
    try { viewport.setPointerCapture(ev.pointerId); } catch (_) {}
  });
  viewport.addEventListener('pointermove', ev => {
    if (!drag || ev.pointerId !== drag.pointerId) return;
    view.x = drag.vx + (ev.clientX - drag.x);
    view.y = drag.vy + (ev.clientY - drag.y);
    applyTransform();
  });
  const endDrag = ev => {
    if (!drag) return;
    drag = null;
    viewport.classList.remove('dragging');
    try { viewport.releasePointerCapture(ev.pointerId); } catch (_) {}
  };
  viewport.addEventListener('pointerup', endDrag);
  viewport.addEventListener('pointercancel', endDrag);
  viewport.addEventListener('wheel', ev => {
    ev.preventDefault();
    const rect = viewport.getBoundingClientRect();
    const mx = ev.clientX - rect.left;
    const my = ev.clientY - rect.top;
    const unit = ev.deltaMode === 1 ? 16 : ev.deltaMode === 2 ? viewport.clientHeight : 1;
    const factor = Math.exp(-(ev.deltaY * unit) * 0.0014);
    const nextScale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, view.scale * factor));
    const wx = (mx - view.x) / view.scale;
    const wy = (my - view.y) / view.scale;
    view.scale = nextScale;
    view.x = mx - wx * nextScale;
    view.y = my - wy * nextScale;
    applyTransform();
  }, { passive: false });
  window.addEventListener('resize', () => { if (fitted) fitView(); });

  /* ---------------- data / render ---------------- */
  function showEmpty(message) {
    nodesEl.innerHTML = '';
    world.style.width = '0px';
    world.style.height = '0px';
    contentHeight = 1;
    emptyEl.textContent = message || '暂无折叠节点';
    emptyEl.classList.remove('hidden');
  }
  function foldedBlocks() {
    const byId = new Map(allBlocks.map(block => [block.id, block]));
    return foldedIds.map(id => byId.get(id)).filter(Boolean);
  }
  function render({ fit = false } = {}) {
    const blocks = foldedBlocks();
    if (!blocks.length) {
      showEmpty('暂无折叠节点');
      return;
    }
    emptyEl.classList.add('hidden');
    nodesEl.innerHTML = '';
    // Normal canvas stack: cards overlap vertically, original order on top.
    blocks.forEach((block, index) => {
      const role = YAH.nodeCard.roleOf(block, allBlocks);
      const paused = block.status !== 'done' && !!block.inputMeta?.pausedAt;
      const el = document.createElement('div');
      el.dataset.id = block.id;
      el.className = `node status-${block.status || 'queued'}${paused ? ' paused' : ''} role-${role}`;
      el.style.width = `${NODE_W}px`;
      el.style.left = '0px';
      el.style.top = `${index * STACK_STEP}px`;
      el.style.zIndex = String(index + 1);
      try {
        el.innerHTML = YAH.nodeCard.markup(block, role, allBlocks);
      } catch (_) {
        const title = block.inputMeta?.title || YAH.nodeCard.firstLine(block.input || '', 40) || block.id;
        el.innerHTML = `<div class="node-status status-${block.status || 'queued'}"><span class="node-status-text">${YAH.dom.esc(YAH.dom.statusLabel(block.status, block))}</span></div><div class="node-title">${YAH.dom.esc(title)}</div>`;
      }
      el.addEventListener('dblclick', ev => {
        ev.preventDefault();
        ev.stopPropagation();
        openBlockDetail(block);
      });
      nodesEl.appendChild(el);
    });
    const last = nodesEl.lastElementChild;
    const lastHeight = last ? (last.offsetHeight || 150) : 150;
    contentHeight = Math.max(1, (blocks.length - 1) * STACK_STEP + lastHeight);
    world.style.width = `${NODE_W}px`;
    world.style.height = `${contentHeight}px`;
    document.title = `折叠节点 · ${blocks.length}`;
    if (fit || !fitted) {
      fitted = true;
      fitView();
    }
  }
  function openBlockDetail(block) {
    if (!block) return;
    const payload = {
      blockId: block.id,
      conversationId,
      projectId: conversation?.projectId || '',
      seed: {
        block,
        conversation: conversation ? {
          id: conversation.id,
          projectId: conversation.projectId || null,
          title: conversation.title || '',
          status: conversation.status || '',
          skillVersions: conversation.skillVersions || {},
        } : null,
      },
    };
    if (window.yah?.openBlockWindow) {
      window.yah.openBlockWindow(payload).catch(() => {});
      return;
    }
    window.open(`/window.html?window=block&blockId=${encodeURIComponent(block.id)}&conversationId=${encodeURIComponent(conversationId)}&projectId=${encodeURIComponent(payload.projectId)}`, '_blank', 'popup=yes,width=940,height=660');
  }
  async function load() {
    if (!conversationId || !foldedIds.length) { showEmpty('暂无折叠节点'); return; }
    try {
      const res = await api.getConversation(conversationId);
      conversation = res?.conversation || null;
      allBlocks = Array.isArray(conversation?.blocks) ? conversation.blocks : [];
      render({ fit: true });
    } catch (error) {
      showEmpty(error?.message || '加载失败');
    }
  }
  function applyBlockUpdate(block) {
    if (!block?.id) return;
    const idx = allBlocks.findIndex(item => item.id === block.id);
    if (idx >= 0) allBlocks[idx] = { ...allBlocks[idx], ...block };
    else allBlocks.push(block);
    render();
  }

  const loadingEl = document.createElement('div');
  loadingEl.className = 'folded-loading';
  loadingEl.innerHTML = `<div class="sk-stack" style="width:min(340px, 70vw)"><div class="sk-card"><div class="sk-line lg" style="width:62%"></div><div class="sk-line" style="width:44%"></div><div class="sk-line sm" style="width:92%"></div><div class="sk-line sm" style="width:72%"></div></div><div class="sk-card"><div class="sk-line lg" style="width:52%"></div><div class="sk-line" style="width:38%"></div><div class="sk-line sm" style="width:88%"></div></div></div>`;
  document.getElementById('folded-canvas-wrap')?.appendChild(loadingEl);

  setupChrome();
  load().finally(() => loadingEl.remove());
  api.subscribeEvents(event => {
    if (!event) return;
    if (event.type === 'block' && foldedIds.includes(event.block?.id)) {
      applyBlockUpdate(event.block);
    } else if (event.type === 'blocks.deleted') {
      const removed = (event.blockIds || []).filter(id => foldedIds.includes(id));
      if (!removed.length) return;
      foldedIds = foldedIds.filter(id => !removed.includes(id));
      allBlocks = allBlocks.filter(block => !removed.includes(block.id));
      render({ fit: true });
    } else if (event.type === 'blocks.cancelled') {
      const cancelled = new Set(event.blockIds || []);
      if (!allBlocks.some(block => cancelled.has(block.id))) return;
      allBlocks = allBlocks.map(block => cancelled.has(block.id) ? { ...block, status: 'cancelled' } : block);
      render();
    } else if (event.type === 'blocks.archived') {
      if ((event.blockIds || []).some(id => foldedIds.includes(id))) load();
    }
  });
})();

