'use strict';

(function () {
  const YAH = (window.YAH = window.YAH || {});
  const HARD_BLOCK = 'button, a, input, textarea, select, option, label, [contenteditable="true"], [role="button"], [role="menuitem"], .project-row, .sidebar-resizer, .scroll-control, .space-dock';
  const SOFT_BLOCK = `${HARD_BLOCK}, .modal, .context-menu, .question-drawer, .node, .canvas-viewport, .pane`;
  const SURFACES = '.sidebar, .window-controls, .space-overlay, .subrail, .subcontent';
  const SCROLLERS = '.sidebar-scroll, .subrail, .subcontent, .tool-list, .skill-list, .skill-rules';
  let drag = null;

  function inScrollbar(el, ev) {
    if (!el) return false;
    const cs = getComputedStyle(el);
    const canY = el.scrollHeight > el.clientHeight + 1 && /(auto|scroll)/.test(cs.overflowY);
    const canX = el.scrollWidth > el.clientWidth + 1 && /(auto|scroll)/.test(cs.overflowX);
    if (!canY && !canX) return false;
    const rect = el.getBoundingClientRect();
    const sbW = el.offsetWidth - el.clientWidth;
    const sbH = el.offsetHeight - el.clientHeight;
    if (canY && sbW > 0 && ev.clientX >= rect.left + el.clientWidth) return true;
    if (canX && sbH > 0 && ev.clientY >= rect.top + el.clientHeight) return true;
    return false;
  }

  function scrollbarBlocked(target, ev) {
    const scroller = target.closest(SCROLLERS);
    return scroller ? inScrollbar(scroller, ev) : false;
  }

  function surfaceFor(target, ev) {
    if (!(target instanceof Element)) return null;
    if (target.closest(HARD_BLOCK)) return null;
    const explicit = target.closest('[data-window-drag]');
    if (explicit) return scrollbarBlocked(target, ev) ? null : explicit;
    if (target.closest(SOFT_BLOCK)) return null;
    const surface = target.closest(SURFACES);
    if (!surface) return null;
    if (surface.classList.contains('subcontent') && target !== surface) return null;
    if (scrollbarBlocked(target, ev)) return null;
    return surface;
  }

  function closeWindow() {
    if (window.yah?.close) window.yah.close();
    else window.close();
  }

  function applyMove() {
    if (!drag || !drag.bounds) return;
    const nx = Math.round(drag.bounds.x + (drag.lastX - drag.startX));
    const ny = Math.round(drag.bounds.y + (drag.lastY - drag.startY));
    if (nx === drag.winX && ny === drag.winY) return;
    drag.winX = nx;
    drag.winY = ny;
    window.yah?.moveWindow?.(nx, ny);
  }

  function scheduleMove() {
    if (!drag || drag.raf) return;
    drag.raf = requestAnimationFrame(() => {
      if (!drag) return;
      drag.raf = 0;
      applyMove();
    });
  }

  function startDrag(ev, surface) {
    if (!window.yah?.moveWindow || !window.yah?.getWindowBounds) return;
    drag = {
      pointerId: ev.pointerId,
      surface,
      startX: ev.screenX,
      startY: ev.screenY,
      lastX: ev.screenX,
      lastY: ev.screenY,
      bounds: null,
      winX: null,
      winY: null,
      raf: 0,
    };
    ev.preventDefault();
    ev.stopPropagation();
    document.body.classList.add('window-dragging');
    try { surface.setPointerCapture(ev.pointerId); } catch (_) {}
    Promise.resolve(window.yah.getWindowBounds()).then(bounds => {
      if (!drag || !bounds) return;
      drag.bounds = bounds;
      applyMove();
    }).catch(() => {});
  }

  function endDrag(ev) {
    if (!drag || (ev && ev.pointerId !== undefined && ev.pointerId !== drag.pointerId)) return;
    if (drag.raf) cancelAnimationFrame(drag.raf);
    applyMove();
    const { surface, pointerId } = drag;
    drag = null;
    document.body.classList.remove('window-dragging');
    try { surface.releasePointerCapture?.(pointerId); } catch (_) {}
  }

  document.addEventListener('pointerdown', ev => {
    const surface = surfaceFor(ev.target, ev);
    if (!surface) return;
    if (ev.button === 2) {
      ev.preventDefault();
      ev.stopPropagation();
      closeWindow();
      return;
    }
    if (ev.button !== 0 || drag) return;
    startDrag(ev, surface);
  }, true);

  document.addEventListener('pointermove', ev => {
    if (!drag || ev.pointerId !== drag.pointerId) return;
    drag.lastX = ev.screenX;
    drag.lastY = ev.screenY;
    scheduleMove();
  }, true);

  document.addEventListener('pointerup', endDrag, true);
  document.addEventListener('pointercancel', endDrag, true);
  document.addEventListener('lostpointercapture', ev => {
    if (drag && ev.pointerId === drag.pointerId) endDrag(ev);
  }, true);

  document.addEventListener('contextmenu', ev => {
    if (surfaceFor(ev.target, ev)) ev.preventDefault();
  }, true);

  YAH.windowDrag = { surfaceFor };
})();
