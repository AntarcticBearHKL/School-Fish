'use strict';

(function () {
  const YAH = (window.YAH = window.YAH || {});
  const { esc, ICONS } = YAH.dom;
  const projectsEl = document.getElementById('project-groups');
  const rhsiEl = document.getElementById('rhsi-groups');
  const addProjectBtn = document.getElementById('add-project');
  const appBody = document.getElementById('app-body');
  const sidebarEl = document.getElementById('sidebar');
  const resizer = document.getElementById('sidebar-resizer');
  const sidebarToggle = document.getElementById('sidebar-toggle');
  const sidebarRestore = document.getElementById('sidebar-restore');
  const systemToggle = document.getElementById('system-menu-toggle');
  const systemFloat = document.getElementById('system-menu-float');
  const systemMenu = document.getElementById('system-menu');
  let callbacks = {};

  const SIDEBAR_MIN = 180;
  const SIDEBAR_MAX = 440;
  const SIDEBAR_DEFAULT = 236;
  let sidebarWidth = SIDEBAR_DEFAULT;
  let sidebarCollapsed = false;
  let resizeRaf = 0;
  let systemMenuAnchor = null;

  function storedValue(key, fallback) {
    try { return localStorage.getItem(key) ?? fallback; } catch (_) { return fallback; }
  }
  function storeValue(key, value) {
    try { localStorage.setItem(key, String(value)); } catch (_) {}
  }
  const collapsedProjects = new Set();
  try {
    const saved = JSON.parse(localStorage.getItem('yah.collapsedProjects') || '[]');
    if (Array.isArray(saved)) saved.forEach(id => { if (typeof id === 'string') collapsedProjects.add(id); });
  } catch (_) {}
  function saveCollapsedProjects() {
    storeValue('yah.collapsedProjects', JSON.stringify([...collapsedProjects]));
  }
  function setProjectCollapsed(projectId, collapsed) {
    if (collapsed) collapsedProjects.add(projectId);
    else collapsedProjects.delete(projectId);
    saveCollapsedProjects();
    const groups = [
      ...projectsEl.querySelectorAll('.project-group[data-project]'),
      ...(rhsiEl ? rhsiEl.querySelectorAll('.project-group[data-project]') : []),
    ];
    const group = groups.find(el => el.dataset.project === projectId);
    if (!group) return;
    group.classList.toggle('collapsed', collapsed);
    group.querySelector('.project-row')?.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
  }
  function notifyCanvasResize() {
    cancelAnimationFrame(resizeRaf);
    resizeRaf = requestAnimationFrame(() => window.dispatchEvent(new Event('resize')));
  }
  function maxSidebarWidth() {
    return Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, Math.round(window.innerWidth * 0.42)));
  }
  function applySidebarWidth(raw) {
    const value = Number(raw);
    const width = Math.max(SIDEBAR_MIN, Math.min(maxSidebarWidth(), Math.round(Number.isFinite(value) && value > 0 ? value : SIDEBAR_DEFAULT)));
    sidebarWidth = width;
    document.documentElement.style.setProperty('--sidebar-w', `${width}px`);
    return width;
  }
  function setSidebarCollapsed(next, { persist = true, notify = true } = {}) {
    sidebarCollapsed = !!next;
    if (sidebarCollapsed) {
      appBody.classList.add('sidebar-collapsed');
    } else {
      applySidebarWidth(sidebarWidth);
      appBody.classList.remove('sidebar-collapsed');
    }
    closeSystemMenu();
    if (sidebarRestore) {
      sidebarRestore.setAttribute('aria-hidden', sidebarCollapsed ? 'false' : 'true');
      sidebarRestore.tabIndex = sidebarCollapsed ? 0 : -1;
    }
    if (sidebarToggle) sidebarToggle.setAttribute('aria-expanded', sidebarCollapsed ? 'false' : 'true');
    if (persist) storeValue('yah.sidebarCollapsed', sidebarCollapsed ? '1' : '0');
    if (notify) notifyCanvasResize();
  }

  /* ---------------- system menu (Agent / Tools / Provider / Setting) ---------------- */
  function closeSystemMenu() {
    if (!systemMenu) return;
    systemMenu.classList.add('hidden');
    systemMenu.setAttribute('aria-hidden', 'true');
    systemMenuAnchor?.setAttribute('aria-expanded', 'false');
    systemMenuAnchor = null;
  }
  function openSystemMenu(anchor) {
    if (!systemMenu || !anchor) return;
    systemMenuAnchor = anchor;
    systemMenu.classList.remove('hidden');
    systemMenu.setAttribute('aria-hidden', 'false');
    anchor.setAttribute('aria-expanded', 'true');
    const rect = anchor.getBoundingClientRect();
    const menuWidth = 168;
    const menuHeight = systemMenu.offsetHeight || 184;
    const left = Math.max(8, Math.min(window.innerWidth - menuWidth - 8, rect.left));
    const top = Math.min(window.innerHeight - menuHeight - 8, rect.bottom + 8);
    systemMenu.style.left = `${Math.round(left)}px`;
    systemMenu.style.top = `${Math.round(top)}px`;
  }
  function toggleSystemMenu(anchor, ev) {
    ev?.preventDefault?.();
    ev?.stopPropagation?.();
    if (!systemMenu) return;
    const isOpen = !systemMenu.classList.contains('hidden');
    const sameAnchor = systemMenuAnchor === anchor;
    if (isOpen && sameAnchor) { closeSystemMenu(); return; }
    if (isOpen) closeSystemMenu();
    openSystemMenu(anchor);
  }
  function wireSystemMenu() {
    if (!systemMenu) return;
    systemToggle?.addEventListener('click', ev => toggleSystemMenu(systemToggle, ev));
    systemFloat?.addEventListener('click', ev => toggleSystemMenu(systemFloat, ev));
    systemMenu.addEventListener('click', ev => {
      const item = ev.target.closest('[data-system-menu]');
      if (!item) return;
      ev.preventDefault();
      ev.stopPropagation();
      const kind = item.dataset.systemMenu;
      closeSystemMenu();
      if (kind === 'agent') callbacks.onOpenAgentConfig?.();
      else if (kind === 'tools') callbacks.onOpenTools?.();
      else if (kind === 'provider') callbacks.onOpenProvider?.();
      else if (kind === 'settings') callbacks.onOpenSettings?.();
    });
    document.addEventListener('pointerdown', ev => {
      if (systemMenu.classList.contains('hidden')) return;
      if (systemMenu.contains(ev.target)) return;
      if (systemToggle?.contains(ev.target) || systemFloat?.contains(ev.target)) return;
      closeSystemMenu();
    }, true);
    document.addEventListener('keydown', ev => {
      if (ev.key === 'Escape' && !systemMenu.classList.contains('hidden')) closeSystemMenu();
    });
    window.addEventListener('resize', closeSystemMenu);
    sidebarEl?.querySelector('.sidebar-scroll')?.addEventListener('scroll', closeSystemMenu, { passive: true });
  }

  function initLayout() {
    applySidebarWidth(storedValue('yah.sidebarWidth', SIDEBAR_DEFAULT));
    setSidebarCollapsed(storedValue('yah.sidebarCollapsed', '0') === '1', { persist: false, notify: false });

    sidebarToggle?.addEventListener('click', ev => {
      ev.preventDefault();
      ev.stopPropagation();
      setSidebarCollapsed(true);
    });
    sidebarRestore?.addEventListener('click', ev => {
      ev.preventDefault();
      ev.stopPropagation();
      setSidebarCollapsed(false);
    });

    wireSystemMenu();

    if (!resizer) return;
    let drag = null;
    resizer.addEventListener('pointerdown', ev => {
      if (ev.button !== 0 || sidebarCollapsed) return;
      ev.preventDefault();
      ev.stopPropagation();
      drag = {
        pointerId: ev.pointerId,
        startX: ev.clientX,
        startWidth: sidebarEl ? sidebarEl.getBoundingClientRect().width : sidebarWidth,
      };
      document.body.classList.add('sidebar-resizing');
      try { resizer.setPointerCapture(ev.pointerId); } catch (_) {}
    });
    resizer.addEventListener('pointermove', ev => {
      if (!drag || ev.pointerId !== drag.pointerId) return;
      applySidebarWidth(drag.startWidth + (ev.clientX - drag.startX));
      notifyCanvasResize();
    });
    const endResize = ev => {
      if (!drag || (ev && ev.pointerId !== drag.pointerId)) return;
      drag = null;
      document.body.classList.remove('sidebar-resizing');
      try { resizer.releasePointerCapture(ev.pointerId); } catch (_) {}
      storeValue('yah.sidebarWidth', sidebarWidth);
      notifyCanvasResize();
    };
    resizer.addEventListener('pointerup', endResize);
    resizer.addEventListener('pointercancel', endResize);
    resizer.addEventListener('dblclick', () => {
      applySidebarWidth(SIDEBAR_DEFAULT);
      storeValue('yah.sidebarWidth', sidebarWidth);
      notifyCanvasResize();
    });
    window.addEventListener('resize', () => {
      if (!sidebarCollapsed) applySidebarWidth(sidebarWidth);
    });
  }

  function configure(next) { callbacks = { ...callbacks, ...(next || {}) }; }

  function rhsiScopeLabel(scope, projects) {
    if (!scope || scope === 'global') return '全局';
    return (projects || []).find(project => project.id === scope)?.name || '项目';
  }

  function renderRhsi(projects) {
    if (!rhsiEl) return;
    const state = YAH.state.state;
    const rhsiProject = projects.find(project => project.kind === 'rhsi');
    if (!rhsiProject) { rhsiEl.innerHTML = ''; return; }
    const collapsed = collapsedProjects.has(rhsiProject.id);
    const automationActive = !!state.automationActive;
    const roots = (rhsiProject.roots || []).slice().sort((a, b) => {
      const sa = a.rhsiMeta?.source === 'system' ? 0 : 1;
      const sb = b.rhsiMeta?.source === 'system' ? 0 : 1;
      if (sa !== sb) return sa - sb;
      return (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0);
    });
    const rows = roots.map(root => {
      const active = !automationActive && root.id === state.activeConversationId;
      const title = root.title || '未命名';
      const source = root.rhsiMeta?.source || '';
      const scope = root.rhsiScope || '';
      let tag = '';
      if (source === 'paired') tag = '↔';
      else if (source === 'automation') tag = rhsiScopeLabel(scope, projects);
      else if (scope === 'global') tag = '全局';
      const tipLines = [title];
      if (source === 'automation') tipLines.push('自动触发');
      if (tag && tag !== '↔') tipLines.push(`范围：${tag}`);
      const tip = tipLines.join('\n');
      return `<div class="root-item rhsi-root-item${active ? ' active' : ''}" data-conversation-row="${esc(root.id)}">
        <button class="root-row" type="button" data-conversation="${esc(root.id)}" title="${esc(tip)}">
          <span class="root-title">${esc(title)}</span>
          ${tag ? `<span class="root-branch rhsi-scope-tag">${esc(tag)}</span>` : ''}
        </button>
      </div>`;
    }).join('');
    rhsiEl.innerHTML = `<section class="project-group rhsi-group${collapsed ? ' collapsed' : ''}" data-project="${esc(rhsiProject.id)}">
      <div class="project-row rhsi-row" data-open-project="${esc(rhsiProject.id)}" aria-expanded="${collapsed ? 'false' : 'true'}" title="RHSI · ${esc(rhsiProject.directories?.[0] || '')}">
        <span class="rhsi-mark">R</span>
        <span class="project-name">${esc(rhsiProject.name)}</span>
        <span class="rhsi-row-sub">self</span>
      </div>
      <div class="project-roots">
        <div class="root-item rhsi-auto-item${automationActive ? ' active' : ''}">
          <button class="root-row rhsi-auto-row" type="button" data-open-automation title="自动化">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M13 3 5 13.5h6L10 21l8-10.5h-6Z"/></svg>
            <span class="root-title">自动化</span>
            <span class="root-branch rhsi-auto-count" id="rhsi-auto-count"></span>
          </button>
        </div>
        ${rows}
      </div>
    </section>`;
    YAH.automation?.updateSidebarCount?.();
  }

  function render() {
    const state = YAH.state.state;
    const projects = state.projects || [];
    const existingIds = new Set(projects.map(project => project.id));
    let pruned = false;
    for (const id of [...collapsedProjects]) {
      if (!existingIds.has(id)) { collapsedProjects.delete(id); pruned = true; }
    }
    if (pruned) saveCollapsedProjects();
    renderRhsi(projects);
    const normalProjects = projects.filter(project => project.kind !== 'rhsi');
    projectsEl.innerHTML = normalProjects.length ? normalProjects.map(project => {
      const roots = Array.isArray(project.roots) ? project.roots : [];
      const collapsed = collapsedProjects.has(project.id);
      const rows = roots.map(root => {
        const active = !state.automationActive && root.id === state.activeConversationId;
        const title = root.title || '未命名';
        const branch = String(root.branch || '').trim();
        const tip = branch ? `${title}\n分支：${branch}` : title;
        return `<div class="root-item${active ? ' active' : ''}" data-conversation-row="${esc(root.id)}">
          <button class="root-row${active ? ' active' : ''}" type="button" data-conversation="${esc(root.id)}" title="${esc(tip)}">
            <span class="root-title">${esc(title)}</span>
            ${branch ? `<span class="root-branch" title="画布分支 ${esc(branch)}">${esc(branch)}</span>` : ''}
          </button>
          <button class="root-memory-btn" type="button" data-task-memory="${esc(project.id)}" data-tip="短期记忆" aria-label="短期记忆">${ICONS.memory}</button>
        </div>`;
      }).join('');
      return `<section class="project-group${collapsed ? ' collapsed' : ''}" data-project="${esc(project.id)}">
        <div class="project-row" data-open-project="${esc(project.id)}" aria-expanded="${collapsed ? 'false' : 'true'}" title="${esc(project.directories?.join(' · ') || project.name)}">
          <span class="project-name">${esc(project.name)}</span>
          <div class="project-icons">
            <button class="project-icon-btn" type="button" data-new-task="${esc(project.id)}" aria-label="新建任务" data-tip="新建任务">${ICONS.plus}</button>
            <button class="project-icon-btn" type="button" data-env="${esc(project.id)}" aria-label="环境变量" data-tip="环境变量">${ICONS.env}</button>
            <button class="project-icon-btn" type="button" data-work-memory="${esc(project.id)}" aria-label="工作检索" data-tip="工作检索与记忆">${ICONS.memory}</button>
          </div>
        </div>
        <div class="project-roots">
          ${rows}
        </div>
      </section>`;
    }).join('') : '';
  }

  rhsiEl?.addEventListener('contextmenu', ev => {
    const row = ev.target.closest('.root-item[data-conversation-row]');
    if (!row) return;
    ev.preventDefault();
    ev.stopPropagation();
    callbacks.onConversationContextMenu?.(row.dataset.conversationRow, ev.clientX, ev.clientY);
  });
  rhsiEl?.addEventListener('click', ev => {
    const automation = ev.target.closest('[data-open-automation]');
    if (automation) {
      ev.preventDefault();
      ev.stopPropagation();
      callbacks.onOpenAutomation?.();
      return;
    }
    const row = ev.target.closest('[data-conversation]');
    if (row) {
      callbacks.onSelectConversation?.(row.dataset.conversation);
      return;
    }
    const project = ev.target.closest('[data-open-project]');
    if (project) {
      const projectId = project.dataset.openProject;
      setProjectCollapsed(projectId, !collapsedProjects.has(projectId));
    }
  });

  projectsEl.addEventListener('contextmenu', ev => {
    const row = ev.target.closest('.root-item[data-conversation-row]');
    if (row) {
      ev.preventDefault();
      ev.stopPropagation();
      callbacks.onConversationContextMenu?.(row.dataset.conversationRow, ev.clientX, ev.clientY);
      return;
    }
    const group = ev.target.closest('.project-group[data-project]');
    if (!group) return;
    ev.preventDefault();
    ev.stopPropagation();
    callbacks.onProjectContextMenu?.(group.dataset.project, ev.clientX, ev.clientY);
  });
  projectsEl.addEventListener('click', ev => {
    const newTask = ev.target.closest('[data-new-task]');
    if (newTask) {
      ev.stopPropagation();
      const projectId = newTask.dataset.newTask;
      if (collapsedProjects.has(projectId)) setProjectCollapsed(projectId, false);
      callbacks.onNewTask?.(projectId);
      return;
    }
    const env = ev.target.closest('[data-env]');
    if (env) {
      ev.stopPropagation();
      callbacks.onEnv?.(env.dataset.env);
      return;
    }
    const workMemory = ev.target.closest('[data-work-memory]');
    if (workMemory) {
      ev.stopPropagation();
      callbacks.onWorkMemory?.(workMemory.dataset.workMemory);
      return;
    }
    const taskMemory = ev.target.closest('[data-task-memory]');
    if (taskMemory) {
      ev.stopPropagation();
      callbacks.onTaskMemory?.(taskMemory.dataset.taskMemory);
      return;
    }
    const row = ev.target.closest('[data-conversation]');
    if (row) {
      callbacks.onSelectConversation?.(row.dataset.conversation);
      return;
    }
    const project = ev.target.closest('[data-open-project]');
    if (project) {
      const projectId = project.dataset.openProject;
      setProjectCollapsed(projectId, !collapsedProjects.has(projectId));
    }
  });
  addProjectBtn.addEventListener('click', () => callbacks.onNewProject?.());
  initLayout();

  YAH.sidebar = { configure, render };
})();
