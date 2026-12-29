'use strict';

// Project-level collaboration board (right panel): report cards dragged from
// any task's chain, freehand pen strokes, and human annotation notes that can
// be sent to the Agent as a new requirement in the linked task.
(function () {
  const YAH = (window.YAH = window.YAH || {});
  const api = YAH.api;
  const { esc } = YAH.dom;

  const surface = document.getElementById('board-surface');
  const itemsEl = document.getElementById('board-items');
  const drawLayer = document.getElementById('board-draw-layer');
  const emptyEl = document.getElementById('board-empty');
  const toastEl = document.getElementById('board-toast');
  const toolBtns = document.querySelectorAll('.board-tool');

  let callbacks = {};
  let projectId = '';
  let loaded = false;
  let items = [];
  let listSig = '';
  let activeTool = 'select';
  let dragState = null;
  let drawing = null;
  let refreshTimer = 0;
  let toastTimer = 0;
  let pendingRerender = false;
  let noteSaveTimers = new Map();
  let noteSavePromises = new Map();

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

  function toast(text, tone = 'error') {
    if (!toastEl) return;
    toastEl.textContent = String(text || '');
    toastEl.className = `board-toast show ${tone || 'info'}`;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastEl.className = 'board-toast'; }, 2600);
  }

  function isEditingNote() {
    return !!(document.activeElement && document.activeElement.closest && document.activeElement.closest('.board-note-text'));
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
    drawLayer.innerHTML = strokes.map(item => {
      const data = item.data || {};
      const d = strokePath(data.points);
      if (!d) return '';
      return `<path d="${d}" fill="none" stroke="${esc(data.color || '#d97757')}" stroke-width="${Number(data.width) || 2}" stroke-linecap="round" stroke-linejoin="round" data-stroke-id="${esc(item.id)}"/>`;
    }).join('');
  }

  function renderReportCard(item) {
    const data = item.data || {};
    const snap = data.snapshot || {};
    const x = Number.isFinite(Number(data.x)) ? Number(data.x) : 42;
    const y = Number.isFinite(Number(data.y)) ? Number(data.y) : 42;
    const width = Number(data.width) || 268;
    const running = snap.status === 'running' || snap.status === 'waiting' || snap.status === 'queued';
    return `<div class="board-card report" data-item-id="${esc(item.id)}" data-kind="report" data-conversation-id="${esc(snap.conversationId || item.conversationId || '')}" data-block-id="${esc(snap.blockId || item.blockId || '')}" style="left:${x}px;top:${y}px;width:${width}px">
      <div class="board-card-head">
        <span class="board-card-kind">报告</span>
        ${running ? '<span class="board-card-running">运行中</span>' : ''}
        <button class="board-card-task" type="button" data-board-task="${esc(snap.conversationId || item.conversationId || '')}" data-board-block="${esc(snap.blockId || item.blockId || '')}" title="切换到该任务并定位 Block">${esc(snap.taskTitle || data.taskTitle || '未命名任务')}</button>
        <button class="board-card-delete" type="button" data-board-delete title="从画布移除卡片（Block 保留）" aria-label="移除卡片">×</button>
      </div>
      <div class="board-card-title">${esc(snap.title || snap.blockId || 'Block')}</div>
      <div class="board-card-body">${esc(snap.body || '')}</div>
      <div class="board-card-foot"><span class="mono">${esc(snap.blockId || item.blockId || '')}</span><span class="dot">·</span><span>${esc(snap.branch || '')}</span><span class="dot">·</span><span>双击打开 Block</span></div>
    </div>`;
  }

  function renderNote(item) {
    const data = item.data || {};
    const x = Number.isFinite(Number(data.x)) ? Number(data.x) : 42;
    const y = Number.isFinite(Number(data.y)) ? Number(data.y) : 42;
    const width = Number(data.width) || 236;
    const sent = data.sent === true;
    const text = String(data.text || '');
    const hasText = !!text.trim();
    return `<div class="board-note${sent ? ' sent' : ''}" data-item-id="${esc(item.id)}" data-kind="note" data-conversation-id="${esc(item.conversationId || '')}" style="left:${x}px;top:${y}px;width:${width}px">
      <div class="board-note-head"><i></i><span>你的批注</span><button class="board-card-delete" type="button" data-board-delete title="删除批注" aria-label="删除批注">×</button></div>
      <div class="board-note-text${hasText ? '' : ' empty'}" contenteditable="${sent ? 'false' : 'true'}" spellcheck="false" data-placeholder="写下你的想法…" data-note-id="${esc(item.id)}">${esc(text)}</div>
      <div class="board-note-foot">
        ${sent ? '<span class="board-note-sent">已发给 Agent</span>' : `<button class="board-send-btn" type="button" data-board-send${hasText ? '' : ' disabled'}>发给 Agent</button>`}
        <span class="board-note-tag">${esc(data.taskTitle || (item.conversationId ? '任务' : ''))}</span>
      </div>
    </div>`;
  }

  function renderItems() {
    if (!itemsEl) return;
    if (isEditingNote() || dragState?.moved) {
      pendingRerender = true;
      renderStrokes();
      return;
    }
    pendingRerender = false;
    const visible = items.filter(item => item.kind === 'report' || item.kind === 'note');
    const html = visible.map(item => item.kind === 'report' ? renderReportCard(item) : renderNote(item)).join('');
    const sig = JSON.stringify(visible.map(item => [item.id, item.updatedAt, item.data]));
    if (sig !== listSig) {
      listSig = sig;
      itemsEl.innerHTML = html;
    }
    renderStrokes();
    if (emptyEl) emptyEl.hidden = items.length > 0;
  }

  async function load(force = false) {
    const pid = currentProjectId();
    if (!pid) {
      projectId = '';
      loaded = false;
      items = [];
      listSig = '';
      if (itemsEl) itemsEl.innerHTML = '';
      renderStrokes();
      if (emptyEl) emptyEl.hidden = true;
      return;
    }
    if (!force && pid === projectId && loaded) { renderItems(); return; }
    if (pid !== projectId) {
      // Never leave another project's cards on screen while the new board loads.
      projectId = pid;
      loaded = false;
      items = [];
      listSig = '';
      if (itemsEl) itemsEl.innerHTML = '';
      renderStrokes();
      if (emptyEl) emptyEl.hidden = true;
    }
    try {
      const res = await api.getBoard(pid);
      if (currentProjectId() !== pid) return;
      projectId = pid;
      loaded = true;
      items = Array.isArray(res?.items) ? res.items : [];
      listSig = '';
      renderItems();
    } catch (error) {
      if (pid === currentProjectId()) toast(error.message || '画布加载失败');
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
      if (dragState || drawing || isEditingNote()) { pendingRerender = true; return; }
      load(true);
    }, 160);
  }

  function onBoardEvent(pid) {
    if (!pid || pid !== projectId || pid !== currentProjectId()) return;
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

  /* ---------------- drag cards / notes ---------------- */
  function surfacePoint(ev) {
    const rect = surface.getBoundingClientRect();
    return { x: ev.clientX - rect.left, y: ev.clientY - rect.top };
  }

  surface.addEventListener('pointerdown', ev => {
    if (ev.button !== 0) return;
    if (ev.target.closest('.board-tools') || ev.target.closest('button')) return;
    if (activeTool === 'draw') {
      const p = surfacePoint(ev);
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', `M ${p.x} ${p.y}`);
      path.setAttribute('fill', 'none');
      path.setAttribute('stroke', '#d97757');
      path.setAttribute('stroke-width', '2');
      path.setAttribute('stroke-linecap', 'round');
      path.setAttribute('stroke-linejoin', 'round');
      drawLayer.appendChild(path);
      drawing = { path, points: [[Math.round(p.x), Math.round(p.y)]] };
      try { surface.setPointerCapture(ev.pointerId); } catch (_) {}
      ev.preventDefault();
      return;
    }
    if (activeTool === 'text') {
      if (ev.target.closest('.board-card') || ev.target.closest('.board-note')) return;
      addNoteAt(surfacePoint(ev));
      ev.preventDefault();
      return;
    }
    if (activeTool !== 'select') return;
    const el = ev.target.closest('.board-card, .board-note');
    if (!el) return;
    if (el.classList.contains('board-note') && ev.target.closest('.board-note-text')) return;
    const rect = surface.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    dragState = {
      el,
      itemId: el.dataset.itemId || '',
      ox: ev.clientX - elRect.left,
      oy: ev.clientY - elRect.top,
      sx: ev.clientX,
      sy: ev.clientY,
      moved: false,
      bounds: rect,
    };
  });
  /* block-task chip and delete/send actions */
  surface.addEventListener('click', ev => {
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
    const card = ev.target.closest('.board-card.report');
    if (!card) return;
    ev.preventDefault();
    callbacks.onOpenBlock?.(card.dataset.blockId || '', card.dataset.conversationId || '');
  });

  document.addEventListener('pointermove', ev => {
    if (drawing) {
      const p = surfacePoint(ev);
      const last = drawing.points[drawing.points.length - 1];
      if (!last || Math.hypot(p.x - last[0], p.y - last[1]) >= 2) {
        drawing.points.push([Math.round(p.x), Math.round(p.y)]);
        drawing.path.setAttribute('d', strokePath(drawing.points));
      }
      return;
    }
    if (!dragState) return;
    if (!dragState.moved && Math.hypot(ev.clientX - dragState.sx, ev.clientY - dragState.sy) < 4) return;
    if (!dragState.moved) {
      dragState.moved = true;
      dragState.el.classList.add('dragging');
      if (isEditingNote()) document.activeElement?.blur?.();
    }
    const cardW = Math.min(dragState.el.offsetWidth || 220, dragState.bounds.width - 8);
    const x = Math.max(4, Math.min(dragState.bounds.width - cardW - 4, ev.clientX - dragState.bounds.left - dragState.ox));
    const y = Math.max(4, Math.min(dragState.bounds.height - 36, ev.clientY - dragState.bounds.top - dragState.oy));
    dragState.el.style.left = `${Math.round(x)}px`;
    dragState.el.style.top = `${Math.round(y)}px`;
  });
  document.addEventListener('pointerup', async () => {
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
        toast(error.message || '保存圈注失败');
      }
      return;
    }
    if (!dragState) return;
    const state = dragState;
    dragState = null;
    state.el.classList.remove('dragging');
    if (!state.moved) {
      if (pendingRerender) renderItems();
      return;
    }
    const item = items.find(it => it.id === state.itemId);
    if (!item) return;
    const x = parseFloat(state.el.style.left) || 0;
    const y = parseFloat(state.el.style.top) || 0;
    item.data = { ...(item.data || {}), x: Math.round(x), y: Math.round(y) };
    listSig = '';
    try { await api.updateBoardItem(item.id, { data: { x: item.data.x, y: item.data.y } }); } catch (_) {}
    renderItems();
  });

  async function removeItem(itemId) {
    const item = items.find(it => it.id === itemId);
    if (!item) return;
    try {
      await api.deleteBoardItem(itemId);
      items = items.filter(it => it.id !== itemId);
      listSig = '';
      renderItems();
      toast(item.kind === 'note' ? '批注已删除' : '已从画布移除卡片（Block 保留）', 'info');
    } catch (error) {
      toast(error.message || '删除失败');
    }
  }

  /* ---------------- notes ---------------- */
  async function addNoteAt(point) {
    const pid = projectId || currentProjectId();
    if (!pid) return;
    const x = Math.max(4, Math.min((surface.clientWidth || 600) - 240, point.x));
    const y = Math.max(4, Math.min((surface.clientHeight || 600) - 120, point.y));
    const convId = activeConversationId();
    try {
      const res = await api.createBoardItem(pid, { kind: 'note', conversationId: convId, data: { x: Math.round(x), y: Math.round(y), width: 236, text: '' } });
      if (!res?.item) return;
      items.push(res.item);
      listSig = '';
      renderItems();
      const textEl = itemsEl.querySelector(`.board-note-text[data-note-id="${CSS.escape(res.item.id)}"]`);
      if (textEl) textEl.focus();
    } catch (error) {
      toast(error.message || '创建批注失败');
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
    listSig = '';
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
      toast('先写下批注内容，再发给 Agent', 'info');
      if (textEl) textEl.focus();
      return;
    }
    if (btn) { btn.disabled = true; btn.textContent = '发送中…'; }
    try {
      const res = await api.sendBoardNote(itemId);
      if (res?.item) {
        const idx = items.findIndex(it => it.id === itemId);
        if (idx >= 0) items[idx] = res.item;
      }
      listSig = '';
      renderItems();
      toast('已发给 Orchestrator，已加入任务链', 'success');
      callbacks.onNoteSent?.(res);
    } catch (error) {
      if (btn) { btn.disabled = false; btn.textContent = '发给 Agent'; }
      toast(error.message || '发送失败');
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
    const p = surfacePoint(ev);
    const x = Math.max(4, Math.min((surface.clientWidth || 600) - 270, p.x - 120));
    const y = Math.max(4, Math.min((surface.clientHeight || 600) - 120, p.y - 24));
    try {
      const res = await api.createBoardItem(pid, {
        kind: 'report',
        conversationId: payload.conversationId || '',
        blockId: payload.blockId,
        data: { x: Math.round(x), y: Math.round(y), width: 268 },
      });
      if (res?.item) {
        items.push(res.item);
        listSig = '';
        renderItems();
        toast('已生成报告卡', 'success');
      }
    } catch (error) {
      toast(error.message || '生成报告卡失败');
    }
  });

  YAH.board = { configure, render, refresh, onBoardEvent, onBlockUpdate, toast, setTool };
})();
