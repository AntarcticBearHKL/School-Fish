'use strict';

(function () {
  const TMF = (window.TMF = window.TMF || {});
  const overlay = document.getElementById('pair-overlay');
  const qrImg = document.getElementById('pair-qr');
  const statusEl = document.getElementById('pair-status');
  const addrEl = document.getElementById('pair-addr');
  const connectedEl = document.getElementById('pair-connected');

  let isOpen = false;
  let statusTimer = 0;
  let refreshSeq = 0;

  function setConnected(connected) {
    if (!connectedEl) return;
    connectedEl.textContent = connected ? 'Phone connected' : '';
    connectedEl.style.visibility = connected ? 'visible' : 'hidden';
  }

  async function loadPairing() {
    const seq = ++refreshSeq;
    if (statusEl) statusEl.textContent = 'Preparing pairing…';
    if (addrEl) addrEl.textContent = '';
    setConnected(false);
    try {
      const res = await fetch('/api/pairing', { cache: 'no-store' });
      const data = await res.json();
      if (seq !== refreshSeq || !isOpen) return;
      if (!res.ok || !data.enabled) {
        if (statusEl) statusEl.textContent = 'No LAN address available';
        if (addrEl) addrEl.textContent = 'Connect to Wi-Fi or Ethernet, then try again.';
        return;
      }
      if (qrImg) qrImg.src = data.qr || '';
      if (addrEl) addrEl.textContent = `${data.host}:${data.port}`;
      if (statusEl) statusEl.textContent = data.connected ? 'Connected' : 'Waiting for phone scan…';
      setConnected(Boolean(data.connected));
    } catch (error) {
      if (seq !== refreshSeq || !isOpen) return;
      if (statusEl) statusEl.textContent = 'Pairing service unavailable';
      if (addrEl) addrEl.textContent = String(error?.message || error);
    }
  }

  async function pollStatus() {
    if (!isOpen) return;
    try {
      const res = await fetch('/api/pairing/status', { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      if (!isOpen) return;
      if (data.connected) {
        if (statusEl) statusEl.textContent = 'Connected';
        setConnected(true);
      }
    } catch (_) { /* keep the last status */ }
  }

  function openModal() {
    if (!overlay) return;
    isOpen = true;
    overlay.classList.add('open');
    overlay.setAttribute('aria-hidden', 'false');
    void loadPairing();
    if (statusTimer) clearInterval(statusTimer);
    statusTimer = setInterval(pollStatus, 2000);
  }

  function closeModal() {
    if (!overlay || !isOpen) return;
    isOpen = false;
    overlay.classList.remove('open');
    overlay.setAttribute('aria-hidden', 'true');
    if (statusTimer) {
      clearInterval(statusTimer);
      statusTimer = 0;
    }
  }

  document.getElementById('pair-mobile-btn')?.addEventListener('click', ev => {
    ev.preventDefault();
    ev.stopPropagation();
    openModal();
  });
  document.getElementById('pair-mobile-float')?.addEventListener('click', ev => {
    ev.preventDefault();
    ev.stopPropagation();
    openModal();
  });
  document.getElementById('pair-close')?.addEventListener('click', closeModal);
  overlay?.addEventListener('click', ev => {
    if (ev.target === overlay) closeModal();
  });
  overlay?.addEventListener('contextmenu', ev => {
    ev.preventDefault();
    ev.stopPropagation();
    closeModal();
  });
  document.addEventListener('keydown', ev => {
    if (isOpen && ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      closeModal();
    }
  }, true);

  TMF.pairing = { open: openModal, close: closeModal, reload: loadPairing };
})();
