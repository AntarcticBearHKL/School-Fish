'use strict';

(function () {
  const TMF = (window.TMF = window.TMF || {});
  const { esc, ICONS } = TMF.dom;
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
  // Skeleton rows shown under each project while new workspaces are being
  // created (clone, branch and Main Chain setup). Every pending operation owns
  // a token so overlapping creates on the same project never clear each other.
  const pendingWorkspaceTokens = new Map();
  let pendingWorkspaceSeq = 0;
  try {
    const saved = JSON.parse(localStorage.getItem('tmf.collapsedProjects') || '[]');
    if (Array.isArray(saved)) saved.forEach(id => { if (typeof id === 'string') collapsedProjects.add(id); });
  } catch (_) {}
  function saveCollapsedProjects() {
    storeValue('tmf.collapsedProjects', JSON.stringify([...collapsedProjects]));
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
    if (persist) storeValue('tmf.sidebarCollapsed', sidebarCollapsed ? '1' : '0');
    if (notify) notifyCanvasResize();
  }

  /* ---------------- system menu (Tools / Provider / Setting) ---------------- */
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
      if (kind === 'tools') callbacks.onOpenTools?.();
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
    applySidebarWidth(storedValue('tmf.sidebarWidth', SIDEBAR_DEFAULT));
    setSidebarCollapsed(storedValue('tmf.sidebarCollapsed', '0') === '1', { persist: false, notify: false });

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
      storeValue('tmf.sidebarWidth', sidebarWidth);
      notifyCanvasResize();
    };
    resizer.addEventListener('pointerup', endResize);
    resizer.addEventListener('pointercancel', endResize);
    resizer.addEventListener('dblclick', () => {
      applySidebarWidth(SIDEBAR_DEFAULT);
      storeValue('tmf.sidebarWidth', sidebarWidth);
      notifyCanvasResize();
    });
    window.addEventListener('resize', () => {
      if (!sidebarCollapsed) applySidebarWidth(sidebarWidth);
    });
  }

  function configure(next) { callbacks = { ...callbacks, ...(next || {}) }; }

  let rhsiSig = '';
  function renderRhsi(projects) {
    if (!rhsiEl) return;
    const state = TMF.state.state;
    const rhsiProject = projects.find(project => project.kind === 'rhsi');
    if (!rhsiProject) {
      if (rhsiSig !== '') { rhsiSig = ''; rhsiEl.innerHTML = ''; }
      return;
    }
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
      const title = root.title || 'Untitled';
      return `<div class="root-item${active ? ' active' : ''}" data-conversation-row="${esc(root.id)}">
        <button class="root-row${active ? ' active' : ''}" type="button" data-conversation="${esc(root.id)}" title="${esc(title)}">
          <span class="root-title">${esc(title)}</span>
        </button>
      </div>`;
    }).join('');
    const html = `<section class="project-group${collapsed ? ' collapsed' : ''}" data-project="${esc(rhsiProject.id)}">
      <div class="project-row" data-open-project="${esc(rhsiProject.id)}" aria-expanded="${collapsed ? 'false' : 'true'}" title="${esc(rhsiProject.directories?.join(' · ') || rhsiProject.name)}">
        <span class="project-name">${esc(rhsiProject.name)}</span>
        <div class="project-icons">
          <button class="project-icon-btn" type="button" data-project-agent="${esc(rhsiProject.id)}" aria-label="Agent" data-tip="Agent">${ICONS.agent}</button>
        </div>
      </div>
      <div class="project-roots">
        <div class="root-item${automationActive ? ' active' : ''}">
          <button class="root-row${automationActive ? ' active' : ''}" type="button" data-open-automation title="Automation">
            <span class="root-title">Automation</span>
          </button>
        </div>
        ${rows}
      </div>
    </section>`;
    if (html === rhsiSig) return;
    rhsiSig = html;
    rhsiEl.innerHTML = html;
  }

  // Keyed sidebar DOM: project sections and workspace rows are created once and
  // patched in place. Streaming/project updates usually touch one row's count or
  // active class instead of rebuilding every project/workspace/ring node.
  const projectSections = new Map();
  function createProjectSection(project) {
    const section = document.createElement('section');
    section.className = 'project-group';
    section.dataset.project = project.id;
    section.innerHTML = `<div class="project-row" data-open-project="${esc(project.id)}" aria-expanded="true">
        <span class="project-name"></span>
        <div class="project-icons">
          <button class="project-icon-btn" type="button" data-configure-workspaces="${esc(project.id)}" aria-label="Workspaces &amp; Chains" data-tip="Workspaces &amp; Chains">${ICONS.sliders}</button>
          <button class="project-icon-btn" type="button" data-env="${esc(project.id)}" aria-label="Environment Variables" data-tip="Environment Variables">${ICONS.env}</button>
          <button class="project-icon-btn" type="button" data-project-agent="${esc(project.id)}" aria-label="Agent" data-tip="Agent">${ICONS.agent}</button>
          <button class="project-icon-btn" type="button" data-work-memory="${esc(project.id)}" aria-label="Project Memory" data-tip="Project Memory">${ICONS.memory}</button>
        </div>
      </div>
      <div class="project-roots"></div>`;
    return {
      section,
      header: section.querySelector('.project-row'),
      nameEl: section.querySelector('.project-name'),
      rootsEl: section.querySelector('.project-roots'),
      rowEls: new Map(),
      rowSigs: new Map(),
      skeletonEls: [],
    };
  }

  function createWorkspaceSkeletonRow() {
    const row = document.createElement('div');
    row.className = 'root-item root-skeleton';
    row.setAttribute('role', 'status');
    row.setAttribute('aria-label', 'Creating workspace');
    row.innerHTML = `<div class="root-skeleton-row" aria-hidden="true">
      <span class="sk-line root-skeleton-title"></span>
      <span class="sk-line root-skeleton-branch"></span>
      <span class="sk-line root-skeleton-count"></span>
    </div>`;
    return row;
  }

  function pendingCountForProject(projectId) {
    const tokens = pendingWorkspaceTokens.get(projectId);
    if (!tokens) return 0;
    let total = 0;
    for (const count of tokens.values()) total += count;
    return total;
  }

  // Starts `count` optimistic skeleton rows inside the project and returns an
  // idempotent release function to call once the real workspace data is ready.
  function beginWorkspacePending(projectId, count = 1) {
    const id = String(projectId || '').trim();
    const rows = Math.max(0, Math.floor(Number(count) || 0));
    if (!id || !rows) return () => {};
    let tokens = pendingWorkspaceTokens.get(id);
    if (!tokens) {
      tokens = new Map();
      pendingWorkspaceTokens.set(id, tokens);
    }
    const token = ++pendingWorkspaceSeq;
    tokens.set(token, rows);
    // Make sure the project is expanded so the pending workspace rows are visible.
    if (collapsedProjects.has(id)) {
      collapsedProjects.delete(id);
      saveCollapsedProjects();
    }
    render();
    let released = false;
    return (options = {}) => {
      if (released) return;
      released = true;
      const active = pendingWorkspaceTokens.get(id);
      if (!active?.delete(token)) return;
      if (!active.size) pendingWorkspaceTokens.delete(id);
      if (options.render !== false) render();
    };
  }

  function rootRowHtml(root, active) {
    const title = root.title || 'Untitled';
    const branch = String(root.branch || '').trim();
    const branchLabel = branch || '—';
    const chainTotal = Math.max(0, Number(root.chainCount) || 0);
    const workingChains = Math.max(0, Math.min(chainTotal, Number(root.workingChainCount) || 0));
    const ratio = chainTotal > 0 ? workingChains / chainTotal : 0;
    const radius = 7;
    const circumference = 2 * Math.PI * radius;
    const dashOffset = circumference * (1 - ratio);
    const statsTitle = `${chainTotal} chain${chainTotal === 1 ? '' : 's'} · ${workingChains} working`;
    const tip = `${title} / ${branchLabel}\n${statsTitle}`;
    return `<div class="root-item${active ? ' active' : ''}" data-conversation-row="${esc(root.id)}">
      <button class="root-row${active ? ' active' : ''}" type="button" data-conversation="${esc(root.id)}" title="${esc(tip)}">
        <span class="root-title">${esc(title)}</span>
        <span class="root-branch${branch ? '' : ' empty'}" title="Chain branch: ${esc(branchLabel)}"><span class="root-branch-sep">/</span>${esc(branchLabel)}</span>
        <span class="root-stats${workingChains > 0 ? ' working' : ''}${chainTotal ? '' : ' empty'}" title="${esc(statsTitle)}" aria-label="${esc(statsTitle)}">
          <svg viewBox="0 0 20 20" aria-hidden="true">
            <circle class="root-stats-track" cx="10" cy="10" r="${radius}"></circle>
            <circle class="root-stats-fill" cx="10" cy="10" r="${radius}" style="stroke-dasharray:${circumference.toFixed(2)};stroke-dashoffset:${dashOffset.toFixed(2)}"></circle>
          </svg>
          <b>${chainTotal}</b>
        </span>
      </button>
    </div>`;
  }

  function render() {
    const state = TMF.state.state;
    const projects = state.projects || [];
    const existingIds = new Set(projects.map(project => project.id));
    let pruned = false;
    for (const id of [...collapsedProjects]) {
      if (!existingIds.has(id)) { collapsedProjects.delete(id); pruned = true; }
    }
    for (const id of [...pendingWorkspaceTokens.keys()]) {
      if (!existingIds.has(id)) pendingWorkspaceTokens.delete(id);
    }
    if (pruned) saveCollapsedProjects();
    renderRhsi(projects);
    const normalProjects = projects.filter(project => project.kind !== 'rhsi');
    const desiredIds = new Set(normalProjects.map(project => project.id));
    for (const [id, cached] of [...projectSections.entries()]) {
      if (desiredIds.has(id)) continue;
      cached.section.remove();
      projectSections.delete(id);
    }
    normalProjects.forEach((project, index) => {
      let cached = projectSections.get(project.id);
      if (!cached) {
        cached = createProjectSection(project);
        projectSections.set(project.id, cached);
      }
      const collapsed = collapsedProjects.has(project.id);
      cached.section.classList.toggle('collapsed', collapsed);
      cached.header.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
      cached.header.title = project.directories?.join(' · ') || project.name || '';
      if (cached.nameEl.textContent !== (project.name || '')) cached.nameEl.textContent = project.name || '';

      const roots = Array.isArray(project.roots) ? project.roots : [];
      const seen = new Set();
      let rootIndex = 0;
      for (const root of roots) {
        seen.add(root.id);
        const active = !state.automationActive && root.id === state.activeConversationId;
        const html = rootRowHtml(root, active);
        let rowEl = cached.rowEls.get(root.id);
        if (!rowEl || cached.rowSigs.get(root.id) !== html) {
          const template = document.createElement('template');
          template.innerHTML = html.trim();
          const next = template.content.firstElementChild;
          if (!next) continue;
          if (rowEl && rowEl.parentNode === cached.rootsEl) rowEl.replaceWith(next);
          rowEl = next;
          cached.rowEls.set(root.id, rowEl);
          cached.rowSigs.set(root.id, html);
        }
        const current = cached.rootsEl.children[rootIndex];
        if (current !== rowEl) cached.rootsEl.insertBefore(rowEl, current || null);
        rootIndex += 1;
      }
      for (const [id, el] of [...cached.rowEls.entries()]) {
        if (seen.has(id)) continue;
        el.remove();
        cached.rowEls.delete(id);
        cached.rowSigs.delete(id);
      }
      let renderedCount = rootIndex;
      const pendingCount = pendingCountForProject(project.id);
      while (cached.skeletonEls.length < pendingCount) {
        cached.skeletonEls.push(createWorkspaceSkeletonRow());
      }
      while (cached.skeletonEls.length > pendingCount) {
        const stale = cached.skeletonEls.pop();
        stale?.remove();
      }
      for (const skeleton of cached.skeletonEls) {
        const current = cached.rootsEl.children[renderedCount];
        if (current !== skeleton) cached.rootsEl.insertBefore(skeleton, current || null);
        renderedCount += 1;
      }
      while (cached.rootsEl.children.length > renderedCount) cached.rootsEl.lastElementChild.remove();
      const currentSection = projectsEl.children[index];
      if (currentSection !== cached.section) projectsEl.insertBefore(cached.section, currentSection || null);
    });
    while (projectsEl.children.length > normalProjects.length) projectsEl.lastElementChild.remove();
  }

  rhsiEl?.addEventListener('contextmenu', ev => {
    const row = ev.target.closest('.root-item[data-conversation-row]');
    if (!row) return;
    ev.preventDefault();
    ev.stopPropagation();
    callbacks.onConversationContextMenu?.(row.dataset.conversationRow, ev.clientX, ev.clientY);
  });
  rhsiEl?.addEventListener('click', ev => {
    const agentBtn = ev.target.closest('[data-project-agent]');
    if (agentBtn) {
      ev.preventDefault();
      ev.stopPropagation();
      callbacks.onOpenProjectAgent?.(agentBtn.dataset.projectAgent);
      return;
    }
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
    const agentBtn = ev.target.closest('[data-project-agent]');
    if (agentBtn) {
      ev.preventDefault();
      ev.stopPropagation();
      callbacks.onOpenProjectAgent?.(agentBtn.dataset.projectAgent);
      return;
    }
    const configureWorkspaces = ev.target.closest('[data-configure-workspaces]');
    if (configureWorkspaces) {
      ev.preventDefault();
      ev.stopPropagation();
      callbacks.onConfigureWorkspaces?.(configureWorkspaces.dataset.configureWorkspaces);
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

  TMF.sidebar = { configure, render, beginWorkspacePending };
})();
