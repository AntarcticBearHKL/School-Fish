'use strict';

(function () {
  const YAH = (window.YAH = window.YAH || {});
  const overlay = document.getElementById('operation-overlay');
  const titleEl = document.getElementById('operation-title');
  const detailEl = document.getElementById('operation-detail');
  let visible = false;

  function show(options = {}) {
    if (!overlay) return;
    visible = true;
    if (titleEl) titleEl.textContent = String(options.title || 'Working...');
    if (detailEl) detailEl.textContent = String(options.detail || '');
    overlay.hidden = false;
    overlay.classList.add('open');
    overlay.setAttribute('aria-hidden', 'false');
  }

  function update(options = {}) {
    if (!overlay || !visible) return;
    if (options.title !== undefined && titleEl) titleEl.textContent = String(options.title || '');
    if (options.detail !== undefined && detailEl) detailEl.textContent = String(options.detail || '');
  }

  function hide() {
    if (!overlay) return;
    visible = false;
    overlay.classList.remove('open');
    overlay.hidden = true;
    overlay.setAttribute('aria-hidden', 'true');
  }

  YAH.operationOverlay = {
    show,
    update,
    hide,
    isVisible: () => visible,
  };
})();
