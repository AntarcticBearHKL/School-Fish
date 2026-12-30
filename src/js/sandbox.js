'use strict';

// Chain header sandbox entry: network mode switch + read-only path management.
// All policy mutations go through the host API; the popover itself is a small
// overlay inside the chain header and never changes the three-column layout.
(function () {
  const YAH = (window.YAH = window.YAH || {});
  const api = YAH.api;

  const headEl = document.getElementById('chain-head');
  const triggerEl = document.getElementById('sb-trigger');
  const labelEl = document.getElementById('sb-label');
  const popEl = document.getElementById('sb-pop');
  const segEl = document.getElementById('sb-seg');
  const writableEl = document.getElementById('sb-writable-text');
  const readonlyEl = document.getElementById('sb-readonly-text');
  const customListEl = document.getElementById('sb-custom-list');
  const addBtnEl = document.getElementById('sb-add-path');
  const noteEl = document.getElementById('sb-note');
  if (!headEl || !triggerEl || !popEl || !segEl) return;

  const MODE_LABELS = {
    none: '沙箱 · 禁止',
    lan: '沙箱 · 内网',
    internet: '沙箱 · 外网',
  };
  const MODE_NAMES = {
    none: '禁止网络',
    lan: '允许内网',
    internet: '允许外网',
  };
  const DEFAULT_WRITABLE = '用户目录 · 当前项目 · 当前 worktree';
  const DEFAULT_READONLY = '系统目录 · Windows / Program Files · 工具链';

  let context = { chainId: '', conversationId: '', projectId: '' };
  let status = null;
  let loadError = '';
  let open = false;
  let busy = false;
  let note = { text: '', tone: '' };
  let requestSeq = 0;

  function setNote(text, tone = '') {
    note = { text: String(text || ''), tone };
    renderNote();
  }

  function renderNote() {
    if (!noteEl) return;
    if (!note.text) {
      noteEl.hidden = true;
      noteEl.textContent = '';
      noteEl.className = 'sb-note';
      return;
    }
    noteEl.hidden = false;
    noteEl.textContent = note.text;
    noteEl.className = `sb-note${note.tone === 'error' ? ' error' : ''}`;
  }

  function writableSummary(current) {
    if (!current) return DEFAULT_WRITABLE;
    const parts = ['用户目录'];
    if (Array.isArray(current.projectDirs) && current.projectDirs.length) parts.push('当前项目');
    if (Array.isArray(current.worktreeDirs) && current.worktreeDirs.length) parts.push('当前 worktree');
    if (Array.isArray(current.extraWritableDirs) && current.extraWritableDirs.length) parts.push('其他授权目录');
    return parts.join(' · ');
  }

  function renderCustomPaths(current) {
    if (!customListEl) return;
    customListEl.textContent = '';
    const paths = Array.isArray(current?.readonlyPaths) ? current.readonlyPaths : [];
    for (const pathValue of paths) {
      const row = document.createElement('div');
      row.className = 'sb-custom-row';
      const text = document.createElement('span');
      text.className = 'sb-custom-path';
      text.textContent = pathValue;
      text.title = pathValue;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'sb-custom-remove';
      remove.dataset.path = pathValue;
      remove.title = '移除只读路径';
      remove.setAttribute('aria-label', `移除只读路径 ${pathValue}`);
      remove.textContent = '×';
      row.append(text, remove);
      customListEl.appendChild(row);
    }
  }

  function render() {
    const hasChain = !!context.chainId;
    triggerEl.hidden = !hasChain;
    if (!hasChain) {
      if (open) setOpen(false);
      return;
    }
    const mode = status?.networkMode && MODE_LABELS[status.networkMode] ? status.networkMode : 'internet';
    const unavailable = !!(status && (status.available === false || status.error)) || (!status && !!loadError);
    const errorText = status?.error || loadError || '';
    triggerEl.dataset.mode = mode;
    triggerEl.classList.toggle('sb-unavailable', unavailable);
    if (labelEl) labelEl.textContent = MODE_LABELS[mode];
    triggerEl.title = unavailable
      ? `沙箱不可用：${errorText || 'helper 不可用'}`
      : `沙箱设置 · ${MODE_NAMES[mode]}`;
    triggerEl.classList.toggle('open', open);
    triggerEl.setAttribute('aria-expanded', open ? 'true' : 'false');
    popEl.hidden = !open;
    headEl.classList.toggle('sb-open', open);

    for (const btn of segEl.querySelectorAll('button[data-mode]')) {
      btn.classList.toggle('on', btn.dataset.mode === mode);
      btn.disabled = busy || !status;
      btn.setAttribute('aria-selected', btn.dataset.mode === mode ? 'true' : 'false');
    }
    if (writableEl) writableEl.textContent = writableSummary(status);
    if (readonlyEl) readonlyEl.textContent = DEFAULT_READONLY;
    renderCustomPaths(status);
    if (addBtnEl) addBtnEl.disabled = busy || !status;
    renderNote();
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
      loadError = String(error?.message || error || '沙箱状态读取失败');
      if (!status) {
        status = {
          chainId: context.chainId,
          networkMode: 'internet',
          available: false,
          error: loadError,
          readonlyPaths: [],
        };
      }
      render();
    }
  }

  function setOpen(next) {
    const value = !!next && !!context.chainId;
    if (value === open) return;
    open = value;
    if (open) {
      note = { text: '', tone: '' };
      render();
      refresh();
    } else {
      render();
    }
  }

  function close() {
    if (open) setOpen(false);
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
      note = { text: '', tone: '' };
      if (open) setOpen(false);
    }
    render();
    if (context.chainId) refresh();
  }

  function apiContext() {
    return {
      chainId: context.chainId,
      conversationId: context.conversationId,
      projectId: context.projectId,
    };
  }

  triggerEl.addEventListener('click', ev => {
    ev.stopPropagation();
    if (!context.chainId) return;
    if (!open) {
      try { YAH.canvas?.closeChainMenus?.(); } catch (_) {}
    }
    setOpen(!open);
  });

  popEl.addEventListener('click', ev => ev.stopPropagation());

  segEl.addEventListener('click', async ev => {
    const btn = ev.target.closest('button[data-mode]');
    if (!btn || busy) return;
    ev.stopPropagation();
    const mode = btn.dataset.mode;
    if (!MODE_NAMES[mode] || (status && status.networkMode === mode && !status.error)) return;
    if (!context.chainId) return;
    busy = true;
    setNote('');
    render();
    try {
      const res = await api.setSandboxNetworkMode({ ...apiContext(), networkMode: mode });
      busy = false;
      applyStatus(res?.status || null);
      if (res?.changed) {
        const killed = Number(res.killed) || 0;
        setNote(killed > 0
          ? `已切换为「${MODE_NAMES[mode]}」，终止了 ${killed} 个正在运行的沙箱进程`
          : `已切换为「${MODE_NAMES[mode]}」`);
      }
      render();
    } catch (error) {
      busy = false;
      render();
      setNote(String(error?.message || error || '切换网络模式失败'), 'error');
    }
  });

  addBtnEl?.addEventListener('click', async ev => {
    ev.stopPropagation();
    if (busy || !context.chainId) return;
    let picked = [];
    try {
      if (window.yah?.pickDirectories) {
        picked = await window.yah.pickDirectories();
      } else {
        const value = window.prompt('输入只读目录路径');
        if (value) picked = [value];
      }
    } catch (_) { picked = []; }
    const paths = (Array.isArray(picked) ? picked : []).map(value => String(value || '').trim()).filter(Boolean);
    if (!paths.length) return;
    busy = true;
    setNote('');
    render();
    let added = 0;
    let latestStatus = null;
    try {
      for (const target of paths) {
        const res = await api.addSandboxReadonlyPath({ ...apiContext(), path: target });
        latestStatus = res?.status || latestStatus;
        if (res?.changed !== false) added += 1;
      }
      busy = false;
      applyStatus(latestStatus || status);
      setNote(added > 1 ? `已添加 ${added} 个只读路径` : added === 1 ? '已添加只读路径' : '该路径已在只读路径中');
      render();
    } catch (error) {
      busy = false;
      render();
      setNote(String(error?.message || error || '添加只读路径失败'), 'error');
    }
  });

  customListEl?.addEventListener('click', async ev => {
    const btn = ev.target.closest('.sb-custom-remove');
    if (!btn || busy || !context.chainId) return;
    ev.stopPropagation();
    const target = btn.dataset.path || '';
    if (!target) return;
    busy = true;
    setNote('');
    render();
    try {
      const res = await api.removeSandboxReadonlyPath({ ...apiContext(), path: target });
      busy = false;
      applyStatus(res?.status || null);
      setNote('已移除只读路径');
      render();
    } catch (error) {
      busy = false;
      render();
      setNote(String(error?.message || error || '移除只读路径失败'), 'error');
    }
  });

  document.addEventListener('click', ev => {
    if (!open) return;
    if (ev.target.closest?.('#sb-trigger') || ev.target.closest?.('#sb-pop')) return;
    close();
  });
  document.addEventListener('keydown', ev => {
    if (ev.key !== 'Escape' || !open) return;
    ev.preventDefault();
    close();
  });
  document.addEventListener('yah:chain-changed', ev => onChainChange(ev.detail || {}));

  YAH.sandbox = {
    refresh,
    close,
    open: () => setOpen(true),
    getStatus: () => status,
    getContext: () => ({ ...context }),
  };
})();
