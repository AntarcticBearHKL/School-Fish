'use strict';

(function () {
  const TMF = (window.TMF = window.TMF || {});
  const { esc } = TMF.dom;
  const mask = document.getElementById('task-switcher-mask');
  const input = document.getElementById('task-switcher-input');
  const listEl = document.getElementById('task-switcher-list');
  let callbacks = {};
  let items = [];
  let selection = 0;

  function configure(next) {
    callbacks = { ...callbacks, ...(next || {}) };
  }

  function collect() {
    const state = TMF.state.state;
    const out = [];
    for (const project of state.projects || []) {
      for (const root of project.roots || []) {
        out.push({
          id: root.id,
          title: root.title || root.requirementInput || 'Untitled Workspace',
          branch: String(root.branch || ''),
          projectId: project.id,
          projectName: project.name || '',
          status: root.requirementStatus || root.status || 'done',
          updatedAt: Number(root.updatedAt) || 0,
          active: root.id === state.activeConversationId,
        });
      }
    }
    // Active project's tasks first, then most recently updated.
    const activeProject = state.activeProjectId || state.conversation?.projectId || '';
    out.sort((a, b) => {
      const ap = (a.projectId === activeProject ? 0 : 1) - (b.projectId === activeProject ? 0 : 1);
      if (ap) return ap;
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });
    return out;
  }

  function filtered() {
    const q = String(input.value || '').trim().toLowerCase();
    if (!q) return items;
    return items.filter(item => `${item.title} ${item.branch} ${item.projectName}`.toLowerCase().includes(q));
  }

  function statusLabel(status) {
    if (status === 'doing') return 'In Progress';
    if (status === 'review') return 'Needs Review';
    if (status === 'inbox') return 'Inbox';
    return 'Done';
  }

  function render() {
    const list = filtered();
    if (selection >= list.length) selection = Math.max(0, list.length - 1);
    if (!list.length) {
      listEl.innerHTML = '<div class="task-switcher-empty">No matching workspaces</div>';
      return;
    }
    let lastProject = '';
    const html = [];
    list.forEach((item, index) => {
      if (item.projectName && item.projectName !== lastProject) {
        lastProject = item.projectName;
        html.push(`<div class="task-switcher-group">${esc(lastProject)}</div>`);
      }
      const dotClass = item.status === 'doing' ? 'run' : 'done';
      html.push(`<button class="task-switcher-row${index === selection ? ' active' : ''}${item.active ? ' current' : ''}" type="button" data-switch-id="${esc(item.id)}">
        <span class="task-switcher-dot ${dotClass}"></span>
        <span class="task-switcher-main">
          <span class="task-switcher-title">${esc(item.title)}</span>
          <span class="task-switcher-sub"><span>${esc(statusLabel(item.status))}</span><span class="sep">·</span><span class="mono">${esc(item.branch || '—')}</span></span>
        </span>
        ${item.active ? '<span class="task-switcher-current">Current</span>' : ''}
      </button>`);
    });
    listEl.innerHTML = html.join('');
  }

  function open() {
    if (!mask) return;
    items = collect();
    selection = Math.max(0, items.findIndex(item => item.active));
    input.value = '';
    mask.hidden = false;
    mask.setAttribute('aria-hidden', 'false');
    render();
    setTimeout(() => input.focus(), 20);
  }

  function close() {
    if (!mask) return;
    mask.hidden = true;
    mask.setAttribute('aria-hidden', 'true');
    input.value = '';
  }

  function choose(id) {
    if (!id) return;
    close();
    callbacks.onSwitch?.(id);
  }

  function isOpen() {
    return !!mask && !mask.hidden;
  }

  input?.addEventListener('input', () => { selection = 0; render(); });
  input?.addEventListener('keydown', ev => {
    const list = filtered();
    if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      selection = Math.min(list.length - 1, selection + 1);
      render();
    } else if (ev.key === 'ArrowUp') {
      ev.preventDefault();
      selection = Math.max(0, selection - 1);
      render();
    } else if (ev.key === 'Enter') {
      ev.preventDefault();
      const item = list[selection];
      if (item) choose(item.id);
    }
  });
  listEl?.addEventListener('click', ev => {
    const row = ev.target.closest('[data-switch-id]');
    if (!row) return;
    choose(row.dataset.switchId);
  });
  mask?.addEventListener('click', ev => {
    if (ev.target === mask) close();
  });
  document.addEventListener('keydown', ev => {
    if ((ev.ctrlKey || ev.metaKey) && String(ev.key).toLowerCase() === 'k') {
      const target = ev.target;
      const editable = target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);
      if (!isOpen() && editable) return;
      ev.preventDefault();
      if (isOpen()) close();
      else open();
    } else if (ev.key === 'Escape' && isOpen()) {
      ev.preventDefault();
      close();
    }
  });

  TMF.taskSwitcher = { configure, open, close, isOpen };
})();
