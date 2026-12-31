'use strict';

(function () {
  const YAH = (window.YAH = window.YAH || {});
  const { esc } = YAH.dom;
  const overlay = document.getElementById('modal-overlay');
  const box = document.getElementById('modal-box');
  const titleEl = document.getElementById('modal-title');
  const tabsEl = document.getElementById('modal-tabs');
  const bodyEl = document.getElementById('modal-body');
  const footEl = document.getElementById('modal-foot');
  const closeBtn = document.getElementById('modal-close');

  let callbacks = {};

  function configure(next) { callbacks = { ...callbacks, ...(next || {}) }; }

  function close() {
    overlay.classList.remove('open');
    overlay.setAttribute('aria-hidden', 'true');
    box.className = 'modal';
    bodyEl.innerHTML = '';
    footEl.innerHTML = '';
    tabsEl.innerHTML = '';
    tabsEl.classList.add('hidden');
  }

  function open({ title = '', wide = false, boxClass = '', tabs = null, bodyHtml = '', footHtml = '', onMount = null }) {
    titleEl.textContent = title;
    titleEl.hidden = !title;
    box.className = 'modal' + (wide ? ' wide' : '') + (title ? '' : ' no-title') + (boxClass ? ` ${boxClass}` : '');
    bodyEl.innerHTML = bodyHtml;
    footEl.innerHTML = footHtml;
    footEl.classList.toggle('hidden', !String(footHtml || '').trim());
    if (Array.isArray(tabs) && tabs.length) {
      tabsEl.classList.remove('hidden');
      tabsEl.innerHTML = tabs.map(t => `<button class="modal-tab" type="button" data-modal-tab="${esc(t.id)}">${esc(t.label)}</button>`).join('');
    } else {
      tabsEl.classList.add('hidden');
    }
    overlay.classList.add('open');
    overlay.setAttribute('aria-hidden', 'false');
    onMount?.();
  }

  closeBtn.addEventListener('click', close);
  overlay.addEventListener('pointerdown', ev => { if (ev.target === overlay) close(); });
  document.addEventListener('keydown', ev => {
    if (ev.key === 'Escape' && overlay.classList.contains('open')) {
      ev.stopImmediatePropagation();
      close();
    }
  });

  function field(label, controlHtml, hint = '') {
    return `<label class="field"><span class="field-label">${esc(label)}</span>${controlHtml}${hint ? `<span class="field-hint">${esc(hint)}</span>` : ''}</label>`;
  }

  /* ---------- new project ---------- */
  function openNewProject() {
    open({
      boxClass: 'new-project',
      bodyHtml: `
        <input class="text-input project-name-input" id="modal-project-name" type="text" placeholder="Project name" autocomplete="off">
        <div class="project-dir-row">
          <input class="text-input" id="modal-project-dir" type="text" autocomplete="off">
          <button class="flat-btn project-dir-pick" id="modal-pick-dir" type="button">Choose Directories</button>
        </div>
        <div class="modal-error" data-modal-error></div>
      `,
      footHtml: `<button class="flat-btn primary dialog-btn" type="button" id="modal-project-save">Create</button><button class="flat-btn dialog-btn" type="button" data-modal-cancel>Cancel</button>`,
      onMount() {
        const nameInput = document.getElementById('modal-project-name');
        const dirInput = document.getElementById('modal-project-dir');
        const pickBtn = document.getElementById('modal-pick-dir');
        const errorEl = bodyEl.querySelector('[data-modal-error]');
        nameInput.focus();
        pickBtn.addEventListener('click', async () => {
          if (!window.yah?.pickDirectories) return;
          try {
            const dirs = await window.yah.pickDirectories();
            if (dirs && dirs.length) dirInput.value = dirs.join('; ');
          } catch (_) {}
        });
        document.getElementById('modal-project-save').addEventListener('click', async () => {
          const name = nameInput.value.trim();
          if (!name) { errorEl.textContent = 'Please enter a project name.'; return; }
          const directories = dirInput.value.split(/[;\n]+/).map(s => s.trim()).filter(Boolean);
          const btn = document.getElementById('modal-project-save');
          btn.disabled = true; errorEl.textContent = '';
          try {
            const res = await YAH.api.createProject({ name, directories });
            await callbacks.onProjectCreated?.(res.project);
            close();
          } catch (error) {
            errorEl.textContent = error.message || 'Creation failed';
            btn.disabled = false;
          }
        });
      },
    });
    overlay.querySelector('[data-modal-cancel]')?.addEventListener('click', close);
  }

  /* ---------- conversation rename / delete ---------- */
  function findConversationInfo(conversationId) {
    const projects = YAH.state?.state?.projects || [];
    for (const project of projects) {
      const root = (project.roots || []).find(item => item.id === conversationId);
      if (root) return { projectId: project.id, title: root.title || 'Untitled Workspace', branch: root.branch || '' };
    }
    return { projectId: '', title: 'Untitled Workspace', branch: '' };
  }

  function openPublishConversation(conversationId) {
    const info = findConversationInfo(conversationId);
    open({
      title: 'Publish Workspace Branch',
      bodyHtml: `
        <div class="field-hint">Workspace "${esc(info.title)}" is on branch: <code>${esc(info.branch || '—')}</code>. Publishing activates the workspace Main Chain with the editable Workspace Publish feature prompt. It pulls the latest target branch first, merges the workspace branch, and runs verification.</div>
        <label class="field"><span class="field-label">Publish to branch</span>
          <select class="text-input" id="modal-publish-target" disabled><option value="">Loading…</option></select>
        </label>
        <div class="modal-error" data-modal-error></div>
      `,
      footHtml: `<button class="flat-btn" type="button" data-modal-cancel>Cancel</button><button class="flat-btn primary" type="button" id="modal-publish-confirm" disabled>Publish</button>`,
      onMount() {
        const select = document.getElementById('modal-publish-target');
        const errorEl = bodyEl.querySelector('[data-modal-error]');
        const publishBtn = document.getElementById('modal-publish-confirm');
        let loaded = false;
        if (!info.projectId) {
          errorEl.textContent = 'Project not found';
          return;
        }
        YAH.api.getProjectBranches(info.projectId).then(res => {
          const branches = Array.isArray(res.branches) ? res.branches : [];
          if (!branches.length) {
            select.innerHTML = '<option value="">No target branches available</option>';
            errorEl.textContent = 'No branches are available in the project repository (internal yah/* branches are not shown here).';
            return;
          }
          select.innerHTML = branches.map(branch => `<option value="${esc(branch)}">${esc(branch)}</option>`).join('');
          const preferred = res.defaultTarget && branches.includes(res.defaultTarget) ? res.defaultTarget : branches[0];
          select.value = preferred;
          select.disabled = false;
          publishBtn.disabled = false;
          loaded = true;
        }).catch(error => {
          errorEl.textContent = error.message || 'Failed to load branches';
        });
        publishBtn.addEventListener('click', async () => {
          if (!loaded) return;
          const targetBranch = String(select.value || '').trim();
          if (!targetBranch) { errorEl.textContent = 'Please select a target branch.'; return; }
          publishBtn.disabled = true;
          select.disabled = true;
          errorEl.textContent = '';
          try {
            const res = await YAH.api.publishConversation(conversationId, targetBranch);
            await callbacks.onConversationPublished?.(res);
            close();
          } catch (error) {
            errorEl.textContent = error.message || 'Publish failed';
            publishBtn.disabled = false;
            select.disabled = false;
          }
        });
      },
    });
    overlay.querySelector('[data-modal-cancel]')?.addEventListener('click', close);
  }

  function findConversationTitle(conversationId) {
    const state = YAH.state.state;
    if (state.conversation && state.conversation.id === conversationId && state.conversation.title) return state.conversation.title;
    for (const project of state.projects || []) {
      const root = (project.roots || []).find(item => item.id === conversationId);
      if (root?.title) return root.title;
    }
    return 'Untitled Workspace';
  }

  function openRenameConversation(conversationId) {
    const currentTitle = findConversationTitle(conversationId);
    open({
      title: 'Rename',
      bodyHtml: `
        <div class="modal-error" data-modal-error></div>
        <input class="text-input" id="modal-rename-input" type="text" maxlength="200" value="${esc(currentTitle)}" autocomplete="off">
      `,
      footHtml: `<button class="flat-btn" type="button" data-modal-cancel>Cancel</button><button class="flat-btn primary" type="button" id="modal-rename-save">Save</button>`,
      onMount() {
        const input = document.getElementById('modal-rename-input');
        const errorEl = bodyEl.querySelector('[data-modal-error]');
        const saveBtn = document.getElementById('modal-rename-save');
        input.focus();
        input.select();
        const submit = async () => {
          const title = input.value.trim();
          if (!title) { errorEl.textContent = 'Please enter a title.'; input.focus(); return; }
          saveBtn.disabled = true;
          errorEl.textContent = '';
          try {
            const res = await YAH.api.renameConversation(conversationId, title);
            await callbacks.onConversationRenamed?.(res.conversation);
            close();
          } catch (error) {
            errorEl.textContent = error.message || 'Rename failed';
            saveBtn.disabled = false;
          }
        };
        saveBtn.addEventListener('click', submit);
        input.addEventListener('keydown', ev => { if (ev.key === 'Enter') { ev.preventDefault(); submit(); } });
      },
    });
    overlay.querySelector('[data-modal-cancel]')?.addEventListener('click', close);
  }

  function openDeleteConversation(conversationId) {
    const title = findConversationTitle(conversationId);
    open({
      title: 'Delete Workspace',
      bodyHtml: `
        <div class="confirm-text">Delete workspace "${esc(title)}"?</div>
        <div class="field-hint">All chains, Blocks, workspace directories, and invocation records in this workspace will be deleted. This cannot be undone.</div>
        <div class="modal-error" data-modal-error></div>
      `,
      footHtml: `<button class="flat-btn" type="button" data-modal-cancel>Cancel</button><button class="flat-btn danger-solid" type="button" id="modal-delete-confirm">Delete</button>`,
      onMount() {
        const errorEl = bodyEl.querySelector('[data-modal-error]');
        const deleteBtn = document.getElementById('modal-delete-confirm');
        deleteBtn.addEventListener('click', async () => {
          if (deleteBtn.disabled) return;
          deleteBtn.disabled = true;
          errorEl.textContent = '';
          const busy = YAH.operationOverlay;
          busy?.show({
            title: 'Deleting workspace',
            detail: 'Stopping active tasks, removing chains, worktrees and workspace files...',
          });
          try {
            await YAH.api.deleteConversation(conversationId);
            await callbacks.onConversationDeleted?.(conversationId);
            busy?.hide();
            close();
          } catch (error) {
            busy?.hide();
            errorEl.textContent = error.message || 'Deletion failed';
            deleteBtn.disabled = false;
          }
        });
      },
    });
    overlay.querySelector('[data-modal-cancel]')?.addEventListener('click', close);
  }

  /* ---------- project rename / delete ---------- */
  function findProjectName(projectId) {
    const project = (YAH.state.state.projects || []).find(item => item.id === projectId);
    return project?.name || 'Untitled Project';
  }

  function openRenameProject(projectId) {
    const currentName = findProjectName(projectId);
    open({
      title: 'Rename Project',
      bodyHtml: `
        <div class="modal-error" data-modal-error></div>
        <input class="text-input" id="modal-project-rename-input" type="text" maxlength="120" value="${esc(currentName)}" autocomplete="off">
      `,
      footHtml: `<button class="flat-btn" type="button" data-modal-cancel>Cancel</button><button class="flat-btn primary" type="button" id="modal-project-rename-save">Save</button>`,
      onMount() {
        const input = document.getElementById('modal-project-rename-input');
        const errorEl = bodyEl.querySelector('[data-modal-error]');
        const saveBtn = document.getElementById('modal-project-rename-save');
        input.focus();
        input.select();
        const submit = async () => {
          const name = input.value.trim();
          if (!name) { errorEl.textContent = 'Please enter a project name.'; input.focus(); return; }
          saveBtn.disabled = true;
          errorEl.textContent = '';
          try {
            const res = await YAH.api.updateProject(projectId, { name });
            await callbacks.onProjectRenamed?.(res.project);
            close();
          } catch (error) {
            errorEl.textContent = error.message || 'Rename failed';
            saveBtn.disabled = false;
          }
        };
        saveBtn.addEventListener('click', submit);
        input.addEventListener('keydown', ev => { if (ev.key === 'Enter') { ev.preventDefault(); submit(); } });
      },
    });
    overlay.querySelector('[data-modal-cancel]')?.addEventListener('click', close);
  }

  function openDeleteProject(projectId) {
    const name = findProjectName(projectId);
    open({
      title: 'Delete Project',
      bodyHtml: `
        <div class="confirm-text">Delete project "${esc(name)}"?</div>
        <div class="field-hint">All workspaces, chains, Blocks, and invocation records in this project will be deleted. This cannot be undone.</div>
        <div class="modal-error" data-modal-error></div>
      `,
      footHtml: `<button class="flat-btn" type="button" data-modal-cancel>Cancel</button><button class="flat-btn danger-solid" type="button" id="modal-project-delete-confirm">Delete</button>`,
      onMount() {
        const errorEl = bodyEl.querySelector('[data-modal-error]');
        const deleteBtn = document.getElementById('modal-project-delete-confirm');
        deleteBtn.addEventListener('click', async () => {
          deleteBtn.disabled = true;
          errorEl.textContent = '';
          try {
            await YAH.api.deleteProject(projectId);
            await callbacks.onProjectDeleted?.(projectId);
            close();
          } catch (error) {
            errorEl.textContent = error.message || 'Deletion failed';
            deleteBtn.disabled = false;
          }
        });
      },
    });
    overlay.querySelector('[data-modal-cancel]')?.addEventListener('click', close);
  }

  YAH.modals = { configure, open, close, openNewProject, openRenameConversation, openDeleteConversation, openPublishConversation, openRenameProject, openDeleteProject };
})();
