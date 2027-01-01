'use strict';

(function () {
  const TMF = (window.TMF = window.TMF || {});
  const api = TMF.api;
  const params = new URLSearchParams(location.search);
  const blockId = params.get('blockId') || '';

  const viewport = document.getElementById('compact-viewport');
  const world = document.getElementById('compact-world');
  const edgesEl = document.getElementById('compact-edges');
  const nodesEl = document.getElementById('compact-nodes');
  const emptyEl = document.getElementById('compact-empty');
  const captionEl = document.getElementById('compact-caption');

  const MIN_SCALE = 0.12;
  const MAX_SCALE = 2.5;
  const NODE_H_FALLBACK = 150;

  let compact = null;
  let blocks = [];
  let layoutData = null;
  let view = { x: 0, y: 0, scale: 1 };
  let drag = null;
  const nodeEls = new Map();

  /* ---------------- window chrome ---------------- */
  function setupChrome() {
    if (window.tmf || params.get('shell') === 'electron') document.body.classList.add('electron');
    const syncMaximized = () => {
      if (!window.tmf?.isMaximized) return;
      Promise.resolve(window.tmf.isMaximized()).then(maximized => {
        const next = !!maximized;
        if (document.body.classList.contains('window-maximized') === next) return;
        document.body.classList.toggle('window-maximized', next);
        requestAnimationFrame(() => { if (layoutData) fitView(); });
      }).catch(() => {});
    };
    syncMaximized();
    window.tmf?.onWindowActivity?.(syncMaximized);
    document.getElementById('win-min')?.addEventListener('click', () => window.tmf?.minimize?.());
    document.getElementById('win-max')?.addEventListener('click', () => window.tmf?.maximize?.());
    document.getElementById('win-close')?.addEventListener('click', () => {
      if (window.tmf?.close) window.tmf.close();
      else window.close();
    });
    document.addEventListener('contextmenu', ev => ev.preventDefault());
    window.addEventListener('contextmenu', ev => ev.preventDefault());
  }

  /* ---------------- node card ---------------- */
  function roleOf(block, allBlocks) { return TMF.nodeCard.roleOf(block, allBlocks); }
  function nodeMarkup(block, role, allBlocks) { return TMF.nodeCard.markup(block, role, allBlocks); }

  /* ---------------- layout / edges ---------------- */
  function nodeBox(id) {
    const pos = layoutData?.positions.get(id);
    if (!pos) return null;
    const el = nodeEls.get(id);
    const h = el ? (el.offsetHeight || NODE_H_FALLBACK) : NODE_H_FALLBACK;
    const w = layoutData.nodeWidth;
    return { pos, x: pos.x, y: pos.y, w, h, cx: pos.x + w / 2, bottom: pos.y + h };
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
    return `${d} L ${last.x} ${last.y}`;
  }
  function edgePoints(edge) {
    const a = nodeBox(edge.from);
    const b = nodeBox(edge.to);
    if (!a || !b) return null;
    if (edge.type === 'branch') {
      const busY = b.y - 20;
      return [{ x: a.cx, y: a.bottom + 1 }, { x: a.cx, y: busY }, { x: b.cx, y: busY }, { x: b.cx, y: b.y - 3 }];
    }
    if (Math.abs(a.cx - b.cx) < 1) return [{ x: a.cx, y: a.bottom + 1 }, { x: a.cx, y: b.y - 3 }];
    const midY = (a.bottom + b.y) / 2;
    return [{ x: a.cx, y: a.bottom + 1 }, { x: a.cx, y: midY }, { x: b.cx, y: midY }, { x: b.cx, y: b.y - 3 }];
  }
  function drawEdges() {
    if (!layoutData) { edgesEl.innerHTML = ''; return; }
    const order = { branch: 0, main: 1 };
    const edges = (layoutData.edges || []).slice().sort((a, b) => (order[a.type] ?? 3) - (order[b.type] ?? 3));
    const byId = new Map(blocks.map(block => [block.id, block]));
    const colors = TMF.worktreeColors ? TMF.worktreeColors.assign(blocks) : new Map();
    edgesEl.innerHTML = edges.map(edge => {
      const pts = edgePoints(edge);
      if (!pts) return '';
      const color = TMF.worktreeColors ? TMF.worktreeColors.edgeColor(edge, byId, colors) : '';
      const style = color ? ` style="--edge-color:${color}"` : '';
      return `<path class="edge-path ${edge.type || 'main'}" d="${roundedPath(pts, edge.type === 'main' ? 0 : 8)}"${style} />`;
    }).join('');
  }
  function getBounds() {
    const ids = layoutData ? [...layoutData.positions.keys()] : [];
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const id of ids) {
      const box = nodeBox(id);
      if (!box) continue;
      minX = Math.min(minX, box.x);
      minY = Math.min(minY, box.y);
      maxX = Math.max(maxX, box.x + box.w);
      maxY = Math.max(maxY, box.bottom);
    }
    if (!Number.isFinite(minX)) return { minX: 0, minY: 0, maxX: 1, maxY: 1 };
    return { minX, minY, maxX, maxY };
  }

  /* ---------------- pan / zoom ---------------- */
  function applyTransform() {
    const tx = Math.round(view.x);
    const ty = Math.round(view.y);
    world.style.transform = `translate(${tx}px, ${ty}px) scale(${view.scale})`;
    viewport.style.backgroundPosition = `${tx}px ${ty}px`;
  }
  function fitView() {
    if (!layoutData || !viewport.clientWidth || !viewport.clientHeight) return;
    const W = viewport.clientWidth;
    const H = viewport.clientHeight;
    const bounds = getBounds();
    const bw = Math.max(1, bounds.maxX - bounds.minX);
    const bh = Math.max(1, bounds.maxY - bounds.minY);
    const leftPad = 32, rightPad = 32, topPad = 54, bottomPad = 32;
    const availW = Math.max(80, W - leftPad - rightPad);
    const availH = Math.max(80, H - topPad - bottomPad);
    view.scale = Math.max(MIN_SCALE, Math.min(1.15, availW / bw, availH / bh));
    view.x = leftPad + (availW - bw * view.scale) / 2 - bounds.minX * view.scale;
    view.y = topPad + (availH - bh * view.scale) / 2 - bounds.minY * view.scale;
    applyTransform();
  }
  viewport.addEventListener('pointerdown', ev => {
    if (ev.button !== 0 && ev.button !== 1) return;
    if (ev.button === 1) ev.preventDefault();
    ev.preventDefault();
    drag = { pointerId: ev.pointerId, x: ev.clientX, y: ev.clientY, vx: view.x, vy: view.y, moved: false };
    viewport.classList.add('dragging');
    try { viewport.setPointerCapture(ev.pointerId); } catch (_) {}
  });
  viewport.addEventListener('pointermove', ev => {
    if (!drag || ev.pointerId !== drag.pointerId) return;
    const dx = ev.clientX - drag.x;
    const dy = ev.clientY - drag.y;
    if (Math.abs(dx) + Math.abs(dy) > 2) drag.moved = true;
    view.x = drag.vx + dx;
    view.y = drag.vy + dy;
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
    if (!layoutData) return;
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
  window.addEventListener('resize', () => {
    if (!layoutData) return;
    fitView();
  });

  /* ---------------- data / render ---------------- */
  function showEmpty(message) {
    layoutData = null;
    blocks = [];
    nodeEls.clear();
    nodesEl.innerHTML = '';
    edgesEl.innerHTML = '';
    emptyEl.textContent = message || 'No compact nodes';
    emptyEl.classList.remove('hidden');
    world.style.width = '0px';
    world.style.height = '0px';
  }
  function render() {
    nodeEls.clear();
    nodesEl.innerHTML = '';
    edgesEl.innerHTML = '';
    if (!blocks.length) {
      const count = Array.isArray(compact?.compactSkills) ? compact.compactSkills.length : 0;
      captionEl.textContent = compact ? `Compact nodes · ${count} Compact Skills · 0 compact nodes` : '';
      showEmpty('No compact nodes');
      return;
    }
    emptyEl.classList.add('hidden');
    layoutData = TMF.layout.compute(blocks);
    const width = Math.max(1, layoutData.width);
    const height = Math.max(1, layoutData.height);
    world.style.width = `${width}px`;
    world.style.height = `${height}px`;
    edgesEl.setAttribute('width', String(width));
    edgesEl.setAttribute('height', String(height));
    edgesEl.setAttribute('viewBox', `0 0 ${width} ${height}`);
    for (const block of blocks) {
      const pos = layoutData.positions.get(block.id);
      if (!pos) continue;
      const el = document.createElement('div');
      const role = roleOf(block, blocks);
      el.dataset.id = block.id;
      el.className = `node status-${block.status} role-${role}`;
      el.style.width = `${layoutData.nodeWidth}px`;
      el.style.left = `${pos.x}px`;
      el.style.top = `${pos.y}px`;
      el.innerHTML = nodeMarkup(block, role, blocks);
      nodesEl.appendChild(el);
      nodeEls.set(block.id, el);
    }
    drawEdges();
    const count = Array.isArray(compact?.compactSkills) ? compact.compactSkills.length : 0;
    const names = (compact?.compactSkills || []).map(row => row.name).filter(Boolean);
    const nameText = names.length ? ` (${names.slice(0, 2).join(' / ')}${names.length > 2 ? ` +${names.length - 2} more` : ''})` : '';
    captionEl.textContent = `Compact nodes · ${count} Compact Skills${nameText} · ${blocks.length} compact nodes`;
    fitView();
  }
  async function load() {
    if (!blockId) { showEmpty('—'); return; }
    try {
      const res = await api.getCompactedBlocks(blockId);
      compact = res.compact || null;
      blocks = Array.isArray(res.blocks) ? res.blocks : [];
      document.title = 'Compact Nodes';
      render();
    } catch (error) {
      showEmpty(error?.message || 'Failed to load');
    }
  }

  const loadingEl = document.createElement('div');
  loadingEl.className = 'compact-loading';
  loadingEl.innerHTML = `<div class="sk-stack" style="width:min(340px, 70vw)"><div class="sk-card"><div class="sk-line lg" style="width:62%"></div><div class="sk-line" style="width:44%"></div><div class="sk-line sm" style="width:92%"></div><div class="sk-line sm" style="width:72%"></div></div><div class="sk-card"><div class="sk-line lg" style="width:52%"></div><div class="sk-line" style="width:38%"></div><div class="sk-line sm" style="width:88%"></div></div></div>`;
  document.getElementById('compact-canvas-wrap')?.appendChild(loadingEl);

  function signalReady() {
    try {
      if (TMF.perf?.contentReady) TMF.perf.contentReady();
      else window.tmf?.contentReady?.({ page: 'compact' });
    } catch (_) {}
  }
  setupChrome();
  TMF.perf?.mark?.('compact-skeleton');
  TMF.perf?.paint?.('first-paint');
  load().finally(() => { loadingEl.remove(); signalReady(); });
  api.subscribeEvents(event => {
    if (!event) return;
    if (event.type === 'block' && event.block?.id === blockId) load();
    else if (event.type === 'blocks.archived' && event.compactId === blockId) load();
    else if (event.type === 'blocks.deleted' && (event.blockIds || []).includes(blockId)) {
      compact = null;
      showEmpty('Compact node deleted');
      captionEl.textContent = '';
    }
  });
})();
