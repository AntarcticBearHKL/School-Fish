'use strict';

// Project-level collaboration board (right panel): report cards dragged from
// any task's chain, freehand pen strokes, and human annotation notes that can
// be sent to the Agent as a new requirement in the linked task.
(function () {
  const YAH = (window.YAH = window.YAH || {});
  const api = YAH.api;
  const { esc } = YAH.dom;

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
  const VIEW_KEY_PREFIX = 'yah.boardView.';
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
  const designBusy = new Set();

  function configure(next) {
    callbacks = { ...callbacks, ...(next || {}) };
  }

  function currentProjectId() {
    const state = YAH.state.state;
    return String(state.activeProjectId || state.conversation?.projectId || state.projects?.[0]?.id || '');
  }

  function activeConversationId() {
    return String(YAH.state.state.activeConversationId || YAH.state.state.conversation?.id || '');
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
    return !!(active && active.matches && active.matches('.design-review-input'));
  }

  function designStatusLabel(status) {
    return ({ in_review: 'In review', changes_requested: 'Changes requested', approved: 'Approved' })[status] || status || 'In review';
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
    return YAH.nodeCard.cleanInline(raw).slice(0, 120) || 'Block';
  }

  function snapBody(block) {
    if (!block) return '';
    let source = '';
    if (block.status === 'done' && String(block.result || '').trim()) source = block.result;
    else if (String(block.summary || '').trim()) source = block.summary;
    else if (block.status !== 'done' && String(block.inputMeta?.question || '').trim()) source = block.inputMeta.question;
    else if (String(block.input || '').trim()) source = block.input;
    return YAH.nodeCard.cleanInline(source).slice(0, 180);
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
      branch: String(meta.worktreeBranch || (meta.worktreeId ? `yah/${meta.worktreeId}` : existing.branch || '')),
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

  function renderDesignCard(item) {
    const data = item.data || {};
    const design = data.design || {};
    const designId = String(design.id || data.designId || '').trim();
    if (!designId) return '';
    const box = cardBoxOf(item, 'design');
    const status = String(design.status || 'in_review');
    const latestVersion = Number(design.latestVersion) || 1;
    const approvedVersion = design.approvedVersion ? Number(design.approvedVersion) : 0;
    const versions = Array.isArray(design.versions) && design.versions.length
      ? design.versions
      : [{ version: latestVersion }];
    const seenLatest = designLatestSeen.get(item.id);
    if (seenLatest !== latestVersion) {
      designLatestSeen.set(item.id, latestVersion);
      designVersionByItem.set(item.id, latestVersion);
    }
    let selectedVersion = Number(designVersionByItem.get(item.id)) || latestVersion;
    if (!versions.some(v => Number(v.version) === selectedVersion)) selectedVersion = latestVersion;
    const versionOptions = versions.map(v => {
      const n = Number(v.version) || 0;
      const tags = [];
      if (n === latestVersion) tags.push('Latest');
      if (n === approvedVersion) tags.push('Approved');
      return `<option value="${n}"${n === selectedVersion ? ' selected' : ''}>v${n}${tags.length ? ` · ${tags.join(' · ')}` : ''}</option>`;
    }).join('');
    const previewSrc = `/api/designs/${encodeURIComponent(designId)}/preview?version=${selectedVersion}`;
    const approved = status === 'approved';
    const pending = design.pendingRevision || null;
    const comments = (Array.isArray(design.comments) ? design.comments : []).filter(comment => comment && comment.kind !== 'approval');
    const shownComments = comments.slice(-3);
    const commentsHtml = shownComments.length
      ? `<div class="design-comments">${shownComments.map(comment => {
          const kindLabel = comment.kind === 'change_request' ? 'Change request' : 'Comment';
          return `<div class="design-comment ${esc(comment.kind || 'comment')}"><span class="design-comment-kind">${esc(kindLabel)}</span><span class="design-comment-body">${esc(comment.body || '')}</span></div>`;
        }).join('')}</div>`
      : '';
    const busy = designBusy.has(item.id);
    const reviewHtml = approved
      ? `<div class="design-approved-note">Approved contract · v${approvedVersion}. Implementation goals now follow this design.</div>`
      : pending
        ? `<div class="design-pending-note"><span class="design-spinner" aria-hidden="true"></span><span>Revision in progress${pending.title ? ` · ${esc(pending.title.replace(/^Revise design:\s*/i, ''))}` : ''}</span></div>`
        : `<div class="design-review">
            <textarea class="design-review-input" data-design-comment="${esc(item.id)}" rows="2" placeholder="Request changes to v${latestVersion}..." spellcheck="false"></textarea>
            <div class="design-review-actions">
              <button class="design-btn primary" type="button" data-design-approve="${esc(item.id)}" data-design-id="${esc(designId)}"${busy ? ' disabled' : ''}>Approve design</button>
              <button class="design-btn" type="button" data-design-request="${esc(item.id)}" data-design-id="${esc(designId)}"${busy ? ' disabled' : ''}>Request changes</button>
            </div>
            <div class="design-review-error" data-design-error="${esc(item.id)}" hidden></div>
          </div>`;
    const selected = selectedItemIds.has(item.id) ? ' selected' : '';
    return `<div class="board-card design ${esc(status)}${selected}" data-item-id="${esc(item.id)}" data-kind="design" data-design-id="${esc(designId)}" data-conversation-id="${esc(design.conversationId || data.conversationId || '')}" style="left:${box.x}px;top:${box.y}px;width:${box.width}px;height:${box.height}px">
      <div class="board-card-head design-head">
        <span class="board-card-kind design-kind">DESIGN</span>
        <span class="design-status ${esc(status)}">${esc(designStatusLabel(status))}</span>
        <button class="board-card-task" type="button" data-board-task="${esc(design.conversationId || data.conversationId || '')}" data-board-block="${esc(design.createdByBlockId || '')}" title="Switch to this workspace and locate the design node">${esc(data.taskTitle || 'Workspace')}</button>
      </div>
      <div class="design-body" data-wheel-scroll>
        <div class="design-title-row">
          <div class="board-card-title design-title">${esc(design.title || 'Design')}</div>
          <select class="design-version-select" data-design-version="${esc(item.id)}" title="Preview another version" aria-label="Preview version">${versionOptions}</select>
        </div>
        <div class="design-preview">
          <iframe class="design-frame" src="${previewSrc}" sandbox="allow-scripts allow-forms allow-modals allow-popups" title="${esc((design.title || 'Design') + ' preview')}" loading="lazy"></iframe>
        </div>
        <div class="design-meta">
          <span>Latest v${latestVersion}</span>
          ${approvedVersion ? `<span>Approved v${approvedVersion}</span>` : ''}
          <span>${comments.length} comment${comments.length === 1 ? '' : 's'}</span>
          <span title="${esc((design.nodeIds || []).join(', '))}">${(design.nodeIds || []).length} design node${(design.nodeIds || []).length === 1 ? '' : 's'}</span>
        </div>
        ${commentsHtml}
        ${reviewHtml}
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
    if (isEditingNote() || isEditingDesign() || dragState || resizeState || marquee) {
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
    }
    applySelection();
    renderStrokes();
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
      const convTitle = (YAH.state.state.projects || [])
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
      const factor = Math.exp(-ev.deltaY * 0.0014);
      const nextScale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, view.scale * factor));
      if (nextScale === view.scale) return;
      const wx = (p.x - view.x) / view.scale;
      const wy = (p.y - view.y) / view.scale;
      view = { x: Math.round(p.x - wx * nextScale), y: Math.round(p.y - wy * nextScale), scale: nextScale };
      applyView();
      persistView();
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
    if (ev.target.closest('.design-review, .design-version-select, iframe')) return;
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
  function setDesignError(itemId, message) {
    const el = itemsEl?.querySelector(`[data-design-error="${CSS.escape(itemId)}"]`);
    if (!el) return;
    el.textContent = String(message || '');
    el.hidden = !message;
  }

  function setDesignBusy(itemId, busy) {
    const card = itemsEl?.querySelector(`[data-item-id="${CSS.escape(itemId)}"]`);
    if (!card) return;
    card.querySelectorAll('[data-design-approve],[data-design-request],[data-design-version]').forEach(btn => { btn.disabled = !!busy; });
    card.classList.toggle('busy', !!busy);
  }

  async function approveDesignItem(itemId, designId) {
    const item = items.find(it => it.id === itemId && it.kind === 'design');
    if (!item || !designId || designBusy.has(itemId)) return;
    designBusy.add(itemId);
    setDesignBusy(itemId, true);
    setDesignError(itemId, '');
    try {
      const res = await api.approveDesign(designId, {});
      if (res?.design && item.data) {
        item.data = { ...item.data, design: res.design };
        item.updatedAt = Date.now();
      }
      designBusy.delete(itemId);
      renderItems();
      toast('Design approved', 'success');
    } catch (error) {
      designBusy.delete(itemId);
      setDesignBusy(itemId, false);
      setDesignError(itemId, error.message || 'Approve failed');
      toast(error.message || 'Approve failed');
    }
  }

  async function requestDesignChange(itemId, designId) {
    const item = items.find(it => it.id === itemId && it.kind === 'design');
    if (!item || !designId || designBusy.has(itemId)) return;
    const input = itemsEl?.querySelector(`.design-review-input[data-design-comment="${CSS.escape(itemId)}"]`);
    const body = String(input?.value || '').trim();
    if (!body) {
      setDesignError(itemId, 'Describe the changes you want before requesting a revision.');
      input?.focus();
      return;
    }
    designBusy.add(itemId);
    setDesignBusy(itemId, true);
    setDesignError(itemId, '');
    try {
      const res = await api.requestDesignChanges(designId, {
        body,
        version: Number(item.data?.design?.latestVersion) || undefined,
      });
      if (res?.design && item.data) {
        item.data = { ...item.data, design: res.design };
        item.updatedAt = Date.now();
      }
      designBusy.delete(itemId);
      renderItems();
      toast('Revision requested', 'success');
    } catch (error) {
      designBusy.delete(itemId);
      setDesignBusy(itemId, false);
      setDesignError(itemId, error.message || 'Request changes failed');
      toast(error.message || 'Request changes failed');
    }
  }

  /* block-task chip and delete/send actions */
  surface.addEventListener('click', ev => {
    if (ev.target.closest('[data-board-resize]')) {
      ev.stopPropagation();
      ev.preventDefault();
      return;
    }
    const approveBtn = ev.target.closest('[data-design-approve]');
    if (approveBtn) {
      ev.stopPropagation();
      ev.preventDefault();
      const card = approveBtn.closest('[data-item-id]');
      approveDesignItem(card?.dataset.itemId || '', approveBtn.dataset.designId || card?.dataset.designId || '');
      return;
    }
    const requestBtn = ev.target.closest('[data-design-request]');
    if (requestBtn) {
      ev.stopPropagation();
      ev.preventDefault();
      const card = requestBtn.closest('[data-item-id]');
      requestDesignChange(card?.dataset.itemId || '', requestBtn.dataset.designId || card?.dataset.designId || '');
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

  document.addEventListener('pointermove', ev => {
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
      if (ev.pointerId !== panState.pointerId) return;
      const dx = ev.clientX - panState.sx;
      const dy = ev.clientY - panState.sy;
      if (!panState.moved && Math.hypot(dx, dy) < 2) return;
      panState.moved = true;
      view = { ...view, x: panState.vx + dx, y: panState.vy + dy };
      applyView();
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
    renderItems();
  });
  itemsEl.addEventListener('focusout', ev => {
    if (!ev.target.closest?.('.design-review-input')) return;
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
    if (!types.includes('text/plain') && !types.includes('application/x-yah-block')) return;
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
      const raw = ev.dataTransfer.getData('application/x-yah-block') || ev.dataTransfer.getData('text/plain') || '{}';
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

  YAH.board = { configure, render, refresh, onBoardEvent, onDesignEvent, onBlockUpdate, toast, setTool, fitView, resetView };
})();
