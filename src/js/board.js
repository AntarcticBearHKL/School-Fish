'use strict';

// Project-level collaboration board (right panel): report cards dragged from
// any task's chain, freehand pen strokes, and human annotation notes that can
// be sent to the Agent as a new requirement in the linked task.
(function () {
  const SFH = (window.SFH = window.SFH || {});
  const api = SFH.api;
  const { esc } = SFH.dom;

  const surface = document.getElementById('board-surface');
  const worldEl = document.getElementById('board-world');
  const zoomLayerEl = document.getElementById('board-zoom-layer');
  const itemsEl = document.getElementById('board-items');
  const drawLayer = document.getElementById('board-draw-layer');
  const emptyEl = document.getElementById('board-empty');
  const marqueeEl = document.getElementById('board-marquee');
  const zoomBtn = document.getElementById('board-zoom');
  const toolBtns = document.querySelectorAll('.board-tool[data-board-tool]');
  const actionBtns = document.querySelectorAll('.board-tool[data-board-action]');

  const MIN_SCALE = 0.12;
  const MAX_SCALE = 2.5;
  const VIEW_KEY_PREFIX = 'sfh.boardView.';
  const CARD_BOX = {
    report: { width: 268, height: 168, minWidth: 180, minHeight: 110 },
    note: { width: 236, height: 132, minWidth: 150, minHeight: 92 },
    design: { width: 560, height: 560, minWidth: 320, minHeight: 280 },
  };
  const RESIZE_HANDLES = ['n', 'e', 's', 'w', 'ne', 'nw', 'se', 'sw'];

  let callbacks = {};
  let projectId = '';
  let loaded = false;
  let items = [];
  const itemEls = new Map();
  const itemSigs = new Map();
  let strokeSig = '';
  let activeTool = 'select';
  let dragState = null;
  let resizeState = null;
  let panState = null;
  let designDragState = null;
  let marquee = null;
  let drawing = null;
  let selectedItemIds = new Set();
  let view = { x: 0, y: 0, scale: 1 };
  let viewProjectId = '';
  let viewFromStorage = false;
  let refreshTimer = 0;
  let pendingRerender = false;
  let clearing = false;
  let noteSaveTimers = new Map();
  let noteSavePromises = new Map();
  const designVersionByItem = new Map();
  const designLatestSeen = new Map();
  const designReviewSeen = new Map();
  const designReviewStates = new Map();

  function configure(next) {
    callbacks = { ...callbacks, ...(next || {}) };
  }

  function currentProjectId() {
    const state = SFH.state.state;
    return String(state.activeProjectId || state.conversation?.projectId || state.projects?.[0]?.id || '');
  }

  function activeConversationId() {
    return String(SFH.state.state.activeConversationId || SFH.state.state.conversation?.id || '');
  }

  // Bottom-center board popups were removed; errors are logged instead.
  function toast(text, tone = 'error') {
    if (tone === 'error' && text) console.error(String(text));
  }

  function isEditingNote() {
    return !!(document.activeElement && document.activeElement.closest && document.activeElement.closest('.board-note-text'));
  }

  function isEditingDesign() {
    const active = document.activeElement;
    if (!active || !active.matches) return false;
    return !!(active.matches('.design-review-input, .design-annot-input') || active.closest('.design-annot-popover'));
  }

  function cardBoxOf(item, kind) {
    const data = item?.data || {};
    const defaults = CARD_BOX[kind] || CARD_BOX.report;
    const rawX = Number(data.x);
    const rawY = Number(data.y);
    const rawWidth = Number(data.width);
    const rawHeight = Number(data.height);
    return {
      x: Number.isFinite(rawX) ? rawX : 42,
      y: Number.isFinite(rawY) ? rawY : 42,
      width: Math.max(defaults.minWidth, Number.isFinite(rawWidth) && rawWidth > 0 ? rawWidth : defaults.width),
      height: Math.max(defaults.minHeight, Number.isFinite(rawHeight) && rawHeight > 0 ? rawHeight : defaults.height),
    };
  }

  function resizeHandlesHtml() {
    return RESIZE_HANDLES.map(dir => `<span class="board-resize-handle dir-${dir}" data-board-resize="${dir}" aria-hidden="true"></span>`).join('');
  }

  function beginResize(ev, handle) {
    const el = handle.closest('[data-item-id]');
    const itemId = el?.dataset.itemId || '';
    const item = items.find(it => it.id === itemId);
    if (!el || !item) return;
    const kind = item.kind || el.dataset.kind || 'report';
    const defaults = CARD_BOX[kind] || CARD_BOX.report;
    ev.preventDefault();
    ev.stopPropagation();
    selectItem(itemId);
    const box = cardBoxOf(item, kind);
    const startWidth = parseFloat(el.style.width) || box.width;
    const startHeight = parseFloat(el.style.height) || box.height;
    resizeState = {
      pointerId: ev.pointerId,
      dir: handle.dataset.boardResize || 'se',
      itemId,
      kind,
      el,
      sx: ev.clientX,
      sy: ev.clientY,
      startX: box.x,
      startY: box.y,
      startWidth,
      startHeight,
      minWidth: defaults.minWidth,
      minHeight: defaults.minHeight,
      moved: false,
    };
    surface?.classList.add('resizing');
    document.body.classList.add('board-resizing');
    document.body.dataset.boardResize = resizeState.dir;
    try { surface.setPointerCapture(ev.pointerId); } catch (_) {}
  }

  function endResizeUi(state) {
    if (state?.el) state.el.classList.remove('resizing');
    surface?.classList.remove('resizing');
    document.body.classList.remove('board-resizing');
    delete document.body.dataset.boardResize;
  }

  function snapTitle(block) {
    const meta = block.inputMeta || {};
    const raw = meta.question || meta.title || String(block.input || '').split(/\r?\n/).map(line => line.trim()).find(Boolean) || block.id || '';
    return SFH.nodeCard.cleanInline(raw).slice(0, 120) || 'Block';
  }

  function snapBody(block) {
    if (!block) return '';
    let source = '';
    if (block.status === 'done' && String(block.result || '').trim()) source = block.result;
    else if (String(block.summary || '').trim()) source = block.summary;
    else if (block.status !== 'done' && String(block.inputMeta?.question || '').trim()) source = block.inputMeta.question;
    else if (String(block.input || '').trim()) source = block.input;
    return SFH.nodeCard.cleanInline(source).slice(0, 180);
  }

  function reportSnapshot(block, existing = {}) {
    const meta = block.inputMeta || {};
    return {
      ...(existing || {}),
      blockId: block.id,
      conversationId: block.conversationId || existing.conversationId || '',
      title: snapTitle(block),
      body: snapBody(block),
      status: String(block.status || existing.status || ''),
      branch: String(meta.worktreeBranch || (meta.worktreeId ? `sfh/${meta.worktreeId}` : existing.branch || '')),
      roleLabel: block.kind === 'group' ? 'PARALLEL' : meta.agentId === 'orch' ? 'ORCH' : 'WORKER',
      blockKind: block.kind || existing.blockKind || 'task',
    };
  }

  function strokePath(points) {
    const list = Array.isArray(points) ? points : [];
    if (!list.length) return '';
    return `M ${Number(list[0][0]) || 0} ${Number(list[0][1]) || 0}` + list.slice(1).map(point => ` L ${Number(point[0]) || 0} ${Number(point[1]) || 0}`).join('');
  }

  function renderStrokes() {
    if (!drawLayer) return;
    const strokes = items.filter(item => item.kind === 'stroke');
    const sig = JSON.stringify(strokes.map(item => [item.id, item.updatedAt, item.data]));
    if (sig === strokeSig) return;
    strokeSig = sig;
    drawLayer.innerHTML = strokes.map(item => {
      const data = item.data || {};
      const d = strokePath(data.points);
      if (!d) return '';
      return `<path d="${d}" fill="none" stroke="${esc(data.color || '#d97757')}" stroke-width="${Number(data.width) || 2}" stroke-linecap="round" stroke-linejoin="round" data-stroke-id="${esc(item.id)}"/>`;
    }).join('');
  }

  function resetItemDom() {
    itemEls.clear();
    itemSigs.clear();
    strokeSig = '';
    if (itemsEl) itemsEl.innerHTML = '';
    if (drawLayer) drawLayer.innerHTML = '';
  }

  /* ---------------- viewport (pan / zoom) + selection ---------------- */
  function applyView() {
    // Pan with a plain translate; zoom with CSS zoom (not transform: scale) so
    // Chromium re-lays out and re-rasterizes every card, note and stroke at the
    // target scale — text stays crisp at any zoom level.
    const tx = Math.round(view.x);
    const ty = Math.round(view.y);
    if (worldEl) worldEl.style.transform = `translate(${tx}px, ${ty}px)`;
    if (zoomLayerEl) zoomLayerEl.style.zoom = String(view.scale);
    // The background grid keeps a fixed screen-space density (24px cells); it
    // shifts with panning for orientation but never scales with zoom.
    if (surface) surface.style.backgroundPosition = `${tx}px ${ty}px`;
    if (zoomBtn) zoomBtn.textContent = `${Math.round(view.scale * 100)}%`;
  }
  function loadView(pid) {
    viewProjectId = pid || '';
    viewFromStorage = false;
    let next = { x: 0, y: 0, scale: 1 };
    if (pid) {
      try {
        const raw = localStorage.getItem(VIEW_KEY_PREFIX + pid);
        if (raw) {
          const parsed = JSON.parse(raw);
          const x = Number(parsed?.x);
          const y = Number(parsed?.y);
          const scale = Number(parsed?.scale);
          if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(scale)) {
            next = { x, y, scale: Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale)) };
            viewFromStorage = true;
          }
        }
      } catch (_) {}
    }
    view = next;
    applyView();
  }
  function persistView() {
    if (!viewProjectId) return;
    try { localStorage.setItem(VIEW_KEY_PREFIX + viewProjectId, JSON.stringify(view)); } catch (_) {}
  }
  function resetView() {
    view = { x: 0, y: 0, scale: 1 };
    applyView();
    persistView();
  }
  function fitView() {
    if (!surface) return;
    const W = surface.clientWidth;
    const H = surface.clientHeight;
    if (!W || !H) return;
    const rect = surface.getBoundingClientRect();
    const boxes = [];
    for (const el of itemsEl?.querySelectorAll('[data-item-id]') || []) {
      const r = el.getBoundingClientRect();
      const x = (r.left - rect.left - view.x) / view.scale;
      const y = (r.top - rect.top - view.y) / view.scale;
      const w = r.width / view.scale;
      const h = r.height / view.scale;
      if (w > 0 && h > 0) boxes.push({ x, y, w, h });
    }
    for (const item of items) {
      if (item.kind !== 'stroke') continue;
      const points = Array.isArray(item.data?.points) ? item.data.points : [];
      if (!points.length) continue;
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const point of points) {
        const x = Number(point?.[0]) || 0;
        const y = Number(point?.[1]) || 0;
        minX = Math.min(minX, x); minY = Math.min(minY, y);
        maxX = Math.max(maxX, x); maxY = Math.max(maxY, y);
      }
      boxes.push({ x: minX, y: minY, w: Math.max(1, maxX - minX), h: Math.max(1, maxY - minY) });
    }
    if (!boxes.length) { resetView(); return; }
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const box of boxes) {
      minX = Math.min(minX, box.x); minY = Math.min(minY, box.y);
      maxX = Math.max(maxX, box.x + box.w); maxY = Math.max(maxY, box.y + box.h);
    }
    const bw = Math.max(1, maxX - minX);
    const bh = Math.max(1, maxY - minY);
    const pad = 40;
    const availW = Math.max(80, W - pad * 2);
    const availH = Math.max(80, H - pad * 2);
    const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, Math.min(1.15, availW / bw, availH / bh)));
    view = {
      x: Math.round(pad + (availW - bw * scale) / 2 - minX * scale),
      y: Math.round(pad + (availH - bh * scale) / 2 - minY * scale),
      scale,
    };
    applyView();
    persistView();
  }
  function clearSelection() {
    if (!selectedItemIds.size) return;
    selectedItemIds.clear();
    applySelection();
  }
  function selectItem(itemId, { additive = false } = {}) {
    if (!itemId) {
      if (!additive) clearSelection();
      return;
    }
    if (additive) {
      if (selectedItemIds.has(itemId)) selectedItemIds.delete(itemId);
      else selectedItemIds.add(itemId);
    } else if (!selectedItemIds.has(itemId)) {
      selectedItemIds.clear();
      selectedItemIds.add(itemId);
    }
    applySelection();
  }
  function setSelection(ids, { additive = false } = {}) {
    if (!additive) selectedItemIds = new Set();
    for (const id of ids || []) if (id) selectedItemIds.add(id);
    applySelection();
  }
  function applySelection() {
    if (!itemsEl) return;
    for (const el of itemsEl.querySelectorAll('[data-item-id]')) {
      el.classList.toggle('selected', selectedItemIds.has(el.dataset.itemId));
    }
  }
  function screenPoint(ev) {
    const rect = surface.getBoundingClientRect();
    return { x: ev.clientX - rect.left, y: ev.clientY - rect.top };
  }
  function zoomCanvasAt(px, py, deltaY) {
    const factor = Math.exp(-Number(deltaY || 0) * 0.0014);
    const nextScale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, view.scale * factor));
    if (nextScale === view.scale) return;
    const wx = (px - view.x) / view.scale;
    const wy = (py - view.y) / view.scale;
    view = { x: Math.round(px - wx * nextScale), y: Math.round(py - wy * nextScale), scale: nextScale };
    applyView();
    persistView();
  }
  function updatePanFrom(sx, sy) {
    if (!panState) return;
    const dx = sx - panState.sx;
    const dy = sy - panState.sy;
    if (!panState.moved && Math.hypot(dx, dy) < 2) return;
    panState.moved = true;
    view = { ...view, x: panState.vx + dx, y: panState.vy + dy };
    applyView();
  }
  function worldPoint(ev) {
    const p = screenPoint(ev);
    return { x: (p.x - view.x) / view.scale, y: (p.y - view.y) / view.scale };
  }
  zoomBtn?.addEventListener('click', ev => {
    ev.stopPropagation();
    fitView();
  });
  zoomBtn?.addEventListener('dblclick', ev => {
    ev.stopPropagation();
    resetView();
  });

  function renderReportCard(item) {
    const data = item.data || {};
    const snap = data.snapshot || {};
    const box = cardBoxOf(item, 'report');
    const running = snap.status === 'running' || snap.status === 'waiting' || snap.status === 'queued';
    const selected = selectedItemIds.has(item.id) ? ' selected' : '';
    return `<div class="board-card report${selected}" data-item-id="${esc(item.id)}" data-kind="report" data-conversation-id="${esc(snap.conversationId || item.conversationId || '')}" data-block-id="${esc(snap.blockId || item.blockId || '')}" style="left:${box.x}px;top:${box.y}px;width:${box.width}px;height:${box.height}px">
      <div class="board-card-head">
        <span class="board-card-kind">Report</span>
        ${running ? '<span class="board-card-running">Running</span>' : ''}
        <button class="board-card-task" type="button" data-board-task="${esc(snap.conversationId || item.conversationId || '')}" data-board-block="${esc(snap.blockId || item.blockId || '')}" title="Switch to this workspace and locate the Block">${esc(snap.taskTitle || data.taskTitle || 'Untitled Workspace')}</button>
        <button class="board-card-delete" type="button" data-board-delete title="Remove card from board (Block is kept)" aria-label="Remove card">×</button>
      </div>
      <div class="board-card-title">${esc(snap.title || snap.blockId || 'Block')}</div>
      <div class="board-card-body" data-wheel-scroll>${esc(snap.body || '')}</div>
      <div class="board-card-foot"><span class="mono">${esc(snap.blockId || item.blockId || '')}</span><span class="dot">·</span><span>${esc(snap.branch || '')}</span><span class="dot">·</span><span>Double-click to open Block</span></div>
      ${resizeHandlesHtml()}
    </div>`;
  }

  function annotationChipsHtml(annotations) {
    return (Array.isArray(annotations) ? annotations : []).map((a, index) => {
      if (a.type === 'draw') {
        const thumb = a.screenshot ? `<img src="${esc(a.screenshot)}" alt="">` : '';
        const label = `Drawing ${index + 1}${a.comment ? ` · ${a.comment.slice(0, 32)}` : ''}`;
        return `<span class="design-annot-chip draw">${thumb}<span class="design-annot-chip-text">${esc(label)}</span><button type="button" data-design-annot-remove="${index}" aria-label="Remove annotation">×</button></span>`;
      }
      const quote = a.selectedText ? `“${a.selectedText.slice(0, 28)}”` : 'Note';
      const comment = a.comment ? ` · ${a.comment.slice(0, 42)}` : '';
      return `<span class="design-annot-chip text"><span class="design-annot-chip-text">${esc(quote + comment)}</span><button type="button" data-design-annot-remove="${index}" aria-label="Remove annotation">×</button></span>`;
    }).join('');
  }

  function renderDesignPopoverHtml(popover) {
    const quote = String(popover?.text || '').slice(0, 180);
    return `<div class="design-annot-quote">${esc(quote || 'Selected text')}</div>
      <textarea class="design-annot-input" rows="2" placeholder="Add a comment…" spellcheck="false">${esc(popover?.comment || '')}</textarea>
      <div class="design-annot-actions">
        <button type="button" class="design-annot-cancel" data-design-annot-cancel>Cancel</button>
        <button type="button" class="design-annot-add" data-design-annot-add>Add annotation</button>
      </div>`;
  }

  function ensureDesignReviewState(item, design) {
    const review = design?.activeReview;
    if (!review || !review.blockId || !review.pendingId) return null;
    const key = `${review.blockId}:${review.pendingId}:${Number(review.version) || 0}`;
    let state = designReviewStates.get(item.id);
    if (!state || state.key !== key) {
      state = {
        itemId: item.id,
        key,
        blockId: review.blockId,
        pendingId: review.pendingId,
        designId: design.id,
        annotations: [],
        instruction: '',
        drawMode: false,
        sending: false,
        popover: null,
        error: '',
        stroke: null,
      };
      designReviewStates.set(item.id, state);
    }
    return state;
  }

  function renderDesignCard(item) {
    const data = item.data || {};
    const design = data.design || {};
    const designId = String(design.id || data.designId || '').trim();
    if (!designId) return '';
    const box = cardBoxOf(item, 'design');
    const latestVersion = Number(design.latestVersion) || 1;
    const versions = Array.isArray(design.versions) && design.versions.length
      ? design.versions
      : [{ version: latestVersion }];
    const seenLatest = designLatestSeen.get(item.id);
    if (seenLatest !== latestVersion) {
      designLatestSeen.set(item.id, latestVersion);
      designVersionByItem.set(item.id, latestVersion);
    }
    const review = design.activeReview || null;
    const reviewKey = review ? `${review.pendingId}:${Number(review.version) || 0}` : '';
    if (review && designReviewSeen.get(item.id) !== reviewKey) {
      designReviewSeen.set(item.id, reviewKey);
      const rv = Number(review.version) || latestVersion;
      if (versions.some(v => Number(v.version) === rv)) designVersionByItem.set(item.id, rv);
    }
    if (!review) designReviewSeen.delete(item.id);
    let selectedVersion = Number(designVersionByItem.get(item.id)) || latestVersion;
    if (!versions.some(v => Number(v.version) === selectedVersion)) selectedVersion = latestVersion;
    const state = review ? ensureDesignReviewState(item, design) : null;
    const versionOptions = versions.map(v => {
      const n = Number(v.version) || 0;
      const tags = n === latestVersion ? ' · Latest' : '';
      return `<option value="${n}"${n === selectedVersion ? ' selected' : ''}>v${n}${tags}</option>`;
    }).join('');
    const previewSrc = `/api/designs/${encodeURIComponent(designId)}/preview?version=${selectedVersion}&bridge=1${review ? '&annotate=1' : ''}`;
    const chipsHtml = annotationChipsHtml(state?.annotations || []);
    const selected = selectedItemIds.has(item.id) ? ' selected' : '';
    return `<div class="board-card design${review ? ' reviewing' : ''}${state?.drawMode ? ' drawing' : ''}${selected}" data-item-id="${esc(item.id)}" data-kind="design" data-design-id="${esc(designId)}" data-conversation-id="${esc(design.conversationId || data.conversationId || '')}" style="left:${box.x}px;top:${box.y}px;width:${box.width}px;height:${box.height}px">
      <div class="design-window" data-design-window>
        <div class="design-frame-wrap">
          <iframe class="design-frame" src="${previewSrc}" sandbox="allow-scripts allow-forms allow-modals allow-popups" title="${esc((design.title || 'Design') + ' preview')}" loading="lazy"></iframe>
          <canvas class="design-draw-layer" data-design-draw-layer></canvas>
          <div class="design-window-controls">
            <select class="design-version-select" data-design-version="${esc(item.id)}" title="Version" aria-label="Preview version">${versionOptions}</select>
            <button class="design-window-close" type="button" data-design-close="${esc(item.id)}" title="Close" aria-label="Close design window">×</button>
          </div>
          <div class="design-annot-popover" data-design-annot-popover${state?.popover ? '' : ' hidden'}>${state?.popover ? renderDesignPopoverHtml(state.popover) : ''}</div>
          ${review ? `<div class="design-review-bar" data-design-bar>
            <div class="design-review-chips" data-design-chips${chipsHtml ? '' : ' hidden'}>${chipsHtml}</div>
            <div class="design-review-row">
              <button class="design-draw-toggle${state?.drawMode ? ' active' : ''}" type="button" data-design-draw-toggle="${esc(item.id)}" title="Draw on the page — a screenshot is attached automatically" aria-pressed="${state?.drawMode ? 'true' : 'false'}"><span class="design-draw-icon">✎</span><span class="design-draw-label">${state?.drawMode ? 'Done' : 'Draw'}</span></button>
              <textarea class="design-review-input" data-design-comment="${esc(item.id)}" rows="1" placeholder="Describe changes… (Enter to send, Shift+Enter for a new line)" spellcheck="false">${esc(state?.instruction || '')}</textarea>
              <button class="design-review-send" type="button" data-design-send="${esc(item.id)}"${state?.sending ? ' disabled' : ''}>Send</button>
            </div>
            <div class="design-review-error" data-design-error${state?.error ? '' : ' hidden'}>${esc(state?.error || '')}</div>
          </div>` : ''}
        </div>
      </div>
      ${resizeHandlesHtml()}
    </div>`;
  }

  function renderNote(item) {
    const data = item.data || {};
    const box = cardBoxOf(item, 'note');
    const sent = data.sent === true;
    const text = String(data.text || '');
    const hasText = !!text.trim();
    const selected = selectedItemIds.has(item.id) ? ' selected' : '';
    return `<div class="board-note${sent ? ' sent' : ''}${selected}" data-item-id="${esc(item.id)}" data-kind="note" data-conversation-id="${esc(item.conversationId || '')}" style="left:${box.x}px;top:${box.y}px;width:${box.width}px;height:${box.height}px">
      <div class="board-note-head"><i></i><span>Your Note</span><button class="board-card-delete" type="button" data-board-delete title="Delete note" aria-label="Delete note">×</button></div>
      <div class="board-note-text${hasText ? '' : ' empty'}" contenteditable="${sent ? 'false' : 'true'}" spellcheck="false" data-placeholder="Write down your thoughts..." data-note-id="${esc(item.id)}" data-wheel-scroll>${esc(text)}</div>
      <div class="board-note-foot">
        ${sent ? '<span class="board-note-sent">Sent to Agent</span>' : `<button class="board-send-btn" type="button" data-board-send${hasText ? '' : ' disabled'}>Send to Agent</button>`}
        <span class="board-note-tag">${esc(data.taskTitle || (item.conversationId ? 'Workspace' : ''))}</span>
      </div>
      ${resizeHandlesHtml()}
    </div>`;
  }

  function renderItems() {
    if (!itemsEl) return;
    if (isEditingNote() || isEditingDesign() || dragState || designDragState || resizeState || marquee) {
      pendingRerender = true;
      renderStrokes();
      return;
    }
    pendingRerender = false;
    for (const id of [...selectedItemIds]) {
      if (!items.some(item => item.id === id)) selectedItemIds.delete(id);
    }
    const visible = items.filter(item => item.kind === 'report' || item.kind === 'note' || item.kind === 'design');
    const seen = new Set();
    for (const item of visible) {
      seen.add(item.id);
      const sig = JSON.stringify([item.id, item.updatedAt, item.data]);
      const existing = itemEls.get(item.id);
      if (existing && existing.isConnected && itemSigs.get(item.id) === sig) continue;
      const html = item.kind === 'report' ? renderReportCard(item) : item.kind === 'design' ? renderDesignCard(item) : renderNote(item);
      if (!html) continue;
      const template = document.createElement('template');
      template.innerHTML = html.trim();
      const next = template.content.firstElementChild;
      if (!next) continue;
      if (existing && existing.parentNode === itemsEl) existing.replaceWith(next);
      else itemsEl.appendChild(next);
      itemEls.set(item.id, next);
      itemSigs.set(item.id, sig);
    }
    for (const [id, el] of [...itemEls.entries()]) {
      if (seen.has(id)) continue;
      el.remove();
      itemEls.delete(id);
      itemSigs.delete(id);
      designReviewStates.delete(id);
      designVersionByItem.delete(id);
      designLatestSeen.delete(id);
      designReviewSeen.delete(id);
    }
    applySelection();
    renderStrokes();
    for (const [id, state] of designReviewStates) {
      if (state.popover && itemEls.has(id)) renderDesignPopover(id);
    }
    if (emptyEl) emptyEl.hidden = items.length > 0;
  }

  async function load(force = false) {
    const pid = currentProjectId();
    if (!pid) {
      projectId = '';
      loaded = false;
      items = [];
      selectedItemIds.clear();
      if (viewProjectId) loadView('');
      resetItemDom();
      if (emptyEl) emptyEl.hidden = true;
      return;
    }
    if (!force && pid === projectId && loaded) { renderItems(); return; }
    if (pid !== projectId) {
      // Never leave another project's cards on screen while the new board loads.
      projectId = pid;
      loaded = false;
      items = [];
      selectedItemIds.clear();
      if (resizeState) { endResizeUi(resizeState); resizeState = null; }
      dragState = null;
      panState = null;
      designDragState = null;
      marquee = null;
      drawing = null;
      surface?.classList.remove('panning', 'selecting', 'resizing');
      if (marqueeEl) marqueeEl.classList.remove('active');
      loadView(pid);
      resetItemDom();
      if (emptyEl) emptyEl.hidden = true;
    }
    try {
      const res = await api.getBoard(pid);
      if (currentProjectId() !== pid) return;
      projectId = pid;
      loaded = true;
      items = Array.isArray(res?.items) ? res.items : [];
      renderItems();
      if (!viewFromStorage) {
        if (items.length) fitView();
        viewFromStorage = true;
      }
    } catch (error) {
      if (pid === currentProjectId()) toast(error.message || 'Failed to load board');
    }
  }

  function render(force = false) {
    return load(force === true);
  }

  function refresh() {
    return load(true);
  }

  function scheduleRefresh() {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      if (dragState || resizeState || drawing || marquee || isEditingNote() || isEditingDesign()) { pendingRerender = true; return; }
      load(true);
    }, 160);
  }

  function onBoardEvent(pid) {
    if (!pid || pid !== projectId || pid !== currentProjectId()) return;
    scheduleRefresh();
  }

  function onDesignEvent() {
    if (!projectId || projectId !== currentProjectId()) return;
    scheduleRefresh();
  }

  function onBlockUpdate(block) {
    if (!block || !projectId) return;
    let changed = false;
    for (const item of items) {
      if (item.kind !== 'report' || item.blockId !== block.id) continue;
      const data = item.data || {};
      data.snapshot = reportSnapshot(block, data.snapshot || {});
      // If the task title changed, keep it while refreshing fields.
      const convTitle = (SFH.state.state.projects || [])
        .flatMap(project => project.roots || [])
        .find(root => root.id === block.conversationId)?.title;
      if (convTitle) data.snapshot.taskTitle = convTitle;
      item.data = data;
      changed = true;
    }
    if (changed) renderItems();
  }

  /* ---------------- board tools ---------------- */
  function setTool(tool) {
    activeTool = tool;
    toolBtns.forEach(btn => btn.classList.toggle('active', btn.dataset.boardTool === tool));
    if (surface) surface.dataset.tool = tool;
  }
  toolBtns.forEach(btn => {
    btn.addEventListener('click', ev => {
      ev.stopPropagation();
      setTool(btn.dataset.boardTool || 'select');
    });
  });
  const CLEAR_ACTIONS = {
    'clear-strokes': { kinds: ['stroke'], message: 'Strokes cleared' },
    'clear-notes': { kinds: ['note'], message: 'Notes and text deleted' },
    'clear-reports': { kinds: ['report'], message: 'All report cards cleared' },
    'clear-all': { kinds: ['report', 'note', 'stroke'], message: 'Board cleared' },
  };
  async function clearBoardItems(kinds, message) {
    const pid = projectId || currentProjectId();
    if (!pid || clearing) return;
    if (!items.some(item => kinds.includes(item.kind))) {
      toast('Nothing to clear on the board', 'info');
      return;
    }
    if (isEditingNote()) document.activeElement?.blur?.();
    clearing = true;
    try {
      const res = await api.clearBoardItems(pid, kinds);
      if (currentProjectId() !== pid) return;
      items = Array.isArray(res?.items) ? res.items : items.filter(item => !kinds.includes(item.kind));
      for (const id of [...selectedItemIds]) {
        if (!items.some(item => item.id === id)) selectedItemIds.delete(id);
      }
      renderItems();
      toast(message, 'success');
    } catch (error) {
      toast(error.message || 'Clear failed');
    } finally {
      clearing = false;
    }
  }
  actionBtns.forEach(btn => {
    btn.addEventListener('click', ev => {
      ev.stopPropagation();
      ev.preventDefault();
      const action = CLEAR_ACTIONS[btn.dataset.boardAction || ''];
      if (action) clearBoardItems(action.kinds, action.message);
    });
  });

  /* ---------------- pan / zoom / drag / resize cards & notes ----------------
   * Middle-button drag pans the viewport, Ctrl+wheel zooms, plain wheel scrolls
   * scrollable card/note content, and every card/note has edge/corner resize
   * handles persisted as {x,y,width,height} in board item data. */
  surface.addEventListener('mousedown', ev => {
    if (ev.button === 1) ev.preventDefault();
  });
  surface.addEventListener('auxclick', ev => {
    if (ev.button === 1) ev.preventDefault();
  });
  surface.addEventListener('wheel', ev => {
    // Ctrl + wheel zooms the canvas view. Plain wheel is reserved for
    // scrollable content inside cards/notes/design previews.
    if (ev.ctrlKey || ev.metaKey) {
      ev.preventDefault();
      const p = screenPoint(ev);
      zoomCanvasAt(p.x, p.y, ev.deltaY);
      return;
    }
    // Wheel over a scrollable descendant: let the browser scroll it natively.
    if (ev.target.closest?.('[data-wheel-scroll]')) return;
    // Wheel over non-scrollable card chrome (for example a card header) still
    // scrolls the card's own content region instead of panning/zooming canvas.
    const owner = ev.target.closest?.('.board-card, .board-note');
    const host = owner?.querySelector?.('[data-wheel-scroll]');
    if (host && host.scrollHeight > host.clientHeight + 1) {
      ev.preventDefault();
      host.scrollTop += ev.deltaY;
      return;
    }
    // Empty canvas / non-scrollable target: keep the viewport stationary.
    ev.preventDefault();
  }, { passive: false });

  surface.addEventListener('pointerdown', ev => {
    if (ev.button === 1) {
      // Middle-button drag pans the canvas view.
      ev.preventDefault();
      if (drawing) return;
      panState = { pointerId: ev.pointerId, sx: ev.clientX, sy: ev.clientY, vx: view.x, vy: view.y, moved: false };
      surface.classList.add('panning');
      try { surface.setPointerCapture(ev.pointerId); } catch (_) {}
      return;
    }
    if (ev.button !== 0) return;
    if (ev.target.closest('.board-tools') || ev.target.closest('button')) return;
    const resizeHandle = ev.target.closest('[data-board-resize]');
    if (resizeHandle) {
      beginResize(ev, resizeHandle);
      return;
    }
    const drawLayer = ev.target.closest('.design-draw-layer');
    if (drawLayer && (ev.ctrlKey || ev.metaKey)) {
      const card = drawLayer.closest('[data-item-id]');
      const itemId = card?.dataset.itemId || '';
      if (itemId && !dragState && !panState && !resizeState && !marquee) {
        ev.preventDefault();
        ev.stopPropagation();
        beginDesignCardDrag(itemId, 'parent', ev.pointerId, ev.screenX, ev.screenY);
        try { surface.setPointerCapture(ev.pointerId); } catch (_) {}
        return;
      }
    }
    if (ev.target.closest('.design-window')) return;
    if (activeTool === 'draw') {
      const p = worldPoint(ev);
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', `M ${p.x} ${p.y}`);
      path.setAttribute('fill', 'none');
      path.setAttribute('stroke', '#d97757');
      path.setAttribute('stroke-width', '2');
      path.setAttribute('stroke-linecap', 'round');
      path.setAttribute('stroke-linejoin', 'round');
      drawLayer.appendChild(path);
      drawing = { path, points: [[Math.round(p.x), Math.round(p.y)]] };
      clearSelection();
      try { surface.setPointerCapture(ev.pointerId); } catch (_) {}
      ev.preventDefault();
      return;
    }
    if (activeTool === 'text') {
      if (ev.target.closest('.board-card') || ev.target.closest('.board-note')) return;
      addNoteAt(worldPoint(ev));
      ev.preventDefault();
      return;
    }
    if (activeTool !== 'select') return;
    // Don't start dragging a card when the pointer went down on its inner
    // scrollbar track/thumb.
    const scrollEl = ev.target.closest('[data-wheel-scroll]');
    if (scrollEl) {
      const rect = scrollEl.getBoundingClientRect();
      if (ev.clientX >= rect.left + scrollEl.clientWidth || ev.clientY >= rect.top + scrollEl.clientHeight) return;
    }
    const el = ev.target.closest('.board-card, .board-note');
    const additive = ev.ctrlKey || ev.metaKey || ev.shiftKey;
    if (!el) {
      const rect = surface.getBoundingClientRect();
      marquee = {
        pointerId: ev.pointerId,
        rect,
        sx: ev.clientX - rect.left,
        sy: ev.clientY - rect.top,
        x1: 0, y1: 0, x2: 0, y2: 0,
        additive,
        moved: false,
      };
      try { surface.setPointerCapture(ev.pointerId); } catch (_) {}
      return;
    }
    const itemId = el.dataset.itemId || '';
    if (additive) {
      selectItem(itemId, { additive: true });
      return;
    }
    selectItem(itemId);
    if (el.classList.contains('board-note') && ev.target.closest('.board-note-text') && !el.classList.contains('sent')) return;
    const targets = [];
    for (const targetEl of itemsEl.querySelectorAll('[data-item-id]')) {
      const id = targetEl.dataset.itemId || '';
      if (!selectedItemIds.has(id)) continue;
      const item = items.find(it => it.id === id);
      const startX = Number.isFinite(Number(item?.data?.x)) ? Number(item.data.x) : (parseFloat(targetEl.style.left) || 0);
      const startY = Number.isFinite(Number(item?.data?.y)) ? Number(item.data.y) : (parseFloat(targetEl.style.top) || 0);
      targets.push({ el: targetEl, itemId: id, startX, startY });
    }
    if (!targets.length) return;
    dragState = {
      itemId,
      sx: ev.clientX,
      sy: ev.clientY,
      moved: false,
      targets,
    };
  });
  function renderDesignPopover(itemId) {
    const state = designReviewStates.get(itemId);
    const card = itemEls.get(itemId);
    const pop = card?.querySelector('[data-design-annot-popover]');
    if (!state || !pop) return;
    if (!state.popover) {
      pop.hidden = true;
      pop.innerHTML = '';
      return;
    }
    if (pop.hidden || !pop.firstElementChild) {
      pop.innerHTML = renderDesignPopoverHtml(state.popover);
    }
    pop.hidden = false;
    positionDesignPopover(itemId);
  }

  function positionDesignPopover(itemId) {
    const state = designReviewStates.get(itemId);
    const card = itemEls.get(itemId);
    const pop = card?.querySelector('[data-design-annot-popover]');
    const wrap = card?.querySelector('.design-frame-wrap');
    if (!state?.popover || !pop || !wrap) return;
    const wrapW = wrap.clientWidth || 360;
    const wrapH = wrap.clientHeight || 360;
    const width = Math.min(250, Math.max(180, wrapW - 16));
    const rect = state.popover.rect || {};
    let left = Number(rect.x) || 16;
    let top = (Number(rect.y) || 16) + (Number(rect.height) || 0) + 8;
    if (left + width > wrapW - 8) left = wrapW - width - 8;
    if (left < 8) left = 8;
    if (top > wrapH - 136) top = Math.max(8, (Number(rect.y) || 16) - 128);
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;
    pop.style.width = `${Math.round(width)}px`;
  }

  function refreshDesignReviewDom(itemId) {
    const state = designReviewStates.get(itemId);
    const card = itemEls.get(itemId);
    if (!state || !card) return;
    card.classList.toggle('drawing', !!state.drawMode);
    const chips = card.querySelector('[data-design-chips]');
    if (chips) {
      chips.innerHTML = annotationChipsHtml(state.annotations);
      chips.hidden = !state.annotations.length;
    }
    const input = card.querySelector('.design-review-input');
    if (input && input.value !== state.instruction) input.value = state.instruction;
    const toggle = card.querySelector('[data-design-draw-toggle]');
    if (toggle) {
      toggle.classList.toggle('active', !!state.drawMode);
      toggle.setAttribute('aria-pressed', state.drawMode ? 'true' : 'false');
      const label = toggle.querySelector('.design-draw-label');
      if (label) label.textContent = state.drawMode ? 'Done' : 'Draw';
    }
    const send = card.querySelector('[data-design-send]');
    if (send) send.disabled = !!state.sending;
    const err = card.querySelector('[data-design-error]');
    if (err) {
      err.textContent = state.error || '';
      err.hidden = !state.error;
    }
    renderDesignPopover(itemId);
  }

  function closeDesignPopover(itemId) {
    const state = designReviewStates.get(itemId);
    if (!state) return;
    state.popover = null;
    const card = itemEls.get(itemId);
    const frame = card?.querySelector('.design-frame');
    try { frame?.contentWindow?.postMessage({ type: 'sfh-design-clear-selection' }, '*'); } catch (_) {}
    const pop = card?.querySelector('[data-design-annot-popover]');
    if (pop) { pop.hidden = true; pop.innerHTML = ''; }
  }

  function addTextAnnotation(itemId) {
    const state = designReviewStates.get(itemId);
    if (!state || !state.popover) return;
    const card = itemEls.get(itemId);
    const input = card?.querySelector('.design-annot-input');
    const comment = String(input ? input.value : (state.popover.comment || '')).trim();
    if (!comment) { input?.focus(); return; }
    state.annotations.push({
      type: 'text',
      selectedText: state.popover.text || '',
      selector: state.popover.selector || '',
      comment: comment.slice(0, 2000),
      version: Number(designVersionByItem.get(itemId)) || undefined,
    });
    closeDesignPopover(itemId);
    refreshDesignReviewDom(itemId);
  }

  function syncDesignCanvasSize(itemId) {
    const card = itemEls.get(itemId);
    if (!card) return null;
    const frame = card.querySelector('.design-frame');
    const canvas = card.querySelector('.design-draw-layer');
    if (!frame || !canvas) return null;
    const dpr = Math.max(1, Math.min(2, window.devicePixelRatio || 1));
    const width = Math.max(1, Math.round(frame.clientWidth));
    const height = Math.max(1, Math.round(frame.clientHeight));
    const pixelW = Math.round(width * dpr);
    const pixelH = Math.round(height * dpr);
    if (canvas.width !== pixelW || canvas.height !== pixelH) {
      canvas.width = pixelW;
      canvas.height = pixelH;
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = '#e05a3a';
    ctx.fillStyle = '#e05a3a';
    ctx.lineWidth = 3;
    return { canvas, ctx, width, height, dpr };
  }

  function clearDesignCanvas(itemId) {
    const card = itemEls.get(itemId);
    const canvas = card?.querySelector('.design-draw-layer');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.restore();
  }

  function toggleDesignDraw(itemId) {
    const state = designReviewStates.get(itemId);
    if (!state) return;
    state.drawMode = !state.drawMode;
    state.stroke = null;
    if (state.drawMode) syncDesignCanvasSize(itemId);
    else clearDesignCanvas(itemId);
    refreshDesignReviewDom(itemId);
  }

  function compressDesignScreenshot(dataUrl) {
    return new Promise(resolve => {
      const img = new Image();
      img.onload = () => {
        try {
          const maxWidth = 1600;
          const naturalW = img.naturalWidth || img.width || 1;
          const naturalH = img.naturalHeight || img.height || 1;
          const scale = Math.min(1, maxWidth / naturalW);
          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(naturalW * scale));
          canvas.height = Math.max(1, Math.round(naturalH * scale));
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          resolve(canvas.toDataURL('image/jpeg', 0.86));
        } catch (_) {
          resolve(dataUrl);
        }
      };
      img.onerror = () => resolve(dataUrl);
      img.src = dataUrl;
    });
  }

  function clampUnit(value) {
    const n = Number(value);
    return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0;
  }

  async function finishDesignStroke(itemId, stroke) {
    const state = designReviewStates.get(itemId);
    if (!state) return;
    const card = itemEls.get(itemId);
    const frame = card?.querySelector('.design-frame');
    const points = Array.isArray(stroke?.pointsNormalized) ? stroke.pointsNormalized : [];
    if (points.length < 2) {
      clearDesignCanvas(itemId);
      state.error = '';
      refreshDesignReviewDom(itemId);
      return;
    }
    const version = Number(designVersionByItem.get(itemId)) || undefined;
    let screenshot = null;
    if (frame && window.sfh?.captureRect) {
      const r = frame.getBoundingClientRect();
      const x = Math.max(0, Math.round(r.left));
      const y = Math.max(0, Math.round(r.top));
      const width = Math.max(1, Math.round(Math.min(r.width, window.innerWidth - x)));
      const height = Math.max(1, Math.round(Math.min(r.height, window.innerHeight - y)));
      if (width > 2 && height > 2) {
        card.classList.add('capturing');
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        try {
          const raw = await window.sfh.captureRect({ x, y, width, height });
          if (raw) screenshot = await compressDesignScreenshot(raw);
        } catch (_) {}
        card.classList.remove('capturing');
      }
    }
    clearDesignCanvas(itemId);
    if (state.annotations.length >= 30) {
      state.error = 'Too many annotations in one review; send them first.';
      refreshDesignReviewDom(itemId);
      return;
    }
    state.annotations.push({
      type: 'draw',
      screenshot: screenshot || undefined,
      strokes: [points.map(point => [Math.round(clampUnit(point[0]) * 10000) / 10000, Math.round(clampUnit(point[1]) * 10000) / 10000])],
      comment: '',
      version,
    });
    state.error = '';
    refreshDesignReviewDom(itemId);
  }

  async function sendDesignFeedback(itemId) {
    const state = designReviewStates.get(itemId);
    if (!state || state.sending) return;
    const card = itemEls.get(itemId);
    const input = card?.querySelector('.design-review-input');
    if (input) state.instruction = input.value;
    const instruction = String(state.instruction || '').trim();
    const annotations = state.annotations.map(annotation => ({ ...annotation }));
    if (!instruction && !annotations.length) {
      input?.focus();
      return;
    }
    state.sending = true;
    state.error = '';
    refreshDesignReviewDom(itemId);
    try {
      await api.resolveBlock(state.blockId, {
        pendingId: state.pendingId,
        action: 'feedback',
        version: Number(designVersionByItem.get(itemId)) || undefined,
        instruction,
        annotations,
      });
      designReviewStates.delete(itemId);
      toast('Design feedback sent', 'success');
    } catch (error) {
      state.sending = false;
      state.error = String(error?.message || error || 'Send failed');
      refreshDesignReviewDom(itemId);
      toast(state.error);
    }
  }

  async function closeDesignWindow(itemId) {
    const item = items.find(it => it.id === itemId);
    const designId = String(item?.data?.design?.id || item?.data?.designId || item?.blockId || '').trim();
    const state = designReviewStates.get(itemId);
    if (state) {
      if (state.sending) return;
      const card = itemEls.get(itemId);
      const input = card?.querySelector('.design-review-input');
      if (input) state.instruction = input.value;
      state.sending = true;
      state.error = '';
      refreshDesignReviewDom(itemId);
      try {
        await api.resolveBlock(state.blockId, {
          pendingId: state.pendingId,
          action: 'closed',
          version: Number(designVersionByItem.get(itemId)) || undefined,
          instruction: String(state.instruction || '').trim(),
          annotations: state.annotations.map(annotation => ({ ...annotation })),
        });
        designReviewStates.delete(itemId);
        designVersionByItem.delete(itemId);
      } catch (error) {
        state.sending = false;
        state.error = String(error?.message || error || 'Close failed');
        refreshDesignReviewDom(itemId);
        toast(state.error);
      }
      return;
    }
    if (!designId) return;
    try {
      await api.closeDesign(designId, {});
      designVersionByItem.delete(itemId);
      designLatestSeen.delete(itemId);
    } catch (error) {
      toast(error?.message || 'Close failed');
    }
  }

  /* block-task chip and delete/send actions */
  surface.addEventListener('click', ev => {
    if (ev.target.closest('[data-board-resize]')) {
      ev.stopPropagation();
      ev.preventDefault();
      return;
    }
    const delBtn = ev.target.closest('[data-board-delete]');
    if (delBtn) {
      ev.stopPropagation();
      const el = delBtn.closest('[data-item-id]');
      const itemId = el?.dataset.itemId;
      if (!itemId) return;
      removeItem(itemId);
      return;
    }
    const taskBtn = ev.target.closest('[data-board-task]');
    if (taskBtn) {
      ev.stopPropagation();
      const conversationId = taskBtn.dataset.boardTask || '';
      const blockId = taskBtn.dataset.boardBlock || '';
      if (conversationId) callbacks.onSwitchTask?.(conversationId, blockId);
      return;
    }
    const sendBtn = ev.target.closest('[data-board-send]');
    if (sendBtn) {
      ev.stopPropagation();
      const el = sendBtn.closest('[data-item-id]');
      const itemId = el?.dataset.itemId;
      if (itemId) sendNote(itemId, sendBtn);
    }
  });
  surface.addEventListener('dblclick', ev => {
    if (ev.target.closest('[data-board-resize]')) return;
    const card = ev.target.closest('.board-card.report');
    if (!card) return;
    ev.preventDefault();
    callbacks.onOpenBlock?.(card.dataset.blockId || '', card.dataset.conversationId || '');
  });

  /* ---------------- design review window ---------------- */
  itemsEl?.addEventListener('click', ev => {
    const win = ev.target.closest?.('.design-window');
    if (!win) return;
    const card = win.closest('[data-item-id]');
    const itemId = card?.dataset.itemId || '';
    const state = designReviewStates.get(itemId);
    const closeBtn = ev.target.closest('[data-design-close]');
    if (closeBtn) {
      ev.stopPropagation();
      ev.preventDefault();
      closeDesignWindow(itemId);
      return;
    }
    if (!state) return;
    const removeBtn = ev.target.closest('[data-design-annot-remove]');
    if (removeBtn) {
      ev.stopPropagation();
      ev.preventDefault();
      const index = Number(removeBtn.dataset.designAnnotRemove);
      if (Number.isFinite(index)) {
        state.annotations.splice(index, 1);
        refreshDesignReviewDom(itemId);
      }
      return;
    }
    if (ev.target.closest('[data-design-annot-cancel]')) {
      ev.stopPropagation();
      ev.preventDefault();
      closeDesignPopover(itemId);
      return;
    }
    if (ev.target.closest('[data-design-annot-add]')) {
      ev.stopPropagation();
      ev.preventDefault();
      addTextAnnotation(itemId);
      return;
    }
    if (ev.target.closest('[data-design-draw-toggle]')) {
      ev.stopPropagation();
      ev.preventDefault();
      toggleDesignDraw(itemId);
      return;
    }
    if (ev.target.closest('[data-design-send]')) {
      ev.stopPropagation();
      ev.preventDefault();
      sendDesignFeedback(itemId);
    }
  });

  itemsEl?.addEventListener('input', ev => {
    const reviewInput = ev.target.closest?.('.design-review-input');
    if (reviewInput) {
      const itemId = reviewInput.dataset.designComment || reviewInput.closest('[data-item-id]')?.dataset.itemId || '';
      const state = designReviewStates.get(itemId);
      if (state) state.instruction = reviewInput.value;
      return;
    }
    const annotInput = ev.target.closest?.('.design-annot-input');
    if (annotInput) {
      const itemId = annotInput.closest('[data-item-id]')?.dataset.itemId || '';
      const state = designReviewStates.get(itemId);
      if (state?.popover) state.popover.comment = annotInput.value;
    }
  });

  itemsEl?.addEventListener('keydown', ev => {
    if (ev.isComposing) return;
    const reviewInput = ev.target.closest?.('.design-review-input');
    if (reviewInput && ev.key === 'Enter' && !ev.shiftKey) {
      ev.preventDefault();
      sendDesignFeedback(reviewInput.dataset.designComment || reviewInput.closest('[data-item-id]')?.dataset.itemId || '');
      return;
    }
    const annotInput = ev.target.closest?.('.design-annot-input');
    if (!annotInput) return;
    const itemId = annotInput.closest('[data-item-id]')?.dataset.itemId || '';
    if (ev.key === 'Enter' && !ev.shiftKey) {
      ev.preventDefault();
      addTextAnnotation(itemId);
    } else if (ev.key === 'Escape') {
      ev.preventDefault();
      closeDesignPopover(itemId);
    }
  });

  function designItemIdForCanvas(canvas) {
    return canvas?.closest?.('[data-item-id]')?.dataset.itemId || '';
  }

  itemsEl?.addEventListener('pointerdown', ev => {
    const canvas = ev.target.closest?.('.design-draw-layer');
    if (!canvas) return;
    const itemId = designItemIdForCanvas(canvas);
    const state = designReviewStates.get(itemId);
    if (!state || !state.drawMode || ev.button !== 0 || ev.ctrlKey || ev.metaKey) return;
    ev.preventDefault();
    ev.stopPropagation();
    const info = syncDesignCanvasSize(itemId);
    if (!info) return;
    const rect = canvas.getBoundingClientRect();
    const x = (ev.clientX - rect.left) * (info.width / Math.max(1, rect.width));
    const y = (ev.clientY - rect.top) * (info.height / Math.max(1, rect.height));
    state.stroke = {
      pointerId: ev.pointerId,
      canvasW: info.width,
      canvasH: info.height,
      ctx: info.ctx,
      lastX: x,
      lastY: y,
      pointsNormalized: [[clampUnit(x / info.width), clampUnit(y / info.height)]],
    };
    const ctx = info.ctx;
    ctx.beginPath();
    ctx.arc(x, y, 1.8, 0, Math.PI * 2);
    ctx.fill();
    try { canvas.setPointerCapture(ev.pointerId); } catch (_) {}
  });

  itemsEl?.addEventListener('pointermove', ev => {
    const canvas = ev.target.closest?.('.design-draw-layer');
    if (!canvas) return;
    const itemId = designItemIdForCanvas(canvas);
    const state = designReviewStates.get(itemId);
    const stroke = state?.stroke;
    if (!stroke || stroke.pointerId !== ev.pointerId) return;
    ev.preventDefault();
    const rect = canvas.getBoundingClientRect();
    const x = (ev.clientX - rect.left) * (stroke.canvasW / Math.max(1, rect.width));
    const y = (ev.clientY - rect.top) * (stroke.canvasH / Math.max(1, rect.height));
    const ctx = stroke.ctx;
    ctx.beginPath();
    ctx.moveTo(stroke.lastX, stroke.lastY);
    ctx.lineTo(x, y);
    ctx.stroke();
    stroke.lastX = x;
    stroke.lastY = y;
    stroke.pointsNormalized.push([clampUnit(x / stroke.canvasW), clampUnit(y / stroke.canvasH)]);
  });

  itemsEl?.addEventListener('pointerup', ev => {
    const canvas = ev.target.closest?.('.design-draw-layer');
    if (!canvas) return;
    const itemId = designItemIdForCanvas(canvas);
    const state = designReviewStates.get(itemId);
    const stroke = state?.stroke;
    if (!stroke || stroke.pointerId !== ev.pointerId) return;
    state.stroke = null;
    try { canvas.releasePointerCapture(ev.pointerId); } catch (_) {}
    void finishDesignStroke(itemId, stroke);
  });

  itemsEl?.addEventListener('pointercancel', ev => {
    const canvas = ev.target.closest?.('.design-draw-layer');
    if (!canvas) return;
    const itemId = designItemIdForCanvas(canvas);
    const state = designReviewStates.get(itemId);
    if (!state?.stroke) return;
    state.stroke = null;
    clearDesignCanvas(itemId);
    refreshDesignReviewDom(itemId);
  });

  function designCardForFrameSource(source) {
    for (const [itemId, card] of itemEls.entries()) {
      const frame = card.querySelector?.('.design-frame');
      if (frame && frame.contentWindow === source) return { itemId, card };
    }
    return null;
  }

  function iframeSurfacePoint(card, data) {
    const frame = card?.querySelector?.('.design-frame');
    if (!frame || !surface) return null;
    const rect = frame.getBoundingClientRect();
    const surfaceRect = surface.getBoundingClientRect();
    const rx = Number(data?.xRatio);
    const ry = Number(data?.yRatio);
    if (!Number.isFinite(rx) || !Number.isFinite(ry)) return null;
    return {
      x: rect.left + rx * rect.width - surfaceRect.left,
      y: rect.top + ry * rect.height - surfaceRect.top,
    };
  }

  function beginDesignCardDrag(itemId, source, pointerId, screenX, screenY) {
    const card = itemEls.get(itemId);
    const item = items.find(it => it.id === itemId && it.kind === 'design');
    if (!card || !item) return;
    const data = item.data || {};
    const startX = Number.isFinite(Number(data.x)) ? Number(data.x) : (parseFloat(card.style.left) || 0);
    const startY = Number.isFinite(Number(data.y)) ? Number(data.y) : (parseFloat(card.style.top) || 0);
    selectItem(itemId);
    designDragState = {
      itemId,
      card,
      source,
      pointerId,
      sx: Number(screenX) || 0,
      sy: Number(screenY) || 0,
      startX,
      startY,
      moved: false,
    };
  }

  function updateDesignCardDrag(screenX, screenY) {
    if (!designDragState) return;
    const dxScreen = (Number(screenX) || 0) - designDragState.sx;
    const dyScreen = (Number(screenY) || 0) - designDragState.sy;
    if (!designDragState.moved && Math.hypot(dxScreen, dyScreen) < 3) return;
    if (!designDragState.moved) {
      designDragState.moved = true;
      designDragState.card.classList.add('dragging');
    }
    const dx = dxScreen / view.scale;
    const dy = dyScreen / view.scale;
    designDragState.card.style.left = `${Math.round(designDragState.startX + dx)}px`;
    designDragState.card.style.top = `${Math.round(designDragState.startY + dy)}px`;
  }

  async function finishDesignCardDrag() {
    const state = designDragState;
    if (!state) return;
    designDragState = null;
    state.card.classList.remove('dragging');
    if (!state.moved) return;
    const x = Math.round(parseFloat(state.card.style.left) || state.startX);
    const y = Math.round(parseFloat(state.card.style.top) || state.startY);
    const item = items.find(it => it.id === state.itemId);
    if (!item) return;
    item.data = { ...(item.data || {}), x, y };
    item.updatedAt = Date.now();
    try {
      const res = await api.updateBoardItem(state.itemId, { data: { x, y } });
      const current = items.find(it => it.id === state.itemId);
      if (res?.item && current) {
        current.data = res.item.data || current.data;
        current.updatedAt = res.item.updatedAt || current.updatedAt;
      }
    } catch (error) {
      toast(error.message || 'Move failed');
    }
    const current = items.find(it => it.id === state.itemId);
    if (current && itemEls.get(state.itemId) === state.card) {
      if (pendingRerender) itemSigs.delete(state.itemId);
      else itemSigs.set(state.itemId, JSON.stringify([current.id, current.updatedAt, current.data]));
    }
    if (pendingRerender) renderItems();
  }

  function handleDesignBridgeMessage(itemId, card, data) {
    const type = String(data?.type || '');
    if (type === 'wheel') {
      const point = iframeSurfacePoint(card, data);
      if (!point) return;
      zoomCanvasAt(point.x, point.y, data.deltaY);
      return;
    }
    if (type === 'pan-start') {
      if (panState || dragState || resizeState || marquee || designDragState) return;
      const sx = Number(data.screenX) || 0;
      const sy = Number(data.screenY) || 0;
      panState = { pointerId: 'iframe', iframe: true, sx, sy, vx: view.x, vy: view.y, moved: false };
      surface?.classList.add('panning');
      return;
    }
    if (type === 'pan-move') {
      if (!panState?.iframe) return;
      updatePanFrom(Number(data.screenX) || 0, Number(data.screenY) || 0);
      return;
    }
    if (type === 'pan-end') {
      if (!panState?.iframe) return;
      const state = panState;
      panState = null;
      surface?.classList.remove('panning');
      if (state.moved) persistView();
      return;
    }
    if (type === 'card-drag-start') {
      if (panState || dragState || resizeState || marquee || designDragState) return;
      beginDesignCardDrag(itemId, 'iframe', 'iframe', Number(data.screenX) || 0, Number(data.screenY) || 0);
      return;
    }
    if (type === 'card-drag-move') {
      if (!designDragState || designDragState.source !== 'iframe') return;
      updateDesignCardDrag(Number(data.screenX) || 0, Number(data.screenY) || 0);
      return;
    }
    if (type === 'card-drag-end') {
      if (!designDragState || designDragState.source !== 'iframe') return;
      void finishDesignCardDrag();
    }
  }

  window.addEventListener('message', ev => {
    const data = ev.data;
    if (!data || typeof data !== 'object') return;
    if (data.source === 'sfh-design-bridge') {
      const found = designCardForFrameSource(ev.source);
      if (!found) return;
      handleDesignBridgeMessage(found.itemId, found.card, data);
      return;
    }
    if (data.source !== 'sfh-design-annotation' || data.type !== 'selection') return;
    for (const [itemId, card] of itemEls.entries()) {
      const frame = card.querySelector?.('.design-frame');
      if (!frame || frame.contentWindow !== ev.source) continue;
      const state = designReviewStates.get(itemId);
      if (!state) return;
      const text = String(data.text || '').trim().slice(0, 600);
      if (!text) return;
      const selector = String(data.selector || '').slice(0, 500);
      if (state.popover && state.popover.text === text && state.popover.selector === selector) return;
      const rect = data.rect && typeof data.rect === 'object' ? data.rect : {};
      state.popover = { text, selector, rect, comment: '' };
      renderDesignPopover(itemId);
      const input = card.querySelector('.design-annot-input');
      if (input) input.focus();
      return;
    }
  });

  document.addEventListener('pointermove', ev => {
    if (designDragState) {
      if (designDragState.source === 'parent' && ev.pointerId === designDragState.pointerId) {
        updateDesignCardDrag(ev.screenX, ev.screenY);
        return;
      }
      if (designDragState.source === 'iframe') {
        updateDesignCardDrag(ev.screenX, ev.screenY);
        return;
      }
    }
    if (resizeState) {
      if (ev.pointerId !== resizeState.pointerId) return;
      const dx = (ev.clientX - resizeState.sx) / view.scale;
      const dy = (ev.clientY - resizeState.sy) / view.scale;
      const dir = resizeState.dir;
      let left = resizeState.startX;
      let top = resizeState.startY;
      let width = resizeState.startWidth;
      let height = resizeState.startHeight;
      if (dir.includes('e')) width = Math.max(resizeState.minWidth, resizeState.startWidth + dx);
      if (dir.includes('w')) {
        width = Math.max(resizeState.minWidth, resizeState.startWidth - dx);
        left = resizeState.startX + (resizeState.startWidth - width);
      }
      if (dir.includes('s')) height = Math.max(resizeState.minHeight, resizeState.startHeight + dy);
      if (dir.includes('n')) {
        height = Math.max(resizeState.minHeight, resizeState.startHeight - dy);
        top = resizeState.startY + (resizeState.startHeight - height);
      }
      left = Math.round(left);
      top = Math.round(top);
      width = Math.round(width);
      height = Math.round(height);
      resizeState.el.style.left = `${left}px`;
      resizeState.el.style.top = `${top}px`;
      resizeState.el.style.width = `${width}px`;
      resizeState.el.style.height = `${height}px`;
      resizeState.moved = true;
      return;
    }
    if (panState) {
      if (panState.iframe) {
        if ((ev.buttons & 4) === 0) return;
        updatePanFrom(ev.screenX, ev.screenY);
        return;
      }
      if (ev.pointerId !== panState.pointerId) return;
      updatePanFrom(ev.clientX, ev.clientY);
      return;
    }
    if (marquee) {
      if (ev.pointerId !== marquee.pointerId) return;
      const px = ev.clientX - marquee.rect.left;
      const py = ev.clientY - marquee.rect.top;
      if (!marquee.moved && Math.hypot(px - marquee.sx, py - marquee.sy) > 3) {
        marquee.moved = true;
        surface.classList.add('selecting');
      }
      if (!marquee.moved) return;
      marquee.x1 = Math.min(marquee.sx, px);
      marquee.y1 = Math.min(marquee.sy, py);
      marquee.x2 = Math.max(marquee.sx, px);
      marquee.y2 = Math.max(marquee.sy, py);
      if (marqueeEl) {
        marqueeEl.style.left = `${marquee.x1}px`;
        marqueeEl.style.top = `${marquee.y1}px`;
        marqueeEl.style.width = `${marquee.x2 - marquee.x1}px`;
        marqueeEl.style.height = `${marquee.y2 - marquee.y1}px`;
        marqueeEl.classList.add('active');
      }
      return;
    }
    if (drawing) {
      const p = worldPoint(ev);
      const last = drawing.points[drawing.points.length - 1];
      if (!last || Math.hypot(p.x - last[0], p.y - last[1]) >= 2 / view.scale) {
        drawing.points.push([Math.round(p.x), Math.round(p.y)]);
        drawing.path.setAttribute('d', strokePath(drawing.points));
      }
      return;
    }
    if (!dragState) return;
    if (!dragState.moved && Math.hypot(ev.clientX - dragState.sx, ev.clientY - dragState.sy) < 4) return;
    if (!dragState.moved) {
      dragState.moved = true;
      for (const target of dragState.targets) target.el.classList.add('dragging');
      if (isEditingNote()) document.activeElement?.blur?.();
    }
    const dx = (ev.clientX - dragState.sx) / view.scale;
    const dy = (ev.clientY - dragState.sy) / view.scale;
    for (const target of dragState.targets) {
      target.el.style.left = `${Math.round(target.startX + dx)}px`;
      target.el.style.top = `${Math.round(target.startY + dy)}px`;
    }
  });
  document.addEventListener('pointerup', async ev => {
    if (designDragState) {
      if (designDragState.source === 'parent' && ev.pointerId === designDragState.pointerId) {
        try { surface.releasePointerCapture(ev.pointerId); } catch (_) {}
        void finishDesignCardDrag();
        return;
      }
      if (designDragState.source === 'iframe') {
        void finishDesignCardDrag();
        return;
      }
    }
    if (resizeState) {
      const state = resizeState;
      resizeState = null;
      endResizeUi(state);
      try { surface.releasePointerCapture(ev.pointerId); } catch (_) {}
      if (!state.moved) return;
      const x = Math.round(parseFloat(state.el.style.left) || state.startX);
      const y = Math.round(parseFloat(state.el.style.top) || state.startY);
      const width = Math.max(state.minWidth, Math.round(parseFloat(state.el.style.width) || state.startWidth));
      const height = Math.max(state.minHeight, Math.round(parseFloat(state.el.style.height) || state.startHeight));
      const item = items.find(it => it.id === state.itemId);
      if (item) {
        item.data = { ...(item.data || {}), x, y, width, height };
        item.updatedAt = Date.now();
      }
      try {
        await api.updateBoardItem(state.itemId, { data: { x, y, width, height } });
      } catch (error) {
        toast(error.message || 'Resize failed');
      }
      renderItems();
      return;
    }
    if (panState) {
      const state = panState;
      panState = null;
      surface.classList.remove('panning');
      try { surface.releasePointerCapture(ev.pointerId); } catch (_) {}
      if (state.moved) persistView();
      return;
    }
    if (marquee) {
      const m = marquee;
      marquee = null;
      surface.classList.remove('selecting');
      if (marqueeEl) marqueeEl.classList.remove('active');
      try { surface.releasePointerCapture(ev.pointerId); } catch (_) {}
      if (!m.moved) {
        if (!m.additive) clearSelection();
        if (pendingRerender) renderItems();
        return;
      }
      const rect = surface.getBoundingClientRect();
      const wx1 = (Math.min(m.x1, m.x2) - view.x) / view.scale;
      const wx2 = (Math.max(m.x1, m.x2) - view.x) / view.scale;
      const wy1 = (Math.min(m.y1, m.y2) - view.y) / view.scale;
      const wy2 = (Math.max(m.y1, m.y2) - view.y) / view.scale;
      const ids = [];
      for (const el of itemsEl.querySelectorAll('[data-item-id]')) {
        const r = el.getBoundingClientRect();
        const bx1 = (r.left - rect.left - view.x) / view.scale;
        const by1 = (r.top - rect.top - view.y) / view.scale;
        const bx2 = bx1 + r.width / view.scale;
        const by2 = by1 + r.height / view.scale;
        if (bx1 < wx2 && bx2 > wx1 && by1 < wy2 && by2 > wy1) ids.push(el.dataset.itemId || '');
      }
      setSelection(ids, { additive: m.additive });
      if (pendingRerender) renderItems();
      return;
    }
    if (drawing) {
      const finished = drawing;
      drawing = null;
      const points = finished.points;
      if (points.length < 2) { finished.path.remove(); return; }
      const convId = activeConversationId();
      try {
        const res = await api.createBoardItem(projectId, { kind: 'stroke', conversationId: convId, data: { points, color: '#d97757', width: 2 } });
        if (res?.item) items.push(res.item);
        renderStrokes();
        if (emptyEl) emptyEl.hidden = items.length > 0;
      } catch (error) {
        finished.path.remove();
        toast(error.message || 'Failed to save drawing');
      }
      return;
    }
    if (!dragState) return;
    const state = dragState;
    dragState = null;
    for (const target of state.targets) target.el.classList.remove('dragging');
    if (!state.moved) {
      selectItem(state.itemId);
      if (pendingRerender) renderItems();
      return;
    }
    const updates = [];
    for (const target of state.targets) {
      const item = items.find(it => it.id === target.itemId);
      if (!item) continue;
      const x = Math.round(parseFloat(target.el.style.left) || 0);
      const y = Math.round(parseFloat(target.el.style.top) || 0);
      item.data = { ...(item.data || {}), x, y };
      updates.push({ id: item.id, x, y });
    }
    try { await Promise.all(updates.map(update => api.updateBoardItem(update.id, { data: { x: update.x, y: update.y } }))); } catch (_) {}
    renderItems();
  });
  window.addEventListener('pointercancel', () => {
    if (resizeState) {
      const state = resizeState;
      resizeState = null;
      endResizeUi(state);
      renderItems();
    }
    if (panState) {
      panState = null;
      surface.classList.remove('panning');
      persistView();
    }
    if (marquee) {
      marquee = null;
      surface.classList.remove('selecting');
      if (marqueeEl) marqueeEl.classList.remove('active');
    }
    if (dragState) {
      for (const target of dragState.targets) target.el.classList.remove('dragging');
      dragState = null;
    }
    if (designDragState) void finishDesignCardDrag();
  });
  window.addEventListener('keydown', ev => {
    if (ev.key !== 'Escape' || isEditingNote()) return;
    if (marquee) {
      marquee = null;
      surface.classList.remove('selecting');
      if (marqueeEl) marqueeEl.classList.remove('active');
    }
    if (selectedItemIds.size) clearSelection();
  });

  async function removeItem(itemId) {
    const item = items.find(it => it.id === itemId);
    if (!item) return;
    try {
      await api.deleteBoardItem(itemId);
      items = items.filter(it => it.id !== itemId);
      selectedItemIds.delete(itemId);
      renderItems();
      toast(item.kind === 'note' ? 'Note deleted' : 'Removed card from board (Block kept)', 'info');
    } catch (error) {
      toast(error.message || 'Delete failed');
    }
  }

  /* ---------------- notes ---------------- */
  async function addNoteAt(point) {
    const pid = projectId || currentProjectId();
    if (!pid) return;
    const x = Math.round(point.x);
    const y = Math.round(point.y);
    const convId = activeConversationId();
    try {
      const res = await api.createBoardItem(pid, { kind: 'note', conversationId: convId, data: { x, y, width: 236, text: '' } });
      if (!res?.item) return;
      items.push(res.item);
      selectedItemIds = new Set([res.item.id]);
      renderItems();
      const textEl = itemsEl.querySelector(`.board-note-text[data-note-id="${CSS.escape(res.item.id)}"]`);
      if (textEl) textEl.focus();
    } catch (error) {
      toast(error.message || 'Failed to create note');
    }
  }

  async function saveNoteText(itemId, text) {
    const item = items.find(it => it.id === itemId);
    if (!item) return;
    const value = String(text ?? '').trim();
    if ((item.data?.text || '') === value) {
      const pending = noteSavePromises.get(itemId);
      if (pending) await pending;
      return;
    }
    item.data = { ...(item.data || {}), text: value };
    const promise = api.updateBoardItem(item.id, { data: { text: value } })
      .catch(() => {})
      .finally(() => { if (noteSavePromises.get(itemId) === promise) noteSavePromises.delete(itemId); });
    noteSavePromises.set(itemId, promise);
    await promise;
  }
  function syncNoteEditing(textEl) {
    const itemId = textEl?.dataset?.noteId;
    if (!textEl || !itemId) return;
    const hasText = !!String(textEl.textContent || '').trim();
    textEl.classList.toggle('empty', !hasText);
    const sendBtn = textEl.closest('.board-note')?.querySelector('[data-board-send]');
    if (sendBtn) sendBtn.disabled = !hasText;
  }
  itemsEl.addEventListener('focusout', ev => {
    const textEl = ev.target.closest?.('.board-note-text');
    if (!textEl) return;
    const itemId = textEl.dataset.noteId;
    clearTimeout(noteSaveTimers.get(itemId));
    noteSaveTimers.delete(itemId);
    saveNoteText(itemId, textEl.textContent || '');
    setTimeout(() => { if (pendingRerender) renderItems(); }, 30);
  });
  itemsEl.addEventListener('input', ev => {
    const textEl = ev.target.closest?.('.board-note-text');
    if (!textEl) return;
    const itemId = textEl.dataset.noteId;
    syncNoteEditing(textEl);
    clearTimeout(noteSaveTimers.get(itemId));
    noteSaveTimers.set(itemId, setTimeout(() => saveNoteText(itemId, textEl.textContent || ''), 700));
  });
  itemsEl.addEventListener('change', ev => {
    const select = ev.target.closest?.('.design-version-select');
    if (!select) return;
    const itemId = select.dataset.designVersion || select.closest('[data-item-id]')?.dataset.itemId || '';
    if (!itemId) return;
    designVersionByItem.set(itemId, Number(select.value) || 1);
    itemSigs.delete(itemId);
    renderItems();
  });
  itemsEl.addEventListener('focusout', ev => {
    if (!ev.target.closest?.('.design-review-input, .design-annot-input')) return;
    setTimeout(() => {
      if (pendingRerender && !isEditingDesign() && !dragState && !marquee) load(true);
    }, 30);
  });

  async function sendNote(itemId, btn) {
    const item = items.find(it => it.id === itemId);
    if (!item) return;
    const textEl = itemsEl.querySelector(`.board-note-text[data-note-id="${CSS.escape(itemId)}"]`);
    if (textEl) {
      clearTimeout(noteSaveTimers.get(itemId));
      noteSaveTimers.delete(itemId);
      await saveNoteText(itemId, textEl.textContent || '');
    }
    const text = String(items.find(it => it.id === itemId)?.data?.text || '').trim();
    if (!text) {
      toast('Write a note before sending it to the Agent', 'info');
      if (textEl) textEl.focus();
      return;
    }
    if (btn) { btn.disabled = true; btn.textContent = 'Sending…'; }
    try {
      const res = await api.sendBoardNote(itemId);
      if (res?.item) {
        const idx = items.findIndex(it => it.id === itemId);
        if (idx >= 0) items[idx] = res.item;
      }
      renderItems();
      toast('Sent to the Orchestrator and added to the task chain', 'success');
      callbacks.onNoteSent?.(res);
    } catch (error) {
      if (btn) { btn.disabled = false; btn.textContent = 'Send to Agent'; }
      toast(error.message || 'Send failed');
    }
  }

  /* ---------------- drop block -> report card ---------------- */
  surface.addEventListener('dragover', ev => {
    const types = Array.from(ev.dataTransfer?.types || []);
    if (!types.includes('text/plain') && !types.includes('application/x-sfh-block')) return;
    ev.preventDefault();
    ev.dataTransfer.dropEffect = 'copy';
    surface.classList.add('drop-hot');
  });
  surface.addEventListener('dragleave', ev => {
    if (ev.target === surface) surface.classList.remove('drop-hot');
  });
  surface.addEventListener('drop', async ev => {
    ev.preventDefault();
    surface.classList.remove('drop-hot');
    let payload = null;
    try {
      const raw = ev.dataTransfer.getData('application/x-sfh-block') || ev.dataTransfer.getData('text/plain') || '{}';
      payload = JSON.parse(raw);
    } catch (_) { payload = null; }
    if (!payload?.blockId) return;
    const pid = projectId || currentProjectId();
    if (!pid) return;
    const p = worldPoint(ev);
    const x = Math.round(p.x - 120);
    const y = Math.round(p.y - 24);
    try {
      const res = await api.createBoardItem(pid, {
        kind: 'report',
        conversationId: payload.conversationId || '',
        blockId: payload.blockId,
        data: { x, y, width: 268 },
      });
      if (res?.item) {
        items.push(res.item);
        selectedItemIds = new Set([res.item.id]);
        renderItems();
        toast('Report card created', 'success');
      }
    } catch (error) {
      toast(error.message || 'Failed to create report card');
    }
  });

  SFH.board = { configure, render, refresh, onBoardEvent, onDesignEvent, onBlockUpdate, toast, setTool, fitView, resetView };
})();
