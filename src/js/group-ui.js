'use strict';

// Parallel group node UI: the node itself is an ordinary card and never
// expands on click. Its toolbar's "Expand" button (or double-click) opens a
// workspace overlay with a blurred backdrop and one large white box holding
// the thread card grid. This layer supports wheel zoom and drag pan
// (left-drag on empty area or middle-drag anywhere). Right-click returns to
// the previous layer; left-clicking blank space keeps the layer open; Escape
// also closes it.
(function () {
  const TMF = (window.TMF = window.TMF || {});
  const PART_KEYS = ['status', 'toolbar', 'title', 'body', 'merge', 'foot'];
  const expanded = new Set();
  const selectedThread = new Map(); // groupId -> thread block id
  let overlay = null;
  let world = null;
  let box = null;
  let grid = null;
  let openGroupId = '';
  const view = { x: 0, y: 0, scale: 1 };
  let pan = null;
  let suppressClick = false;

  function isThreadBlock(block) {
    return !!block && block.kind === 'task' && !!block.inputMeta?.threadGroupId;
  }

  function threadsFor(groupId, allBlocks) {
    const list = Array.isArray(allBlocks) ? allBlocks : [];
    return list
      .filter(block => isThreadBlock(block) && String(block.inputMeta.threadGroupId) === String(groupId))
      .sort((a, b) => (Number(a.inputMeta?.threadIndex) || 0) - (Number(b.inputMeta?.threadIndex) || 0) || (Number(a.seq) || 0) - (Number(b.seq) || 0));
  }

  function elementFromHtml(html) {
    const template = document.createElement('template');
    template.innerHTML = String(html || '').trim();
    return template.content.firstElementChild || null;
  }

  function applyParts(el, parts) {
    if (!el._partEls) el._partEls = {};
    for (let i = 0; i < PART_KEYS.length; i += 1) {
      const key = PART_KEYS[i];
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
        const nextKeyEl = PART_KEYS.slice(i + 1).map(k => el._partEls[k]?.el).find(node => node && node.parentNode === el);
        if (nextKeyEl) el.insertBefore(nextEl, nextKeyEl);
        else el.appendChild(nextEl);
      }
      el._partEls[key] = { sig: html, el: nextEl };
    }
  }

  function threadClass(thread, selected) {
    const paused = thread.status !== 'done' && !!(thread.inputMeta?.pausedAt || thread.inputMeta?.pauseRequestedAt);
    const status = paused ? 'cancelled' : String(thread.status || 'queued');
    return `group-thread node role-worker status-${status}${paused ? ' paused' : ''}${selected ? ' selected' : ''}`;
  }

  function applyView() {
    if (!world) return;
    world.style.transform = `translate(${Math.round(view.x)}px, ${Math.round(view.y)}px) scale(${view.scale})`;
    if (overlay) overlay.style.backgroundPosition = `${Math.round(view.x)}px ${Math.round(view.y)}px`;
  }

  function fitBox() {
    if (!overlay || !box) return;
    const W = overlay.clientWidth || window.innerWidth;
    const H = overlay.clientHeight || window.innerHeight;
    const bw = box.offsetWidth || 720;
    const bh = box.offsetHeight || 320;
    const scale = Math.min(1, (W - 80) / bw, (H - 140) / bh);
    view.scale = Math.max(0.25, scale);
    view.x = Math.round((W - bw * view.scale) / 2);
    view.y = Math.round((H - bh * view.scale) / 2);
    applyView();
  }

  function ensureOverlay() {
    if (overlay) return overlay;
    overlay = document.createElement('div');
    overlay.className = 'group-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.innerHTML = '<div class="group-overlay-world"><div class="group-overlay-box"><div class="group-thread-grid"></div></div></div>';
    const host = document.getElementById('canvas-wrap') || document.body;
    host.appendChild(overlay);
    world = overlay.querySelector('.group-overlay-world');
    box = overlay.querySelector('.group-overlay-box');
    grid = overlay.querySelector('.group-thread-grid');

    overlay.addEventListener('pointerdown', ev => {
      if (!openGroupId) return;
      const onThread = !!ev.target.closest?.('.group-thread[data-thread-id]');
      const panButton = ev.button === 1 || (ev.button === 0 && !onThread);
      if (!panButton) return;
      ev.preventDefault();
      ev.stopPropagation();
      pan = { pointerId: ev.pointerId, sx: ev.clientX, sy: ev.clientY, vx: view.x, vy: view.y, moved: false };
      suppressClick = false;
      overlay.classList.add('panning');
      try { overlay.setPointerCapture(ev.pointerId); } catch (_) {}
    });
    overlay.addEventListener('pointermove', ev => {
      if (!pan) return;
      const dx = ev.clientX - pan.sx;
      const dy = ev.clientY - pan.sy;
      if (!pan.moved && Math.hypot(dx, dy) > 3) pan.moved = true;
      if (pan.moved) {
        view.x = pan.vx + dx;
        view.y = pan.vy + dy;
        applyView();
      }
    });
    const endPan = ev => {
      if (!pan) return;
      const current = pan;
      pan = null;
      overlay.classList.remove('panning');
      try { overlay.releasePointerCapture(ev.pointerId); } catch (_) {}
      if (current.moved) suppressClick = true;
    };
    overlay.addEventListener('pointerup', endPan);
    overlay.addEventListener('pointercancel', endPan);
    overlay.addEventListener('wheel', ev => {
      if (!openGroupId) return;
      ev.preventDefault();
      ev.stopPropagation();
      const rect = overlay.getBoundingClientRect();
      const mx = ev.clientX - rect.left;
      const my = ev.clientY - rect.top;
      const factor = Math.exp(-ev.deltaY * 0.0014);
      const nextScale = Math.min(2.5, Math.max(0.25, view.scale * factor));
      const wx = (mx - view.x) / view.scale;
      const wy = (my - view.y) / view.scale;
      view.scale = nextScale;
      view.x = mx - wx * nextScale;
      view.y = my - wy * nextScale;
      applyView();
    }, { passive: false });
    overlay.addEventListener('contextmenu', ev => {
      if (!openGroupId) return;
      ev.preventDefault();
      ev.stopPropagation();
      close();
    });
    overlay.addEventListener('dblclick', ev => {
      const threadEl = ev.target.closest?.('.group-thread[data-thread-id]');
      if (!threadEl) return;
      ev.preventDefault();
      ev.stopPropagation();
      TMF.canvas?.openReport?.(threadEl.dataset.threadId || '');
    });
    overlay.addEventListener('click', ev => {
      ev.stopPropagation();
      if (suppressClick) { suppressClick = false; return; }
      const threadEl = ev.target.closest?.('.group-thread[data-thread-id]');
      if (!threadEl || !openGroupId) return;
      const id = threadEl.dataset.threadId || '';
      const prev = selectedThread.get(openGroupId) || '';
      const next = prev === id ? '' : id;
      selectedThread.set(openGroupId, next);
      for (const el of grid.querySelectorAll('.group-thread[data-thread-id]')) {
        el.classList.toggle('selected', el.dataset.threadId === next);
      }
      TMF.canvas?.setThreadSelection?.(next);
    });
    document.addEventListener('keydown', ev => {
      if (ev.key === 'Escape' && openGroupId) close();
    });
    // Clicking outside the expanded canvas (e.g. sidebar) closes it; clicks
    // inside the right canvas are handled by the overlay pan/click logic.
    document.addEventListener('click', ev => {
      if (!openGroupId || !overlay) return;
      const target = ev.target;
      if (!(target instanceof Node)) return;
      if (overlay.contains(target)) return;
      if (target.closest?.('.floating-toolbar')) return;
      close();
    }, true);
    window.addEventListener('resize', () => { if (openGroupId) fitBox(); });
    return overlay;
  }

  function renderThreads(groupId) {
    if (!grid || !groupId) return;
    const allBlocks = TMF.state?.state?.conversation?.blocks || [];
    const threads = threadsFor(groupId, allBlocks);
    const selectedId = selectedThread.get(groupId) || '';
    const seen = new Set();
    threads.forEach(thread => {
      seen.add(thread.id);
      let threadEl = grid.querySelector(`.group-thread[data-thread-id="${thread.id}"]`);
      if (!threadEl) {
        threadEl = document.createElement('div');
        threadEl.dataset.threadId = thread.id;
        grid.appendChild(threadEl);
      }
      const cls = threadClass(thread, selectedId === thread.id);
      if (threadEl.className !== cls) threadEl.className = cls;
      applyParts(threadEl, TMF.nodeCard.parts(thread, 'worker', allBlocks));
    });
    for (const threadEl of [...grid.querySelectorAll('.group-thread[data-thread-id]')]) {
      if (!seen.has(threadEl.dataset.threadId)) threadEl.remove();
    }
    if (!threads.length) {
      if (!grid.querySelector('.group-thread-empty')) {
        const empty = document.createElement('div');
        empty.className = 'group-thread-empty';
        empty.textContent = 'No parallel tasks';
        grid.appendChild(empty);
      }
    } else {
      const empty = grid.querySelector('.group-thread-empty');
      if (empty) empty.remove();
    }
  }

  function open(groupId) {
    if (!groupId) return;
    if (openGroupId && openGroupId !== groupId) {
      expanded.delete(openGroupId);
      selectedThread.delete(openGroupId);
    }
    ensureOverlay();
    openGroupId = groupId;
    expanded.clear();
    expanded.add(groupId);
    TMF.canvas?.setThreadSelection?.('');
    renderThreads(groupId);
    overlay.classList.add('open');
    fitBox();
    TMF.canvas?.refreshFloatingToolbar?.();
  }

  function close() {
    if (!openGroupId) return;
    const groupId = openGroupId;
    openGroupId = '';
    expanded.clear();
    pan = null;
    const hadThread = selectedThread.has(groupId);
    selectedThread.delete(groupId);
    if (hadThread) TMF.canvas?.setThreadSelection?.('');
    if (overlay) overlay.classList.remove('open', 'panning');
    TMF.canvas?.refreshFloatingToolbar?.();
  }

  function toggle(groupId) {
    if (!groupId) return;
    if (openGroupId === groupId) close();
    else open(groupId);
  }

  // Keep an open overlay's thread cards in sync with SSE updates. Group cards
  // on the canvas stay ordinary cards and never render inline expansion.
  function sync(_shell, block, allBlocks) {
    if (!block || block.kind !== 'group') return;
    if (openGroupId === block.id) renderThreads(block.id, allBlocks);
  }

  function isExpanded(groupId) { return !!groupId && openGroupId === groupId; }

  TMF.groupUi = { isThreadBlock, threadsFor, toggle, open, close, sync, isExpanded, expanded };
})();
