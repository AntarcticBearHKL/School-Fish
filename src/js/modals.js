'use strict';

(function () {
  const TMF = (window.TMF = window.TMF || {});
  const { esc } = TMF.dom;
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
          if (!window.tmf?.pickDirectories) return;
          try {
            const dirs = await window.tmf.pickDirectories();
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
            const res = await TMF.api.createProject({ name, directories });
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
    const projects = TMF.state?.state?.projects || [];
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
        TMF.api.getProjectBranches(info.projectId).then(res => {
          const branches = Array.isArray(res.branches) ? res.branches : [];
          if (!branches.length) {
            select.innerHTML = '<option value="">No target branches available</option>';
            errorEl.textContent = 'No branches are available in the project repository (internal tmf/* branches are not shown here).';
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
            const res = await TMF.api.publishConversation(conversationId, targetBranch);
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
    const state = TMF.state.state;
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
            const res = await TMF.api.renameConversation(conversationId, title);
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
          deleteBtn.textContent = 'Deleting...';
          errorEl.textContent = '';
          try {
            await TMF.api.deleteConversation(conversationId);
            await callbacks.onConversationDeleted?.(conversationId);
            close();
          } catch (error) {
            errorEl.textContent = error.message || 'Deletion failed';
            deleteBtn.disabled = false;
            deleteBtn.textContent = 'Delete';
          }
        });
      },
    });
    overlay.querySelector('[data-modal-cancel]')?.addEventListener('click', close);
  }

  /* ---------- project rename / delete ---------- */
  function findProjectName(projectId) {
    const project = (TMF.state.state.projects || []).find(item => item.id === projectId);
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
            const res = await TMF.api.updateProject(projectId, { name });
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
            await TMF.api.deleteProject(projectId);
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

  /* ---------- workspace & chain bulk configuration ---------- */
  let wsConfigToken = 0;

  function openWorkspaceConfig(projectId, initial = null) {
    const project = (TMF.state?.state?.projects || []).find(item => item.id === projectId);
    if (!project) return;
    const MAX_CHAINS = 100;
    const MAX_NEW_WORKSPACES = 100;
    const preset = initial && typeof initial === 'object' ? initial : {};
    const existing = (project.roots || []).map(root => {
      // Worker chains only: the automatic Main Chain always exists and does
      // no work, so it is never counted in the sidebar or in this dialog.
      const current = Math.max(0, Number(root.chainCount) || 0);
      return { id: root.id, name: root.title || root.name || 'Untitled', current, target: current };
    });
    if (Array.isArray(preset.existingTargets)) {
      preset.existingTargets.forEach((target, index) => {
        if (!existing[index]) return;
        const raw = Math.floor(Number(target));
        if (!Number.isFinite(raw)) return;
        existing[index].target = Math.min(MAX_CHAINS, Math.max(existing[index].current, raw));
      });
    }
    let wsTarget = Number.isInteger(preset.wsTarget)
      ? Math.min(existing.length + MAX_NEW_WORKSPACES, Math.max(existing.length, preset.wsTarget))
      : existing.length;
    let minChains = Number.isInteger(preset.minChains)
      ? Math.min(MAX_CHAINS, Math.max(0, preset.minChains))
      : 0;
    let newTargets = Array.isArray(preset.newTargets)
      ? preset.newTargets.slice(0, Math.max(0, wsTarget - existing.length)).map(value => {
        const n = Math.floor(Number(value));
        return Math.min(MAX_CHAINS, Math.max(0, Number.isFinite(n) ? n : 1));
      })
      : [];
    let busy = false;
    let errorText = typeof preset.errorText === 'string' ? preset.errorText : '';
    const token = ++wsConfigToken;

    open({
      title: 'Workspaces & chains',
      boxClass: 'ws-config-modal',
      bodyHtml: `
        <div class="ws-config">
          <div class="ws-config-row">
            <span class="ws-config-label">Workspaces</span>
            <div class="ws-config-controls">
              <span class="ws-config-muted" data-ws-from></span>
              <span class="ws-config-arrow" aria-hidden="true">→</span>
              <div class="ws-stepper" aria-label="Workspaces">
                <button type="button" data-ws-global="ws-dec" aria-label="Decrease">−</button>
                <span class="ws-stepper-val" data-ws-target></span>
                <button type="button" data-ws-global="ws-inc" aria-label="Increase">+</button>
              </div>
            </div>
          </div>
          <div class="ws-config-row">
            <span class="ws-config-label">Min worker chains</span>
            <div class="ws-config-controls">
              <div class="ws-stepper" aria-label="Minimum worker chains">
                <button type="button" data-ws-global="min-dec" aria-label="Decrease">−</button>
                <span class="ws-stepper-val" data-ws-min></span>
                <button type="button" data-ws-global="min-inc" aria-label="Increase">+</button>
              </div>
              <button class="ws-sync-btn" type="button" data-ws-global="sync">Sync</button>
            </div>
          </div>
          <div class="ws-config-list" data-ws-list></div>
        </div>
      `,
      footHtml: `
        <span class="ws-config-delta" data-ws-delta aria-live="polite"></span>
        <div class="ws-config-actions">
          <button class="flat-btn" type="button" id="ws-config-cancel">Cancel</button>
          <button class="flat-btn primary" type="button" id="ws-config-apply">Apply</button>
        </div>
      `,
      onMount() {
        const rootEl = bodyEl.querySelector('.ws-config');
        const fromEl = bodyEl.querySelector('[data-ws-from]');
        const wsValEl = bodyEl.querySelector('[data-ws-target]');
        const wsDecEl = bodyEl.querySelector('[data-ws-global="ws-dec"]');
        const wsIncEl = bodyEl.querySelector('[data-ws-global="ws-inc"]');
        const minValEl = bodyEl.querySelector('[data-ws-min]');
        const minDecEl = bodyEl.querySelector('[data-ws-global="min-dec"]');
        const minIncEl = bodyEl.querySelector('[data-ws-global="min-inc"]');
        const syncBtn = bodyEl.querySelector('[data-ws-global="sync"]');
        const listEl = bodyEl.querySelector('[data-ws-list]');
        const statusEl = footEl.querySelector('[data-ws-delta]');
        const cancelBtn = footEl.querySelector('#ws-config-cancel');
        const applyBtn = footEl.querySelector('#ws-config-apply');

        function summary() {
          const currentChains = existing.reduce((sum, w) => sum + w.current, 0);
          const targetChains = existing.reduce((sum, w) => sum + w.target, 0)
            + newTargets.reduce((sum, value) => sum + value, 0);
          const addedWs = wsTarget - existing.length;
          const addedChains = targetChains - currentChains;
          return { addedWs, addedChains, hasChanges: addedWs > 0 || addedChains > 0 };
        }

        function stepperHtml(kind, index, value, min) {
          const dec = busy || value <= min ? ' disabled' : '';
          const inc = busy || value >= MAX_CHAINS ? ' disabled' : '';
          return `<div class="ws-stepper">` +
            `<button type="button" data-ws-kind="${kind}" data-ws-index="${index}" data-ws-step="-1"${dec} aria-label="Decrease">−</button>` +
            `<span class="ws-stepper-val">${value}</span>` +
            `<button type="button" data-ws-kind="${kind}" data-ws-index="${index}" data-ws-step="1"${inc} aria-label="Increase">+</button>` +
            `</div>`;
        }

        function render() {
          while (newTargets.length < wsTarget - existing.length) newTargets.push(1);
          while (newTargets.length > wsTarget - existing.length) newTargets.pop();
          fromEl.textContent = String(existing.length);
          wsValEl.textContent = String(wsTarget);
          wsDecEl.disabled = busy || wsTarget <= existing.length;
          wsIncEl.disabled = busy || wsTarget >= existing.length + MAX_NEW_WORKSPACES;
          minValEl.textContent = String(minChains);
          minDecEl.disabled = busy || minChains <= 0;
          minIncEl.disabled = busy || minChains >= MAX_CHAINS;

          let html = '';
          existing.forEach((w, i) => {
            html += `<div class="ws-config-item">` +
              `<span class="ws-config-name" title="${esc(w.name)}">${esc(w.name)}</span>` +
              `<div class="ws-config-controls">` +
                `<span class="ws-config-muted">${w.current}</span>` +
                `<span class="ws-config-arrow" aria-hidden="true">→</span>` +
                stepperHtml('existing', i, w.target, w.current) +
              `</div></div>`;
          });
          for (let i = 0; i < newTargets.length; i += 1) {
            html += `<div class="ws-config-item is-new">` +
              `<span class="ws-config-name">New workspace ${i + 1}</span>` +
              `<div class="ws-config-controls">${stepperHtml('new', i, newTargets[i], 0)}</div>` +
              `</div>`;
          }
          listEl.innerHTML = html;

          const needSync = existing.some(w => w.target < minChains) || newTargets.some(value => value < minChains);
          syncBtn.disabled = busy || !needSync;

          const { addedWs, addedChains, hasChanges } = summary();
          if (errorText) {
            statusEl.textContent = errorText;
            statusEl.className = 'ws-config-delta is-error';
          } else if (!hasChanges) {
            statusEl.textContent = '—';
            statusEl.className = 'ws-config-delta';
          } else {
            const parts = [];
            if (addedWs) parts.push(`+${addedWs} ws`);
            if (addedChains) parts.push(`+${addedChains} worker ${addedChains === 1 ? 'chain' : 'chains'}`);
            statusEl.textContent = parts.join(' · ');
            statusEl.className = 'ws-config-delta is-change';
          }
          applyBtn.disabled = busy || !hasChanges;
          applyBtn.textContent = busy ? 'Applying…' : 'Apply';
          cancelBtn.disabled = busy;
        }

        rootEl.addEventListener('click', ev => {
          const btn = ev.target.closest('button');
          if (!btn || btn.disabled || busy) return;
          const action = btn.dataset.wsGlobal;
          if (action === 'ws-dec') {
            if (wsTarget > existing.length) wsTarget -= 1;
          } else if (action === 'ws-inc') {
            if (wsTarget < existing.length + MAX_NEW_WORKSPACES) wsTarget += 1;
          } else if (action === 'min-dec') {
            if (minChains > 0) minChains -= 1;
          } else if (action === 'min-inc') {
            if (minChains < MAX_CHAINS) minChains += 1;
          } else if (action === 'sync') {
            existing.forEach(w => {
              w.target = Math.min(MAX_CHAINS, Math.max(w.target, w.current, minChains));
            });
            newTargets = newTargets.map(value => Math.min(MAX_CHAINS, Math.max(value, minChains)));
          } else {
            const kind = btn.dataset.wsKind;
            const idx = Number(btn.dataset.wsIndex);
            const step = Number(btn.dataset.wsStep);
            if (!kind || !Number.isInteger(idx) || !step) return;
            if (kind === 'existing' && existing[idx]) {
              existing[idx].target = Math.min(MAX_CHAINS, Math.max(existing[idx].current, existing[idx].target + step));
            } else if (kind === 'new' && idx >= 0 && idx < newTargets.length) {
              newTargets[idx] = Math.min(MAX_CHAINS, Math.max(0, newTargets[idx] + step));
            } else {
              return;
            }
          }
          errorText = '';
          render();
        });

        cancelBtn.addEventListener('click', () => { if (!busy) close(); });

        applyBtn.addEventListener('click', async () => {
          if (busy || !summary().hasChanges) return;
          const payload = {
            existing: existing.map(w => ({ conversationId: w.id, chains: w.target })),
            newWorkspaces: newTargets.map(chains => ({ chains })),
          };
          const snapshot = {
            existingTargets: existing.map(w => w.target),
            wsTarget,
            minChains,
            newTargets: newTargets.slice(),
          };
          const creatingWorkspaces = newTargets.length > 0;
          const runConfigure = () => (
            typeof callbacks.onWorkspacesConfigure === 'function'
              ? callbacks.onWorkspacesConfigure(projectId, payload)
              : TMF.api.configureWorkspaces(projectId, payload)
          );
          busy = true;
          errorText = '';
          render();
          if (!creatingWorkspaces) {
            // Chain-only changes add no new sidebar row, so keep the dialog open
            // with its busy indicator until the server answers.
            try {
              await runConfigure();
              if (token === wsConfigToken && overlay.classList.contains('open') && box.classList.contains('ws-config-modal')) close();
            } catch (error) {
              busy = false;
              errorText = error?.message || 'Apply failed';
              if (token === wsConfigToken && overlay.classList.contains('open') && box.classList.contains('ws-config-modal')) render();
            }
            return;
          }
          // Close immediately: the matching workspace skeleton rows appear in
          // the sidebar right away and are replaced by real rows (with loaded
          // chain counts) once the configure response lands.
          close();
          try {
            await runConfigure();
          } catch (error) {
            const message = error?.message || 'Apply failed';
            if (!overlay.classList.contains('open')) {
              openWorkspaceConfig(projectId, { ...snapshot, errorText: message });
            } else {
              console.error(message);
            }
          }
        });

        render();
      },
    });
  }

  TMF.modals = { configure, open, close, openNewProject, openRenameConversation, openDeleteConversation, openPublishConversation, openRenameProject, openDeleteProject, openWorkspaceConfig };
})();
