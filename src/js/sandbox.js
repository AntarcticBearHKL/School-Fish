'use strict';

// Chain header sandbox entry: a small status button that opens the sandbox
// window for the active chain.
(function () {
  const YAH = (window.YAH = window.YAH || {});
  const api = YAH.api;

  const triggerEl = document.getElementById('sb-trigger');
  const labelEl = document.getElementById('sb-label');
  if (!triggerEl) return;

  let context = { chainId: '', conversationId: '', projectId: '' };
  let status = null;
  let loadError = '';
  let requestSeq = 0;

  function render() {
    const hasChain = !!context.chainId;
    triggerEl.hidden = !hasChain;
    if (!hasChain) return;
    const unavailable = !!(status && (status.available === false || status.error)) || (!status && !!loadError);
    const errorText = status?.error || loadError || '';
    triggerEl.classList.toggle('sb-unavailable', unavailable);
    if (labelEl) labelEl.textContent = 'Sandbox';
    triggerEl.title = unavailable
      ? `Sandbox unavailable: ${errorText || 'helper unavailable'}`
      : 'Open sandbox window';
  }

  function applyStatus(next) {
    status = next || null;
    loadError = '';
    render();
  }

  async function refresh() {
    if (!context.chainId || !api?.getSandboxStatus) {
      status = null;
      loadError = '';
      render();
      return;
    }
    const seq = ++requestSeq;
    try {
      const res = await api.getSandboxStatus(context);
      if (seq !== requestSeq) return;
      applyStatus(res);
    } catch (error) {
      if (seq !== requestSeq) return;
      loadError = String(error?.message || error || 'Failed to read sandbox status');
      if (!status) status = { chainId: context.chainId, available: false, error: loadError };
      render();
    }
  }

  function onChainChange(detail) {
    const chain = detail?.chain || null;
    const conv = detail?.conversation || null;
    let projectId = conv?.projectId || '';
    if (!projectId && conv?.id) {
      try { projectId = YAH.state?.projectOfConversation?.(conv.id)?.id || ''; } catch (_) {}
    }
    const next = {
      chainId: chain?.id || '',
      conversationId: conv?.id || '',
      projectId,
    };
    const changed = next.chainId !== context.chainId || next.conversationId !== context.conversationId;
    context = next;
    if (changed) {
      status = null;
      loadError = '';
      requestSeq += 1;
    }
    render();
    if (context.chainId) refresh();
  }

  function openWindow() {
    if (!context.chainId) return;
    try { YAH.canvas?.closeChainMenus?.(); } catch (_) {}
    const payload = {
      chainId: context.chainId,
      conversationId: context.conversationId,
      projectId: context.projectId,
    };
    if (window.yah?.openSandboxWindow) {
      Promise.resolve(window.yah.openSandboxWindow(payload)).catch(() => {});
      return;
    }
    const query = new URLSearchParams({ window: 'sandbox', ...payload }).toString();
    window.open(`/window.html?${query}`, '_blank', 'popup=yes,width=720,height=640');
  }

  triggerEl.addEventListener('click', ev => {
    ev.stopPropagation();
    openWindow();
  });
  document.addEventListener('yah:chain-changed', ev => onChainChange(ev.detail || {}));

  YAH.sandbox = {
    refresh,
    open: openWindow,
    getStatus: () => status,
    getContext: () => ({ ...context }),
  };
})();
