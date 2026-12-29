'use strict';

(function () {
  const YAH = (window.YAH = window.YAH || {});

  const canvasWrap = document.getElementById('canvas-wrap');
  const viewport = document.getElementById('viewport');
  const world = document.getElementById('world');
  const edgesEl = document.getElementById('edges');
  const nodesEl = document.getElementById('nodes');
  const marqueeBoxEl = document.getElementById('marquee-box');
  const floatingToolbarEl = document.createElement('div');
  floatingToolbarEl.className = 'floating-toolbar';
  floatingToolbarEl.setAttribute('role', 'toolbar');
  floatingToolbarEl.setAttribute('aria-label', '节点工具条');
  let floatingToolbarSig = '';
  const backgroundDockEl = document.createElement('div');
  backgroundDockEl.className = 'background-dock';
  backgroundDockEl.setAttribute('role', 'region');
  backgroundDockEl.setAttribute('aria-label', '后台服务');
  let backgroundDockSig = '';
  let backgroundDockCollapsed = false;
  let backgroundDockItems = [];
  let backgroundDockSelected = new Set();
  let backgroundDrag = null;
  let auxSelectedId = '';
  if (canvasWrap) {
    canvasWrap.appendChild(floatingToolbarEl);
    canvasWrap.appendChild(backgroundDockEl);
  }

  const NODE_W = YAH.layout.NODE_W;
  const BG_CARD_HEIGHT = 180;
  const BG_STACK_STEP = 58;
  const COLLAPSED_CIRCLE_TOP = 50;
  const BG_CHEVRON_UP = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 14l6-6 6 6"/></svg>';
  const BG_CHEVRON_DOWN = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 10l6 6 6-6"/></svg>';
  const MIN_SCALE = 0.12;
  const MAX_SCALE = 2.5;

  let callbacks = { onSelect: () => {}, onOpen: () => {}, onOpenReport: () => {}, onOpenWorktree: () => {}, onBlockControl: () => {}, onStopBackground: () => {}, onContextMenu: () => {}, onMarqueeSelect: () => {}, onClearSelection: () => {}, onDropAgent: () => {} };
  let layoutData = null;
  let nodeEls = new Map();
  let unitEls = new Map();
  let nodeDrag = null;
  let suppressClickUntil = 0;
  let edgeDrawFrame = 0;
  let lastConversationId = '';
  // In-place canvas drill-down layers (folded nodes / parallel group threads):
  // each layer replaces the canvas content with its Block ids; right-click
  // pops back to the previous layer.
  let drillLayers = [];
  let drillRootView = null;
  function activeDrill() {
    return drillLayers[drillLayers.length - 1] || null;
  }
  const stackOpenIds = new Set();
  // Goal frames (one O/W/O... chain per question) are collapsed by default;
  // the header (question + O/W counts + status) stays visible and connected.
  const goalExpanded = new Set();
  // Small gap between fully visible sheets in a stack. Cards never overlap;
  // long chains still fold older entries into the count circle.
  const STACK_GAP = 10;
  let view = { x: 0, y: 0, scale: 1 };
  let userMovedView = false;
  let drag = null;
  let marquee = null;
  const flashIds = new Set();

  function configure(next) { callbacks = { ...callbacks, ...(next || {}) }; }

  /* ---------------- node card ---------------- */
  function roleOf(block, allBlocks) { return YAH.nodeCard.roleOf(block, allBlocks); }

  // Each node is patched region by region (status / toolbar / title / body /
  // foot). Only the region whose markup actually changed is replaced, so the
  // toolbar DOM stays stable and clickable while the model is streaming text.
  const NODE_PART_KEYS = ['status', 'toolbar', 'title', 'body', 'merge', 'foot'];
  function elementFromHtml(html) {
    const template = document.createElement('template');
    template.innerHTML = String(html || '').trim();
    return template.content.firstElementChild || null;
  }
  function applyNodeParts(el, parts) {
    if (!el._partEls) el._partEls = {};
    for (let i = 0; i < NODE_PART_KEYS.length; i += 1) {
      const key = NODE_PART_KEYS[i];
      const html = parts?.[key] || '';
      const entry = el._partEls[key] || { sig: null, el: null };
      if (entry.sig === html) continue;
      if (!html) {
        if (entry.el) entry.el.remove();
        el._partEls[key] = { sig: html, el: null };
        continue;
      }
      const nextEl = elementFromHtml(html);
      if (!nextEl) continue;
      if (entry.el && entry.el.parentNode === el) entry.el.replaceWith(nextEl);
      else {
        const nextKeyEl = NODE_PART_KEYS.slice(i + 1).map(k => el._partEls[k]?.el).find(node => node && node.parentNode === el);
        if (nextKeyEl) el.insertBefore(nextEl, nextKeyEl);
        else el.appendChild(nextEl);
      }
      el._partEls[key] = { sig: html, el: nextEl };
    }
  }

  /* ---------------- selection / chain ---------------- */
  function selectedIds() {
    const state = YAH.state.state;
    if (Array.isArray(state.selectedBlockIds) && state.selectedBlockIds.length) return state.selectedBlockIds;
    return state.selectedBlockId ? [state.selectedBlockId] : [];
  }
  function computeChainIds() {
    const state = YAH.state.state;
    const blocks = state.conversation?.blocks || [];
    const byId = new Map(blocks.map(block => [block.id, block]));
    const ids = new Set();
    for (const selected of selectedIds()) {
      const block = byId.get(selected);
      if (block && block.kind !== 'background') ids.add(block.id);
    }
    return ids;
  }

  /* ---------------- edges / geometry ---------------- */
  function elementWorldBox(el) {
    if (!el) return null;
    const vr = viewport.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    const scale = view.scale || 1;
    if (!r.width || !r.height) return null;
    const x = (r.left - vr.left - view.x) / scale;
    const y = (r.top - vr.top - view.y) / scale;
    const w = r.width / scale;
    const h = r.height / scale;
    return { x, y, w, h, cx: x + w / 2, bottom: y + h };
  }
  function nodeBox(id) {
    return elementWorldBox(nodeEls.get(id));
  }
  function unitBox(unitId) {
    const pos = layoutData?.positions.get(unitId);
    if (!pos) return null;
    return { x: pos.x, y: pos.y, w: pos.width, h: pos.height, cx: pos.cx, bottom: pos.y + pos.height };
  }
  function getBounds() {
    if (!layoutData?.positions?.size) return { minX: 0, minY: 0, maxX: 1, maxY: 1 };
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const pos of layoutData.positions.values()) {
      minX = Math.min(minX, pos.x);
      minY = Math.min(minY, pos.y);
      maxX = Math.max(maxX, pos.x + pos.width);
      maxY = Math.max(maxY, pos.y + pos.height);
    }
    return { minX, minY, maxX, maxY };
  }
  function roundedPath(points, radius = 8) {
    if (!points.length) return '';
    let d = `M ${points[0].x} ${points[0].y}`;
    for (let i = 1; i < points.length - 1; i += 1) {
      const prev = points[i - 1], cur = points[i], next = points[i + 1];
      const v1x = prev.x - cur.x, v1y = prev.y - cur.y;
      const v2x = next.x - cur.x, v2y = next.y - cur.y;
      const l1 = Math.hypot(v1x, v1y) || 1, l2 = Math.hypot(v2x, v2y) || 1;
      const r = Math.min(radius, l1 / 2, l2 / 2);
      const ax = cur.x + (v1x / l1) * r, ay = cur.y + (v1y / l1) * r;
      const bx = cur.x + (v2x / l2) * r, by = cur.y + (v2y / l2) * r;
      d += ` L ${ax} ${ay} Q ${cur.x} ${cur.y} ${bx} ${by}`;
    }
    const last = points[points.length - 1];
    d += ` L ${last.x} ${last.y}`;
    return d;
  }
  function scheduleDrawEdges() {
    if (edgeDrawFrame) return;
    edgeDrawFrame = requestAnimationFrame(() => {
      edgeDrawFrame = 0;
      drawEdges();
    });
  }
  function blockBox(blockId) {
    const direct = nodeBox(blockId);
    if (direct) return direct;
    // Sheets omitted into the stack's count circle have no DOM box; connectors
    // still attach to the stack unit (the circle/top of the stack).
    const unit = layoutData?.unitByBlock?.get(blockId);
    if (unit) {
      const box = unitBox(unit.id);
      if (box) return box;
    }
    return unitBox(blockId);
  }
  function edgeEndpointBox(blockId) {
    const unit = layoutData?.unitByBlock?.get(blockId);
    if (unit && unit.type === 'goal') {
      const box = unitBox(unit.id);
      if (box) return box;
    }
    return blockBox(blockId);
  }
  function edgePoints(edge) {
    const a = edgeEndpointBox(edge.fromBlockId);
    const b = edgeEndpointBox(edge.toBlockId);
    if (!a || !b) return null;
    if (edge.type === 'branch') {
      const busY = b.y - (layoutData.gap || YAH.layout.EDGE_GAP) / 2;
      return [
        { x: a.cx, y: a.bottom + 1 }, { x: a.cx, y: busY },
        { x: b.cx, y: busY }, { x: b.cx, y: b.y - 3 },
      ];
    }
    if (Math.abs(a.cx - b.cx) < 1) return [{ x: a.cx, y: a.bottom + 1 }, { x: a.cx, y: b.y - 3 }];
    const midY = (a.bottom + b.y) / 2;
    return [
      { x: a.cx, y: a.bottom + 1 }, { x: a.cx, y: midY },
      { x: b.cx, y: midY }, { x: b.cx, y: b.y - 3 },
    ];
  }
  function drawEdges() {
    if (!layoutData) { edgesEl.innerHTML = ''; return; }
    const chainIds = computeChainIds();
    const order = { branch: 0, main: 1 };
    const blocks = YAH.state.state.conversation?.blocks || [];
    const byId = new Map(blocks.map(block => [block.id, block]));
    const edges = (layoutData.edges || []).slice();
    // While a node is temporarily pulled out, draw its own parent/child
    // connectors even if they are internal to a collapsed stack.
    const draggingId = nodeDrag?.moved ? nodeDrag.blockId : '';
    if (draggingId && byId.has(draggingId)) {
      const block = byId.get(draggingId);
      const existing = new Set(edges.map(edge => `${edge.fromBlockId}->${edge.toBlockId}`));
      const addEdge = (fromId, toId) => {
        const key = `${fromId}->${toId}`;
        if (!byId.has(fromId) || !byId.has(toId) || existing.has(key)) return;
        // Edges inside the same stack are drawn from live sheet positions
        // below, so do not duplicate them while a sheet is dragged.
        const fromUnit = layoutData.unitByBlock?.get(fromId);
        const toUnit = layoutData.unitByBlock?.get(toId);
        if (fromUnit && fromUnit === toUnit && (fromUnit.type === 'stack' || fromUnit.type === 'goal')) return;
        existing.add(key);
        edges.push({ fromBlockId: fromId, toBlockId: toId, type: 'main', temp: true });
      };
      if (block.parentBlockId) addEdge(block.parentBlockId, draggingId);
      for (const child of blocks) {
        if (child.parentBlockId === draggingId) addEdge(draggingId, child.id);
      }
    }
    const colors = YAH.worktreeColors ? YAH.worktreeColors.assign(blocks) : new Map();
    const isChainEdge = edge => chainIds.has(edge.fromBlockId) && chainIds.has(edge.toBlockId);
    const inactive = edges.filter(edge => !isChainEdge(edge)).slice().sort((a, b) => (order[a.type] ?? 3) - (order[b.type] ?? 3));
    const active = edges.filter(isChainEdge);
    const renderEdge = (edge, isActive) => {
      const points = edgePoints(edge);
      if (!points) return '';
      const d = roundedPath(points, edge.type === 'main' ? 0 : 8);
      const color = YAH.worktreeColors ? YAH.worktreeColors.edgeColor({ from: edge.fromBlockId, to: edge.toBlockId }, byId, colors) : '';
      const style = color ? ` style="--edge-color:${color}"` : '';
      const end = points[points.length - 1];
      const arrow = `M ${(end.x - 3.1).toFixed(2)} ${(end.y - 4).toFixed(2)} L ${end.x.toFixed(2)} ${end.y.toFixed(2)} L ${(end.x + 3.1).toFixed(2)} ${(end.y - 4).toFixed(2)}`;
      return `<path class="edge-path ${edge.type || 'main'}${isActive ? ' active' : ''}" d="${d}"${style} /><path class="edge-arrow${isActive ? ' active' : ''}" d="${arrow}"${style} />`;
    };
    // Collapsed long chain: the count circle is the visible top of the stack,
    // so it needs its own vertical connector down to the first visible sheet.
    const stackLinks = [];
    for (const [unitId, info] of layoutData.stackInfos || []) {
      if (!info?.collapsed) continue;
      const wrapper = unitEls.get(unitId);
      const firstVisible = (info.sheets || []).find(sheet => !sheet.omitted);
      if (!wrapper || !firstVisible) continue;
      const circle = elementWorldBox(wrapper.querySelector(':scope > .stack-more'));
      const sheet = elementWorldBox(firstVisible.shell) || nodeBox(firstVisible.blockId);
      if (!circle || !sheet) continue;
      const isActive = chainIds.has(firstVisible.blockId);
      const color = YAH.worktreeColors
        ? YAH.worktreeColors.edgeColor({ from: firstVisible.blockId, to: firstVisible.blockId }, byId, colors)
        : '';
      const style = color ? ` style="--edge-color:${color}"` : '';
      const moreEl = wrapper.querySelector(':scope > .stack-more');
      if (moreEl) {
        if (color) moreEl.style.setProperty('--stack-link-color', color);
        else moreEl.style.removeProperty('--stack-link-color');
      }
      // Connect the collapsed-count circle to the nearest border points of
      // the first visible sheet. This follows the sheet live while it is being
      // dragged in any direction instead of assuming it sits directly below.
      const ccx = circle.x + circle.w / 2;
      const ccy = circle.y + circle.h / 2;
      const scx = sheet.x + sheet.w / 2;
      const scy = sheet.y + sheet.h / 2;
      const dx = scx - ccx;
      const dy = scy - ccy;
      const len = Math.hypot(dx, dy) || 1;
      const ux = dx / len;
      const uy = dy / len;
      const cr = Math.min(circle.w, circle.h) / 2;
      const startX = ccx + ux * cr;
      const startY = ccy + uy * cr;
      const tx = Math.abs(dx) > 1e-6 ? (sheet.w / 2) / Math.abs(dx) : Infinity;
      const ty = Math.abs(dy) > 1e-6 ? (sheet.h / 2) / Math.abs(dy) : Infinity;
      const t = Math.min(tx, ty);
      const endX = scx - dx * t;
      const endY = scy - dy * t;
      stackLinks.push(`<path class="edge-path main stack-link${isActive ? ' active' : ''}" d="M ${startX.toFixed(2)} ${startY.toFixed(2)} L ${endX.toFixed(2)} ${endY.toFixed(2)}"${style} />`);
    }
    // Visible sheets inside a stack are now laid out with a real gap (no
    // overlap), so consecutive visible sheets need live connectors too.
    for (const [, info] of layoutData.stackInfos || []) {
      const visible = (info?.sheets || []).filter(sheet => !sheet.omitted && sheet.shell);
      for (let i = 1; i < visible.length; i += 1) {
        const prev = visible[i - 1];
        const next = visible[i];
        const a = elementWorldBox(prev.shell);
        const b = elementWorldBox(next.shell);
        if (!a || !b) continue;
        const points = Math.abs(a.cx - b.cx) < 1
          ? [{ x: a.cx, y: a.bottom + 1 }, { x: b.cx, y: b.y - 1 }]
          : [
              { x: a.cx, y: a.bottom + 1 },
              { x: a.cx, y: (a.bottom + b.y) / 2 },
              { x: b.cx, y: (a.bottom + b.y) / 2 },
              { x: b.cx, y: b.y - 1 },
            ];
        const d = roundedPath(points, 0);
        const isActive = chainIds.has(prev.blockId) && chainIds.has(next.blockId);
        const color = YAH.worktreeColors
          ? YAH.worktreeColors.edgeColor({ from: prev.blockId, to: next.blockId }, byId, colors)
          : '';
        const style = color ? ` style="--edge-color:${color}"` : '';
        stackLinks.push(`<path class="edge-path main stack-internal${isActive ? ' active' : ''}" d="${d}"${style} />`);
      }
    }
    edgesEl.innerHTML = inactive.map(edge => renderEdge(edge, false)).join('') + active.map(edge => renderEdge(edge, true)).join('') + stackLinks.join('');
  }

  /* ---------------- temporary node drag (springs back on release) ---------------- */
  function beginNodeDrag(blockId, shell, ev) {
    if (ev.button !== 0) return;
    if (nodeDrag) endNodeDrag();
    nodeDrag = {
      blockId,
      shell,
      pointerId: ev.pointerId,
      sx: ev.clientX,
      sy: ev.clientY,
      moved: false,
    };
  }
  function moveNodeDrag(ev) {
    if (!nodeDrag || ev.pointerId !== nodeDrag.pointerId) return;
    const dxClient = ev.clientX - nodeDrag.sx;
    const dyClient = ev.clientY - nodeDrag.sy;
    if (!nodeDrag.moved) {
      if (Math.hypot(dxClient, dyClient) < 4) return;
      nodeDrag.moved = true;
      nodeDrag.shell.classList.add('node-dragging');
      document.body.classList.add('node-dragging-active');
    }
    ev.preventDefault();
    const scale = view.scale || 1;
    nodeDrag.shell.style.transform = `translate(${dxClient / scale}px, ${dyClient / scale}px)`;
    scheduleDrawEdges();
  }
  function endNodeDrag() {
    if (!nodeDrag) return;
    const drag = nodeDrag;
    nodeDrag = null;
    if (!drag.moved) return;
    // Spring straight back to the layout position; connectors snap with it.
    drag.shell.style.transform = '';
    drag.shell.classList.remove('node-dragging');
    document.body.classList.remove('node-dragging-active');
    suppressClickUntil = performance.now() + 140;
    drawEdges();
  }
  window.addEventListener('pointermove', moveNodeDrag, { passive: false });
  window.addEventListener('pointerup', endNodeDrag);
  window.addEventListener('pointercancel', endNodeDrag);
  window.addEventListener('blur', endNodeDrag);

  /* ---------------- view transform / pan / zoom ---------------- */
  function applyTransform() {
    const tx = Math.round(view.x);
    const ty = Math.round(view.y);
    world.style.transform = `translate(${tx}px, ${ty}px) scale(${view.scale})`;
    // Move the dot-grid backdrop with the panned view while keeping its 22px
    // spacing fixed. The dots are painted on .canvas-wrap (not .canvas-viewport).
    canvasWrap.style.backgroundPosition = `${tx}px ${ty}px`;
  }
  function fitView() {
    if (!layoutData) return;
    const W = viewport.clientWidth;
    const H = viewport.clientHeight;
    if (!W || !H) return;
    let bounds = getBounds();
    const leftPad = 26;
    const rightPad = 26;
    const topPad = 24;
    const bottomPad = 24;
    const availW = Math.max(80, W - leftPad - rightPad);
    const availH = Math.max(80, H - topPad - bottomPad);
    const fullW = Math.max(1, bounds.maxX - bounds.minX);
    const fullH = Math.max(1, bounds.maxY - bounds.minY);
    const fullScale = Math.min(1.15, availW / fullW, availH / fullH);
    // Tall multi-goal canvases zoom the whole history down to unreadable dots.
    // When the full canvas cannot be shown at a readable scale, open on the
    // newest goal frame instead (older goals remain one pan above).
    const goalPositions = [...(layoutData.goalInfos?.keys?.() || [])]
      .map(id => layoutData.positions.get(id))
      .filter(Boolean);
    if (goalPositions.length && fullScale < 0.55) {
      const last = goalPositions[goalPositions.length - 1];
      bounds = { minX: last.x, minY: last.y, maxX: last.x + last.width, maxY: last.y + last.height };
    }
    const bw = Math.max(1, bounds.maxX - bounds.minX);
    const bh = Math.max(1, bounds.maxY - bounds.minY);
    const scale = Math.max(MIN_SCALE, Math.min(1.15, availW / bw, availH / bh));
    view.scale = scale;
    view.x = leftPad + (availW - bw * scale) / 2 - bounds.minX * scale;
    view.y = topPad + (availH - bh * scale) / 2 - bounds.minY * scale;
    applyTransform();
  }
  function refit() {
    if (!layoutData) return;
    drawEdges();
    fitView();
  }
  function resetView() {
    userMovedView = false;
  }
  function getView() {
    return { x: view.x, y: view.y, scale: view.scale };
  }
  function restoreView(snapshot) {
    if (!snapshot) return false;
    view = {
      x: Number(snapshot.x) || 0,
      y: Number(snapshot.y) || 0,
      scale: Math.min(MAX_SCALE, Math.max(MIN_SCALE, Number(snapshot.scale) || 1)),
    };
    userMovedView = true;
    applyTransform();
    return true;
  }
  function focusBlock(blockId, options = {}) {
    const box = nodeBox(blockId);
    const W = viewport.clientWidth;
    const H = viewport.clientHeight;
    if (!box || !W || !H) return false;
    const requested = Number(options.scale);
    const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, requested > 0 ? requested : Math.max(view.scale, 1.15)));
    view.scale = scale;
    view.x = Math.round(W / 2 - (box.x + box.w / 2) * scale);
    view.y = Math.round(H / 2 - (box.y + box.h / 2) * scale);
    userMovedView = true;
    applyTransform();
    return true;
  }
  function revealBox(box) {
    if (!box) return;
    const W = viewport.clientWidth;
    const H = viewport.clientHeight;
    const leftPad = 26;
    const availW = Math.max(80, W - leftPad - 26);
    const availH = Math.max(80, H - 24 - 24);
    const cx = leftPad + availW / 2;
    const cy = 24 + availH / 2;
    const sx = (box.x + box.w / 2) * view.scale + view.x;
    const sy = (box.y + box.h / 2) * view.scale + view.y;
    if (sx < leftPad + 24 || sx > W - 24 || sy < 48 || sy > H - 24) {
      view.x += cx - sx;
      view.y += cy - sy;
      userMovedView = true;
      applyTransform();
    }
  }
  function highlightBlock(blockId, { scroll = true } = {}) {
    if (!blockId) return false;
    let el = nodeEls.get(blockId);
    if (!el) return false;
    const ownerGoal = el.closest?.('.goal-box');
    if (ownerGoal && ownerGoal.classList.contains('collapsed')) {
      goalExpanded.add(ownerGoal.dataset.unitId || '');
      render({ preserveView: true });
      el = nodeEls.get(blockId);
    }
    const box = nodeBox(blockId);
    if (!el || !box) return false;
    if (scroll) revealBox(box);
    el.classList.remove('flash');
    void el.offsetWidth;
    flashIds.add(blockId);
    el.classList.add('flash');
    setTimeout(() => {
      flashIds.delete(blockId);
      const current = nodeEls.get(blockId);
      if (current) current.classList.remove('flash');
    }, 1400);
    return true;
  }

  /* ---------------- status pill (removed by design) ---------------- */
  function renderStatusPill() {}

  /* ---------------- render tree ---------------- */
  // Clicking a sheet inside a collapsed serial stack keeps that node fully
  // open (it does not stack back when the pointer leaves). Only the clicked
  // sheet stays expanded in its stack; other sheets may return to the pile.
  function openStackSheet(shell, blockId) {
    const wrapper = shell?.closest?.('.chain-stack');
    if (!wrapper) return;
    const unitId = wrapper.dataset.unitId;
    const unit = layoutData?.units?.find(item => item.id === unitId);
    if (unit) {
      for (const id of unit.blockIds) {
        if (id !== blockId) stackOpenIds.delete(id);
      }
    }
    stackOpenIds.add(blockId);
  }
  // Outside-click closing of a parallel folder returns its sheet to the pile
  // (unless another reason — e.g. selection — still keeps that sheet open).
  function releaseStackSheet(blockId) {
    if (blockId) stackOpenIds.delete(blockId);
  }
  function openReportFor(blockId) {
    if (!blockId) return false;
    const blocks = YAH.state.state.conversation?.blocks || [];
    const block = blocks.find(item => item.id === blockId);
    if (!block || block.kind !== 'task' || !String(block.result || '').trim()) return false;
    callbacks.onOpenReport(blockId);
    return true;
  }
  function clearAuxSelection() {
    auxSelectedId = '';
  }
  // Thread cards live inside a group's inner grid and select their own card
  // locally; mirror that selection into the fixed bottom toolbar.
  function setThreadSelection(blockId) {
    auxSelectedId = blockId || '';
    updateFloatingToolbar();
  }
  function floatingNodeToolbar(block) {
    if (!block) return '';
    if (!YAH.nodeCard?.toolbarHtml) return '';
    return YAH.nodeCard.toolbarHtml(block) || '';
  }
  // One stable toolbar docked at the bottom center of the canvas: it never
  // moves with nodes or stacks; its content follows the selected node / inner
  // thread card and is patched only when that markup changes.
  function updateFloatingToolbar() {
    const conv = YAH.state.state.conversation;
    const blocks = conv?.blocks || [];
    let target = null;
    if (auxSelectedId) {
      const block = blocks.find(item => item.id === auxSelectedId);
      if (block) target = block;
    }
    if (!target) {
      const ids = selectedIds();
      const id = YAH.state.state.selectedBlockId || ids[ids.length - 1] || '';
      if (id) target = blocks.find(item => item.id === id) || null;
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
    else if (btn.dataset.expandGroup) enterGroupView(btn.dataset.expandGroup);
    else if (btn.dataset.blockControl) callbacks.onBlockControl(ownerId, btn.dataset.blockControl);
    else if (btn.dataset.openWorktree) callbacks.onOpenWorktree(btn.dataset.openWorktree || ownerId);
    else if (btn.dataset.openReport) callbacks.onOpenReport(btn.dataset.openReport || ownerId);
    else if (btn.dataset.openBlock) callbacks.onOpen(btn.dataset.openBlock || ownerId);
  });

  // Fixed bottom-left dock: running background services stack like a deck of
  // cards over the canvas (no edges, no pan/zoom movement). Only the selected
  // card's stop action appears in the shared floating toolbar.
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
    backgroundDrag = {
      card,
      pointerId: ev.pointerId,
      sx: ev.clientX,
      sy: ev.clientY,
      moved: false,
    };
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
    // Spring straight back into the dock stack.
    drag.card.style.transform = '';
    drag.card.classList.remove('background-card-dragging');
    document.body.classList.remove('background-dragging-active');
    suppressClickUntil = performance.now() + 140;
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
    if (performance.now() < suppressClickUntil) { ev.preventDefault(); return; }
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

  function createShell(blockId) {
    const el = document.createElement('div');
    el.className = 'node-shell';
    el.dataset.id = blockId;
    el.style.width = `${NODE_W}px`;
    el.addEventListener('pointerdown', ev => {
      if (ev.button !== 0) return;
      ev.stopPropagation();
      beginNodeDrag(blockId, el, ev);
    });
    el.addEventListener('click', ev => {
      if (performance.now() < suppressClickUntil) { ev.preventDefault(); return; }
      ev.stopPropagation();
      const controlBtn = ev.target.closest?.('[data-block-control]');
      if (controlBtn && el.contains(controlBtn)) {
        ev.preventDefault();
        const threadEl = controlBtn.closest?.('.group-thread[data-thread-id]');
        const action = controlBtn.dataset.blockControl || '';
        callbacks.onBlockControl(threadEl?.dataset.threadId || blockId, action);
        return;
      }
      const groupToggle = ev.target.closest?.('[data-group-toggle]');
      if (groupToggle && el.contains(groupToggle)) {
        ev.preventDefault();
        clearAuxSelection();
        enterGroupView(blockId);
        return;
      }
      const redispatchBtn = ev.target.closest?.('[data-redispatch]');
      if (redispatchBtn && el.contains(redispatchBtn)) {
        ev.preventDefault();
        clearAuxSelection();
        callbacks.onBlockControl(blockId, 'redispatch');
        return;
      }
      const worktreeBtn = ev.target.closest?.('[data-open-worktree]');
      if (worktreeBtn && el.contains(worktreeBtn)) {
        ev.preventDefault();
        callbacks.onOpenWorktree(worktreeBtn.dataset.openWorktree || blockId);
        return;
      }
      const reportBtn = ev.target.closest?.('[data-open-report]');
      if (reportBtn && el.contains(reportBtn)) {
        ev.preventDefault();
        callbacks.onOpenReport(reportBtn.dataset.openReport || blockId);
        return;
      }
      const openBtn = ev.target.closest?.('[data-open-block]');
      if (openBtn && el.contains(openBtn)) {
        ev.preventDefault();
        callbacks.onOpen(openBtn.dataset.openBlock || blockId);
        return;
      }
      clearAuxSelection();
      if (el.closest?.('.chain-stack')) openStackSheet(el, blockId);
      callbacks.onSelect(blockId, { additive: ev.ctrlKey || ev.metaKey || ev.shiftKey });
    });
    el.addEventListener('dblclick', ev => {
      ev.preventDefault();
      ev.stopPropagation();
      const block = (YAH.state.state.conversation?.blocks || []).find(item => item.id === blockId);
      if (!block) return;
      if (block.kind === 'group') {
        clearAuxSelection();
        enterGroupView(blockId);
        return;
      }
      // Finished task with a final report opens the report; running or
      // unfinished nodes open their live detail window instead.
      const finished = block.kind === 'task' && block.status === 'done' && !!String(block.result || '').trim();
      if (finished && openReportFor(blockId)) return;
      callbacks.onOpen?.(blockId);
    });
    el.addEventListener('contextmenu', ev => {
      ev.preventDefault();
      ev.stopPropagation();
      callbacks.onContextMenu?.(blockId, ev.clientX, ev.clientY);
    });
    return el;
  }

  /* ---------------- collapsed chain circle -> in-place folded layer ---------------- */
  // Clicking the count circle replaces the current canvas content with only
  // the folded (omitted) nodes, using the same canvas rendering, selection,
  // toolbar and interactions. Right-click anywhere returns to the previous
  // layer.
  function enterDrillView(blockIds, conversationId) {
    if (!Array.isArray(blockIds) || !blockIds.length || !conversationId) return;
    if (!drillLayers.length) {
      drillRootView = { view: { ...view }, moved: userMovedView };
    } else {
      const current = activeDrill();
      current.view = { ...view };
      current.moved = userMovedView;
    }
    drillLayers.push({ blockIds: blockIds.slice(), conversationId, view: null, moved: false });
    userMovedView = false;
    if (callbacks.onClearSelection) callbacks.onClearSelection();
    else render();
  }
  function enterFoldedView(unitId) {
    const info = layoutData?.stackInfos?.get(unitId);
    if (!info?.collapsed) return;
    const blockIds = (info.sheets || []).filter(sheet => sheet.omitted).map(sheet => sheet.blockId).filter(Boolean);
    const conversationId = YAH.state.state.conversation?.id || '';
    enterDrillView(blockIds, conversationId);
  }
  // Parallel group node: double-click (or its expand toolbar button) enters
  // the same in-place canvas layer with all its parallel thread tasks. Works
  // from the main canvas and from an already-open drill-down layer.
  function enterGroupView(groupId) {
    const conv = YAH.state.state.conversation;
    if (!conv || !groupId) return;
    const threads = (conv.blocks || [])
      .filter(block => block && block.kind === 'task' && String(block.inputMeta?.threadGroupId || '') === String(groupId))
      .sort((a, b) => (Number(a.inputMeta?.threadIndex) || 0) - (Number(b.inputMeta?.threadIndex) || 0) || (Number(a.seq) || 0) - (Number(b.seq) || 0));
    if (!threads.length) return;
    enterDrillView(threads.map(thread => thread.id), conv.id);
  }
  function exitDrillView() {
    if (!drillLayers.length) return;
    drillLayers.pop();
    if (drillLayers.length) {
      const layer = activeDrill();
      if (layer.view) view = { ...layer.view };
      userMovedView = !!layer.moved;
    } else if (drillRootView) {
      view = { ...drillRootView.view };
      userMovedView = !!drillRootView.moved;
      drillRootView = null;
    }
    if (callbacks.onClearSelection) callbacks.onClearSelection();
    else render();
  }
  canvasWrap?.addEventListener('contextmenu', ev => {
    if (!activeDrill()) return;
    ev.preventDefault();
    ev.stopPropagation();
    exitDrillView();
  }, true);
  window.addEventListener('keydown', ev => {
    if (ev.key !== 'Escape' || !activeDrill()) return;
    ev.preventDefault();
    exitDrillView();
  });

  /* ---------------- goal frame header / actions ---------------- */
  function isActiveGoalBlock(block) {
    if (!block || block.kind === 'agent') return false;
    if (['queued', 'running', 'waiting'].includes(block.status)) return true;
    return block.status !== 'done' && !!block.inputMeta?.pausedAt;
  }
  function goalStatusOf(members) {
    const running = members.some(block => (block.status === 'running' || block.status === 'waiting') && !block.inputMeta?.pausedAt);
    if (running) return 'running';
    const paused = members.some(block => block.status !== 'done' && !!block.inputMeta?.pausedAt);
    if (paused) return 'paused';
    const error = members.some(block => block.status === 'error' || (block.status === 'cancelled' && !block.inputMeta?.pausedAt));
    if (error) return 'error';
    const queued = members.some(block => block.status === 'queued');
    if (queued) return 'queued';
    if (members.some(block => block.inputMeta?.terminated)) return 'terminated';
    return 'done';
  }
  function goalQuestionOf(members) {
    const firstOrch = members.find(block => block && block.kind === 'task');
    if (!firstOrch) return '任务组';
    const raw = String(firstOrch.input || firstOrch.inputMeta?.title || '').trim();
    if (!raw) return '（空提问）';
    return YAH.nodeCard?.cleanInline ? YAH.nodeCard.cleanInline(raw) : raw.replace(/\s+/g, ' ');
  }
  function goalHeaderHtml(info) {
    const { esc } = YAH.dom;
    const toggleTitle = info.collapsed ? '展开任务组' : '收起任务组';
    const toggleSvg = info.collapsed
      ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>'
      : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 15l6-6 6 6"/></svg>';
    const focusSvg = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4H4v5"/><path d="M15 4h5v5"/><path d="M9 20H4v-5"/><path d="M15 20h5v-5"/></svg>';
    const stopSvg = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="7" width="10" height="10" rx="2"/></svg>';
    const stop = info.canTerminate
      ? `<button class="goal-btn goal-btn-stop" type="button" data-goal-action="terminate" title="终止任务组" aria-label="终止任务组">${stopSvg}</button>`
      : '';
    return `<div class="goal-head-main"><span class="goal-grip" aria-hidden="true">⋮⋮</span><span class="goal-question" title="${esc(info.questionTitle)}">${esc(info.question)}</span></div><div class="goal-head-sub"><span class="goal-dot" aria-hidden="true"></span><span class="goal-meta">O${info.orchCount} · W${info.groupCount}</span><div class="goal-actions"><button class="goal-btn" type="button" data-goal-action="toggle" title="${esc(toggleTitle)}" aria-label="${esc(toggleTitle)}">${toggleSvg}</button><button class="goal-btn" type="button" data-goal-action="focus" title="聚焦任务组" aria-label="聚焦任务组">${focusSvg}</button>${stop}</div></div>`;
  }
  function focusGoal(unitId) {
    const pos = layoutData?.positions?.get(unitId);
    if (!pos) return;
    const W = viewport.clientWidth;
    const H = viewport.clientHeight;
    if (!W || !H) return;
    const pad = 34;
    const availW = Math.max(80, W - pad * 2);
    const availH = Math.max(80, H - pad * 2);
    const scale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, Math.min(1.15, availW / Math.max(1, pos.width), availH / Math.max(1, pos.height))));
    view.scale = scale;
    view.x = Math.round(W / 2 - (pos.x + pos.width / 2) * scale);
    view.y = Math.round(H / 2 - (pos.y + pos.height / 2) * scale);
    userMovedView = true;
    applyTransform();
  }
  async function terminateGoal(unitId) {
    const info = layoutData?.goalInfos?.get(unitId);
    const members = (info?.members || []).slice().reverse();
    for (const block of members) {
      if (!isActiveGoalBlock(block)) continue;
      try { await callbacks.onBlockControl(block.id, 'terminate'); } catch (_) {}
    }
  }
  nodesEl.addEventListener('pointerdown', ev => {
    if (ev.target.closest?.('.goal-head')) ev.stopPropagation();
  });
  nodesEl.addEventListener('mousedown', ev => {
    if (ev.target.closest?.('.goal-head')) ev.stopPropagation();
  });
  nodesEl.addEventListener('dblclick', ev => {
    if (ev.target.closest?.('.goal-head')) ev.stopPropagation();
  });
  nodesEl.addEventListener('click', ev => {
    const btn = ev.target.closest?.('[data-goal-action]');
    if (btn) {
      const wrapper = btn.closest?.('.goal-box');
      const unitId = wrapper?.dataset.unitId || '';
      if (!unitId) return;
      ev.preventDefault();
      ev.stopPropagation();
      const action = btn.dataset.goalAction || '';
      if (action === 'toggle') {
        if (goalExpanded.has(unitId)) goalExpanded.delete(unitId);
        else goalExpanded.add(unitId);
        render({ preserveView: true });
        scheduleDrawEdges();
      } else if (action === 'focus') {
        focusGoal(unitId);
      } else if (action === 'terminate') {
        terminateGoal(unitId);
      }
      return;
    }
    // Clicking the goal header (outside its buttons) selects the task group so
    // Space forks from this group rather than from an individual inner Block.
    const head = ev.target.closest?.('.goal-head');
    if (!head) return;
    const wrapper = head.closest?.('.goal-box');
    const unitId = wrapper?.dataset.unitId || '';
    if (!unitId) return;
    ev.preventDefault();
    ev.stopPropagation();
    clearAuxSelection();
    YAH.state.setGoalSelection?.(unitId);
    render({ preserveView: true });
  });

  function render(options = {}) {
    const preserveView = options?.preserveView === true;
    const state = YAH.state.state;
    const conv = state.conversation;
    const allBlocks = conv?.blocks || [];
    // Parallel thread blocks (and any nested groups/nodes created inside a
    // thread's branch) live inside their group node's expanded grid, never as
    // separate blocks on the main canvas.
    const isThread = block => !!(YAH.groupUi && YAH.groupUi.isThreadBlock(block));
    const blockById = new Map(allBlocks.map(block => [block.id, block]));
    const inThreadBranch = block => {
      let cur = block;
      const seen = new Set();
      while (cur && !seen.has(cur.id)) {
        seen.add(cur.id);
        if (isThread(cur)) return true;
        cur = cur.parentBlockId ? blockById.get(cur.parentBlockId) : null;
      }
      return false;
    };
    let drill = activeDrill();
    if (drill && drill.conversationId !== (conv?.id || '')) {
      drillLayers = [];
      drillRootView = null;
      drill = null;
    }
    // Running background services live in a fixed bottom-left floating dock,
    // never in the canvas tree, chain stacks, selection chain, or edge layer.
    const baseBlocks = allBlocks.filter(block => !inThreadBranch(block) && block.kind !== 'background' && !block.archivedAt);
    let drillIds = drill ? new Set(drill.blockIds) : null;
    let blocks = drillIds
      ? allBlocks.filter(block => drillIds.has(block.id) && block.kind !== 'background' && !block.archivedAt)
      : baseBlocks;
    while (drill && !blocks.length) {
      drillLayers.pop();
      drill = activeDrill();
      drillIds = drill ? new Set(drill.blockIds) : null;
      blocks = drillIds
        ? allBlocks.filter(block => drillIds.has(block.id) && block.kind !== 'background' && !block.archivedAt)
        : baseBlocks;
      if (!drill) drillRootView = null;
    }
    const backgroundBlocks = drillIds ? [] : allBlocks.filter(block => block && block.kind === 'background' && String(block.status || 'running') === 'running');
    const convChanged = (conv?.id || '') !== lastConversationId;
    if (convChanged) {
      lastConversationId = conv?.id || '';
      userMovedView = false;
      auxSelectedId = '';
      goalExpanded.clear();
    }
    if (!blocks.length) {
      layoutData = null;
      nodeEls.clear();
      unitEls.clear();
      nodesEl.innerHTML = '';
      edgesEl.innerHTML = '';
      renderBackgroundDock(backgroundBlocks, new Set(selectedIds()));
      return;
    }
    const selected = new Set(selectedIds());
    renderBackgroundDock(backgroundBlocks, selected);
    const chainIds = computeChainIds();
    const model = YAH.layout.buildUnits(blocks);
    const { units, unitByBlock, byId } = model;

    // Phase 1: ensure shell/card DOM, containers and all card regions.
    const seenBlocks = new Set();
    for (const block of blocks) {
      seenBlocks.add(block.id);
      const unit = unitByBlock.get(block.id);
      const inStack = unit?.type === 'stack';
      const inGoal = unit?.type === 'goal';
      let el = nodeEls.get(block.id);
      if (!el) {
        el = createShell(block.id);
        nodeEls.set(block.id, el);
      }
      if (inGoal) {
        let wrapper = unitEls.get(unit.id);
        if (!wrapper) {
          wrapper = document.createElement('section');
          wrapper.className = 'goal-box';
          wrapper.dataset.unitId = unit.id;
          wrapper.innerHTML = '<header class="goal-head"></header><div class="goal-body"><svg class="goal-wires" aria-hidden="true"></svg></div>';
          wrapper._goalHead = wrapper.querySelector(':scope > .goal-head');
          wrapper._goalBody = wrapper.querySelector(':scope > .goal-body');
          wrapper._goalWires = wrapper.querySelector(':scope > .goal-body > .goal-wires');
          nodesEl.appendChild(wrapper);
          unitEls.set(unit.id, wrapper);
        }
        const body = wrapper._goalBody || wrapper;
        if (el.parentNode !== body) body.appendChild(el);
        el.classList.remove('chain-sheet');
        el.style.removeProperty('--stack-y');
        el.style.transform = '';
        el.style.zIndex = '';
      } else if (inStack) {
        let wrapper = unitEls.get(unit.id);
        if (!wrapper) {
          wrapper = document.createElement('div');
          wrapper.className = 'chain-stack';
          wrapper.dataset.unitId = unit.id;
          nodesEl.appendChild(wrapper);
          unitEls.set(unit.id, wrapper);
        }
        if (el.parentNode !== wrapper) wrapper.appendChild(el);
        el.classList.add('chain-sheet');
        el.style.removeProperty('top');
      } else {
        if (el.parentNode !== nodesEl) nodesEl.appendChild(el);
        el.classList.remove('chain-sheet');
        el.style.removeProperty('--stack-y');
        el.style.transform = '';
        el.style.zIndex = '';
      }
      if (!el._card) {
        const card = document.createElement('div');
        card.className = 'node';
        el.appendChild(card);
        el._card = card;
      }
      const card = el._card;

      const role = roleOf(block, blocks);
      const isSelected = selected.has(block.id);
      const inChain = chainIds.has(block.id);
      const paused = block.status !== 'done' && !!block.inputMeta?.pausedAt;
      const optimistic = block.inputMeta?.optimistic === true;
      const virtual = block.inputMeta?.virtual === true;
      const groupOpen = block.kind === 'group' && !!YAH.groupUi?.isExpanded?.(block.id);
      const cardClass = `node status-${block.status}${paused ? ' paused' : ''} role-${role}${groupOpen ? ' group-expanded' : ''}${optimistic ? ' optimistic' : ''}${virtual ? ' virtual' : ''}${isSelected ? ' selected' : ''}${inChain && !isSelected ? ' chain' : ''}${flashIds.has(block.id) ? ' flash' : ''}`;
      if (card.className !== cardClass) card.className = cardClass;
      const shellClass = `node-shell status-${block.status}${paused ? ' paused' : ''} role-${role}${inStack ? ' chain-sheet' : ''}${inGoal ? ' goal-node' : ''}${isSelected ? ' sel' : ''}${inChain ? ' chain' : ''}${flashIds.has(block.id) ? ' flash' : ''}`;
      if (el.className !== shellClass) el.className = shellClass;
      const parts = inGoal && YAH.nodeCard.goalParts
        ? YAH.nodeCard.goalParts(block, role, allBlocks)
        : YAH.nodeCard.parts(block, role, allBlocks);
      applyNodeParts(card, parts);
      if (block.kind === 'group' && YAH.groupUi) YAH.groupUi.sync(el, block, allBlocks);
    }

    // Phase 2a: goal frames. Every member block stays visible inside its goal
    // frame (header + vertical 252px card column); only an explicit fold hides
    // the body. Wrapper height is measured after the body is laid out.
    const goalInfos = new Map();
    const GOAL_CARD_GAP = 18;
    for (const unit of units) {
      if (unit.type !== 'goal') continue;
      const wrapper = unitEls.get(unit.id);
      if (!wrapper) continue;
      const members = unit.blockIds.map(id => byId.get(id)).filter(Boolean);
      // Composing a new requirement (virtual/optimistic draft) opens its goal.
      if (members.some(block => block.inputMeta?.virtual || block.inputMeta?.optimistic)) goalExpanded.add(unit.id);
      const collapsed = !goalExpanded.has(unit.id);
      const questionRaw = goalQuestionOf(members);
      const info = {
        members,
        collapsed,
        question: questionRaw,
        questionTitle: questionRaw.length > 400 ? `${questionRaw.slice(0, 399)}…` : questionRaw,
        orchCount: members.filter(block => block.kind === 'task').length,
        groupCount: members.filter(block => block.kind === 'group').length,
        canTerminate: members.some(isActiveGoalBlock),
      };
      const goalSelected = YAH.state.state.selectedGoalId === unit.id;
      wrapper.className = `goal-box goal-${goalStatusOf(members)}${collapsed ? ' collapsed' : ''}${goalSelected ? ' selected' : ''}`;
      const head = wrapper._goalHead;
      if (head) {
        const html = goalHeaderHtml(info);
        if (wrapper._headSig !== html) {
          wrapper._headSig = html;
          head.innerHTML = html;
        }
      }
      const body = wrapper._goalBody;
      const wires = wrapper._goalWires;
      const positions = [];
      let contentHeight = 0;
      if (!collapsed) {
        let cursorY = 0;
        for (const block of members) {
          const shell = nodeEls.get(block.id);
          if (!shell) continue;
          const height = shell.offsetHeight || 96;
          positions.push({ block, shell, y: cursorY, height });
          cursorY += height + GOAL_CARD_GAP;
        }
        contentHeight = positions.length ? Math.max(0, cursorY - GOAL_CARD_GAP) : 0;
      }
      if (body) body.style.height = `${contentHeight}px`;
      for (const item of positions) {
        item.shell.style.left = '0px';
        item.shell.style.top = `${item.y}px`;
      }
      if (wires) {
        const wireW = NODE_W;
        const wireHtml = [];
        for (let i = 1; i < positions.length; i += 1) {
          const prev = positions[i - 1];
          const next = positions[i];
          const x = wireW / 2;
          const y1 = prev.y + prev.height + 1;
          const y2 = next.y - 3;
          if (y2 - y1 < 2) continue;
          const isActive = chainIds.has(prev.block.id) && chainIds.has(next.block.id);
          wireHtml.push(`<path class="goal-wire${isActive ? ' active' : ''}" d="M ${x} ${y1} L ${x} ${y2}"/>`);
          wireHtml.push(`<path class="goal-wire-arrow${isActive ? ' active' : ''}" d="M ${x - 3.1} ${y2 - 4} L ${x} ${y2} L ${x + 3.1} ${y2 - 4}"/>`);
        }
        wires.setAttribute('width', String(wireW));
        wires.setAttribute('height', String(contentHeight));
        wires.setAttribute('viewBox', `0 0 ${wireW} ${contentHeight}`);
        wires.innerHTML = wireHtml.join('');
      }
      goalInfos.set(unit.id, info);
    }

    // Phase 2b: legacy long chains keep only the latest two sheets visible and
    // fold older ones into the count circle. Visible sheets are placed one
    // under another with their full measured height + a small gap.
    const stackInfos = new Map();
    for (const unit of units) {
      if (unit.type !== 'stack') continue;
      const members = unit.blockIds.map(id => byId.get(id)).filter(Boolean);
      const collapsed = !drill && members.length > 2;
      const visibleStart = collapsed ? members.length - 2 : 0;
      const omittedCount = visibleStart;
      let reservedHeight = 0;
      let cursorY = collapsed ? COLLAPSED_CIRCLE_TOP : 0;
      const sheets = members.map((block, index) => {
        const shell = nodeEls.get(block.id);
        const omitted = collapsed && index < visibleStart;
        if (shell && !omitted) shell.classList.remove('stack-omitted');
        const height = shell && !omitted ? (shell.offsetHeight || 180) : 180;
        const y = omitted ? 0 : cursorY;
        if (!omitted) {
          cursorY = y + height + STACK_GAP;
          reservedHeight = Math.max(reservedHeight, y + height);
        }
        if (shell) {
          shell.classList.toggle('stack-omitted', omitted);
          shell.style.setProperty('--stack-y', `${y}px`);
          shell.style.zIndex = String(index + 1);
        }
        return { blockId: block.id, block, shell, height, y, index, omitted };
      });
      stackInfos.set(unit.id, {
        sheets,
        collapsed,
        omittedCount,
        openState: false,
        reservedHeight: Math.max(1, reservedHeight),
      });
    }
    const heights = {};
    for (const unit of units) {
      if (unit.type === 'goal') {
        const wrapper = unitEls.get(unit.id);
        heights[unit.id] = wrapper ? (wrapper.offsetHeight || 34) : 34;
      } else if (unit.type === 'stack') {
        const info = stackInfos.get(unit.id);
        heights[unit.id] = info ? info.reservedHeight : 130;
      } else {
        const shell = nodeEls.get(unit.blockIds[0]);
        heights[unit.id] = shell ? (shell.offsetHeight || 130) : 130;
      }
    }
    layoutData = YAH.layout.placeUnits(units, heights, { gap: YAH.layout.EDGE_GAP });
    layoutData.units = units;
    layoutData.unitByBlock = unitByBlock;
    layoutData.stackInfos = stackInfos;
    layoutData.goalInfos = goalInfos;

    for (const unit of units) {
      const pos = layoutData.positions.get(unit.id);
      if (!pos) continue;
      if (unit.type === 'goal') {
        const wrapper = unitEls.get(unit.id);
        if (!wrapper) continue;
        wrapper.style.left = `${pos.x}px`;
        wrapper.style.top = `${pos.y}px`;
        wrapper.style.width = `${pos.width}px`;
        continue;
      }
      if (unit.type === 'stack') {
        const wrapper = unitEls.get(unit.id);
        if (!wrapper) continue;
        const info = stackInfos.get(unit.id);
        wrapper.style.left = `${pos.x}px`;
        wrapper.style.top = `${pos.y}px`;
        wrapper.style.width = `${NODE_W}px`;
        wrapper.style.height = `${pos.height}px`;
        wrapper.dataset.count = String(unit.blockIds.length);
        wrapper.classList.toggle('stack-open', !!(info && info.openState));
        wrapper.classList.toggle('stack-collapsed', !!(info && info.collapsed));
        let more = wrapper.querySelector(':scope > .stack-more');
        if (info?.collapsed) {
          if (!more) {
            more = document.createElement('button');
            more.type = 'button';
            more.className = 'stack-more';
            // Stop the canvas marquee/pan handler from capturing the pointer:
            // otherwise the real pointerup/click is retargeted to the viewport
            // and the circle appears to do nothing when clicked.
            more.addEventListener('pointerdown', ev => ev.stopPropagation());
            more.addEventListener('mousedown', ev => ev.stopPropagation());
            // A single click does nothing; only double-click opens the folded layer.
            more.addEventListener('click', ev => {
              ev.preventDefault();
              ev.stopPropagation();
            });
            more.addEventListener('dblclick', ev => {
              ev.preventDefault();
              ev.stopPropagation();
              const unitId = more.dataset.unitId || '';
              enterFoldedView(unitId);
            });
            wrapper.appendChild(more);
          }
          more.dataset.unitId = unit.id;
          more.innerHTML = `<span>${info.omittedCount}</span>`;
          more.title = `查看被折叠的 ${info.omittedCount} 个节点`;
          more.setAttribute('aria-label', `查看被折叠的 ${info.omittedCount} 个节点`);
          more.style.display = 'flex';
        } else if (more) {
          more.remove();
        }
        for (const sheet of info?.sheets || []) {
          if (!sheet.shell) continue;
          sheet.shell.style.left = '0px';
          sheet.shell.style.removeProperty('top');
          sheet.shell.classList.remove('stack-expanded');
        }
      } else {
        const el = nodeEls.get(unit.blockIds[0]);
        if (!el) continue;
        el.style.left = `${pos.x}px`;
        el.style.top = `${pos.y}px`;
        el.style.width = `${pos.width || NODE_W}px`;
      }
    }

    const activeUnitIds = new Set(units.map(unit => unit.id));
    for (const [unitId, wrapper] of [...unitEls]) {
      if (activeUnitIds.has(unitId)) continue;
      wrapper.remove();
      unitEls.delete(unitId);
    }
    for (const [id, el] of [...nodeEls]) {
      if (seenBlocks.has(id)) continue;
      el.remove();
      nodeEls.delete(id);
      stackOpenIds.delete(id);
    }
    updateFloatingToolbar();
    world.style.width = `${layoutData.width}px`;
    world.style.height = `${layoutData.height}px`;
    edgesEl.setAttribute('width', String(layoutData.width));
    edgesEl.setAttribute('height', String(layoutData.height));
    edgesEl.setAttribute('viewBox', `0 0 ${layoutData.width} ${layoutData.height}`);
    requestAnimationFrame(() => {
      drawEdges();
      if (!userMovedView && !preserveView) fitView();
      else applyTransform();
      // Draw once more on the next frame after the view transform / layout
      // has settled, so the stack's circle-to-sheet connector is always drawn
      // even on the first paint.
      scheduleDrawEdges();
    });
  }

  /* ---------------- pan / zoom / marquee ---------------- */
  function hideMarqueeBox() { marqueeBoxEl.classList.remove('active'); }
  function updateMarqueeBox(m) {
    marqueeBoxEl.style.left = `${m.x1}px`;
    marqueeBoxEl.style.top = `${m.y1}px`;
    marqueeBoxEl.style.width = `${m.x2 - m.x1}px`;
    marqueeBoxEl.style.height = `${m.y2 - m.y1}px`;
    marqueeBoxEl.classList.add('active');
  }
  function cancelMarquee(ev) {
    if (!marquee) return;
    marquee = null;
    viewport.classList.remove('selecting');
    hideMarqueeBox();
    if (ev) { try { viewport.releasePointerCapture(ev.pointerId); } catch (_) {} }
  }
  function marqueeBlockIds(m) {
    const wx1 = (m.x1 - view.x) / view.scale;
    const wx2 = (m.x2 - view.x) / view.scale;
    const wy1 = (m.y1 - view.y) / view.scale;
    const wy2 = (m.y2 - view.y) / view.scale;
    const ids = [];
    for (const block of YAH.state.state.conversation?.blocks || []) {
      const box = nodeBox(block.id);
      if (!box) continue;
      if (box.x < wx2 && box.x + box.w > wx1 && box.y < wy2 && box.y + box.h > wy1) ids.push(block.id);
    }
    return ids;
  }

  viewport.addEventListener('mousedown', ev => { if (ev.button === 1) ev.preventDefault(); });
  viewport.addEventListener('auxclick', ev => { if (ev.button === 1) ev.preventDefault(); });
  viewport.addEventListener('wheel', ev => {
    if (!layoutData) return;
    ev.preventDefault();
    const rect = viewport.getBoundingClientRect();
    const mx = ev.clientX - rect.left;
    const my = ev.clientY - rect.top;
    const factor = Math.exp(-ev.deltaY * 0.0014);
    const nextScale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, view.scale * factor));
    const wx = (mx - view.x) / view.scale;
    const wy = (my - view.y) / view.scale;
    view.scale = nextScale;
    view.x = mx - wx * nextScale;
    view.y = my - wy * nextScale;
    userMovedView = true;
    applyTransform();
  }, { passive: false });
  viewport.addEventListener('pointerdown', ev => {
    if (ev.button === 1) {
      ev.preventDefault();
      hideMarqueeBox();
      drag = { x: ev.clientX, y: ev.clientY, vx: view.x, vy: view.y };
      viewport.classList.add('dragging');
      try { viewport.setPointerCapture(ev.pointerId); } catch (_) {}
      return;
    }
    if (ev.button !== 0) return;
    if (ev.target.closest('.node-shell, .stack-more')) return;
    const rect = viewport.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    marquee = {
      pointerId: ev.pointerId, rect,
      sx: ev.clientX - rect.left, sy: ev.clientY - rect.top,
      x1: 0, y1: 0, x2: 0, y2: 0,
      additive: ev.ctrlKey || ev.metaKey || ev.shiftKey,
      moved: false,
    };
    try { viewport.setPointerCapture(ev.pointerId); } catch (_) {}
  });
  viewport.addEventListener('pointermove', ev => {
    if (drag) {
      const dx = ev.clientX - drag.x;
      const dy = ev.clientY - drag.y;
      view.x = drag.vx + dx;
      view.y = drag.vy + dy;
      userMovedView = true;
      applyTransform();
      return;
    }
    if (!marquee) return;
    const px = ev.clientX - marquee.rect.left;
    const py = ev.clientY - marquee.rect.top;
    if (!marquee.moved && Math.hypot(px - marquee.sx, py - marquee.sy) > 3) {
      marquee.moved = true;
      viewport.classList.add('selecting');
    }
    if (!marquee.moved) return;
    marquee.x1 = Math.min(marquee.sx, px);
    marquee.y1 = Math.min(marquee.sy, py);
    marquee.x2 = Math.max(marquee.sx, px);
    marquee.y2 = Math.max(marquee.sy, py);
    updateMarqueeBox(marquee);
  });
  const endPointer = ev => {
    if (drag) {
      drag = null;
      viewport.classList.remove('dragging');
      try { viewport.releasePointerCapture(ev.pointerId); } catch (_) {}
      return;
    }
    if (!marquee) return;
    const m = marquee;
    cancelMarquee(ev);
    clearAuxSelection();
    if (m.moved) callbacks.onMarqueeSelect(marqueeBlockIds(m), { additive: m.additive });
    else callbacks.onClearSelection?.();
  };
  viewport.addEventListener('pointerup', endPointer);
  viewport.addEventListener('pointercancel', endPointer);

  /* ---------------- agent drag & drop: dragging an Agent creates a new session ---------------- */
  const AGENT_DRAG_TYPE = 'application/x-yah-agent';
  function hasAgentDrag(ev) {
    return Array.from(ev.dataTransfer?.types || []).includes(AGENT_DRAG_TYPE);
  }
  viewport.addEventListener('dragenter', ev => {
    if (!hasAgentDrag(ev)) return;
    ev.preventDefault();
    viewport.classList.add('agent-drop');
  });
  viewport.addEventListener('dragover', ev => {
    if (!hasAgentDrag(ev)) return;
    ev.preventDefault();
    ev.dataTransfer.dropEffect = 'copy';
    viewport.classList.add('agent-drop');
  });
  viewport.addEventListener('dragleave', ev => {
    if (ev.target === viewport || !viewport.contains(ev.relatedTarget)) viewport.classList.remove('agent-drop');
  });
  viewport.addEventListener('drop', ev => {
    if (!hasAgentDrag(ev)) return;
    ev.preventDefault();
    viewport.classList.remove('agent-drop');
    let payload = null;
    try { payload = JSON.parse(ev.dataTransfer.getData(AGENT_DRAG_TYPE) || '{}'); } catch (_) { payload = null; }
    if (!payload?.agentId) return;
    callbacks.onDropAgent?.(String(payload.agentId), String(payload.agentName || payload.agentId));
  });

  window.addEventListener('resize', () => {
    if (!layoutData) return;
    drawEdges();
    if (!userMovedView) fitView();
    else applyTransform();
  });

  YAH.canvas = { configure, render, renderStatusPill, resetView, refit, highlightBlock, applyTransform, getView, restoreView, focusBlock, releaseStackSheet, setThreadSelection, refreshFloatingToolbar: updateFloatingToolbar, openReport: openReportFor };
})();
