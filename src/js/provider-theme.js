'use strict';

// Applies Too Many Fish's floating-window chrome to the embedded Provider runtime page:
// floating window controls, blank-area dragging / right-click close, maximized
// state, and graceful fallback initials for provider logos.
(function () {
  const body = document.body;
  if (!body) return;
  const tmf = window.tmf || null;
  body.classList.add('provider-shell');
  if (tmf) body.classList.add('electron');

  document.addEventListener('contextmenu', ev => ev.preventDefault());

  /* ---------- floating window controls ---------- */
  const controls = document.createElement('div');
  controls.className = 'window-controls';
  controls.setAttribute('aria-label', 'Window controls');
  controls.innerHTML = `
    <button class="win-btn" id="provider-win-min" type="button" title="Minimize" aria-label="Minimize">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14"/></svg>
    </button>
    <button class="win-btn" id="provider-win-max" type="button" title="Maximize" aria-label="Maximize">
      <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="1.5"/></svg>
    </button>
    <button class="win-btn close" id="provider-win-close" type="button" title="Close" aria-label="Close">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>
    </button>`;
  body.appendChild(controls);

  const closeWindow = () => {
    if (tmf?.close) tmf.close();
    else window.close();
  };
  controls.querySelector('#provider-win-min').addEventListener('click', ev => {
    ev.stopPropagation();
    tmf?.minimize?.();
  });
  controls.querySelector('#provider-win-max').addEventListener('click', ev => {
    ev.stopPropagation();
    tmf?.maximize?.();
  });
  controls.querySelector('#provider-win-close').addEventListener('click', ev => {
    ev.stopPropagation();
    closeWindow();
  });

  function syncMaximized() {
    if (!tmf?.isMaximized) return;
    Promise.resolve(tmf.isMaximized()).then(maximized => {
      body.classList.toggle('window-maximized', !!maximized);
    }).catch(() => {});
  }
  if (tmf) {
    syncMaximized();
    tmf.onWindowActivity?.(syncMaximized);
  }

  /* ---------- blank-area drag + right-click close ---------- */
  const BLOCKED = 'button, a, input, textarea, select, option, label, [role="button"], [role="switch"], [contenteditable="true"], .switch, .window-controls, .layer.open, .toast-stack, .provider-row, .provider-detail, .provider-tabs, .model-row, .form-row';
  const SURFACE = '.page-head, .empty-providers, .provider-list, .provider-item, .settings-page, .canvas';

  function dragSurfaceFor(target) {
    if (!(target instanceof Element)) return null;
    if (target.closest(BLOCKED)) return null;
    if (!target.closest('.canvas')) return null;
    return target.closest(SURFACE);
  }

  let drag = null;

  function applyDrag() {
    if (!drag || !drag.bounds || !tmf?.moveWindow) return;
    const nx = Math.round(drag.bounds.x + (drag.lastX - drag.startX));
    const ny = Math.round(drag.bounds.y + (drag.lastY - drag.startY));
    if (nx === drag.winX && ny === drag.winY) return;
    drag.winX = nx;
    drag.winY = ny;
    tmf.moveWindow(nx, ny);
  }

  function scheduleDragMove() {
    if (!drag || drag.raf) return;
    drag.raf = requestAnimationFrame(() => {
      if (!drag) return;
      drag.raf = 0;
      applyDrag();
    });
  }

  function endDrag(ev) {
    if (!drag || (ev && ev.pointerId !== undefined && ev.pointerId !== drag.pointerId)) return;
    if (drag.raf) cancelAnimationFrame(drag.raf);
    applyDrag();
    const { surface, pointerId } = drag;
    drag = null;
    body.classList.remove('window-dragging');
    try { surface.releasePointerCapture?.(pointerId); } catch (_) {}
  }

  document.addEventListener('pointerdown', ev => {
    const target = ev.target;
    if (!(target instanceof Element)) return;
    const surface = dragSurfaceFor(target);
    if (ev.button === 2) {
      if (surface) {
        ev.preventDefault();
        ev.stopPropagation();
        closeWindow();
      }
      return;
    }
    if (ev.button !== 0 || !tmf?.moveWindow || !tmf?.getWindowBounds || !surface || drag) return;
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
    body.classList.add('window-dragging');
    try { surface.setPointerCapture?.(ev.pointerId); } catch (_) {}
    Promise.resolve(tmf.getWindowBounds()).then(bounds => {
      if (!drag || !bounds) return;
      drag.bounds = bounds;
      applyDrag();
    }).catch(() => {});
  }, true);

  document.addEventListener('pointermove', ev => {
    if (!drag || ev.pointerId !== drag.pointerId) return;
    drag.lastX = ev.screenX;
    drag.lastY = ev.screenY;
    scheduleDragMove();
  }, true);
  document.addEventListener('pointerup', endDrag, true);
  document.addEventListener('pointercancel', endDrag, true);
  document.addEventListener('lostpointercapture', ev => {
    if (drag && ev.pointerId === drag.pointerId) endDrag(ev);
  }, true);

  /* ---------- fallback initials for providers without a logo ---------- */
  function fixLogos() {
    document.querySelectorAll('.provider-logo, .preset-logo').forEach(el => {
      if (el.textContent.trim()) return;
      const name = (el.closest('.provider-item')?.querySelector('.provider-name')?.textContent
        || el.closest('.preset-card')?.querySelector('.preset-name')?.textContent
        || '').trim();
      if (!name) return;
      const compact = name.replace(/[^A-Za-z0-9\u4e00-\u9fa5]/g, '');
      el.textContent = (compact || name).slice(0, 2).toUpperCase();
    });
  }
  let logoRaf = 0;
  const scheduleLogos = () => {
    if (logoRaf) return;
    logoRaf = requestAnimationFrame(() => {
      logoRaf = 0;
      fixLogos();
    });
  };
  const observer = new MutationObserver(scheduleLogos);
  const page = document.getElementById('page');
  const addLayer = document.getElementById('addLayer');
  if (page) observer.observe(page, { childList: true, subtree: true });
  if (addLayer) observer.observe(addLayer, { childList: true, subtree: true });
  scheduleLogos();
})();
