'use strict';

(function () {
  const SFH = (window.SFH = window.SFH || {});
  const { esc } = SFH.dom;
  const menu = document.getElementById('context-menu');

  let open = false;
  let items = [];

  function close() {
    if (!open) return;
    open = false;
    menu.classList.add('hidden');
    menu.setAttribute('aria-hidden', 'true');
    menu.innerHTML = '';
    items = [];
    document.body.classList.remove('context-menu-open');
  }

  function openMenu(list = [], x = 0, y = 0) {
    items = Array.isArray(list) ? list : [];
    if (!items.length) return;
    menu.innerHTML = items.map((item, index) => (
      `<button class="context-menu-item${item.danger ? ' danger' : ''}" type="button" role="menuitem" data-menu-index="${index}">${item.icon || ''}<span>${esc(item.label)}</span></button>`
    )).join('');
    menu.classList.remove('hidden');
    menu.setAttribute('aria-hidden', 'false');
    document.body.classList.add('context-menu-open');
    open = true;
    const width = menu.offsetWidth;
    const height = menu.offsetHeight;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    menu.style.left = `${Math.max(8, Math.min(vw - width - 8, Math.round(x)))}px`;
    menu.style.top = `${Math.max(8, Math.min(vh - height - 8, Math.round(y)))}px`;
  }

  menu.addEventListener('click', ev => {
    const button = ev.target.closest('[data-menu-index]');
    if (!button) return;
    const item = items[Number(button.dataset.menuIndex)];
    close();
    item?.action?.();
  });
  document.addEventListener('pointerdown', ev => {
    if (!open) return;
    if (ev.target.closest('#context-menu')) return;
    close();
  }, true);
  document.addEventListener('mousedown', ev => {
    if (!open) return;
    if (ev.target.closest('#context-menu')) return;
    close();
  }, true);
  document.addEventListener('touchstart', ev => {
    if (!open) return;
    if (ev.target.closest('#context-menu')) return;
    close();
  }, true);
  document.addEventListener('keydown', ev => {
    if (!open) return;
    if (ev.key === 'Escape') ev.stopImmediatePropagation();
    close();
  }, true);
  document.addEventListener('wheel', close, { capture: true, passive: true });
  document.addEventListener('contextmenu', ev => {
    if (open && !ev.target.closest('#context-menu')) close();
  }, true);
  document.addEventListener('click', ev => {
    if (!open) return;
    if (ev.target.closest('#context-menu')) return;
    close();
  }, true);
  document.addEventListener('visibilitychange', close);
  window.addEventListener('blur', close);
  window.addEventListener('resize', close);
  window.addEventListener('scroll', close, true);
  // Also close when the user drags/moves the native window from a drag region.
  window.sfh?.onWindowActivity?.(() => close());

  SFH.contextmenu = { open: openMenu, close };
})();
