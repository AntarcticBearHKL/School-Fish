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
        <input class="text-input project-name-input" id="modal-project-name" type="text" placeholder="项目名称" autocomplete="off">
        <div class="project-dir-row">
          <input class="text-input" id="modal-project-dir" type="text" autocomplete="off">
          <button class="flat-btn project-dir-pick" id="modal-pick-dir" type="button">选择目录</button>
        </div>
        <div class="modal-error" data-modal-error></div>
      `,
      footHtml: `<button class="flat-btn primary dialog-btn" type="button" id="modal-project-save">创建</button><button class="flat-btn dialog-btn" type="button" data-modal-cancel>取消</button>`,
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
          if (!name) { errorEl.textContent = '请输入项目名称。'; return; }
          const directories = dirInput.value.split(/[;\n]+/).map(s => s.trim()).filter(Boolean);
          const btn = document.getElementById('modal-project-save');
          btn.disabled = true; errorEl.textContent = '';
          try {
            const res = await YAH.api.createProject({ name, directories });
            await callbacks.onProjectCreated?.(res.project);
            close();
          } catch (error) {
            errorEl.textContent = error.message || '创建失败';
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
      if (root) return { projectId: project.id, title: root.title || '未命名工作区', branch: root.branch || '' };
    }
    return { projectId: '', title: '未命名工作区', branch: '' };
  }

  function openPublishConversation(conversationId) {
    const info = findConversationInfo(conversationId);
    open({
      title: '发布工作区分支',
      bodyHtml: `
        <div class="field-hint">工作区「${esc(info.title)}」当前分支：<code>${esc(info.branch || '—')}</code>。发布只会把这个分支合并到你选择的目标分支，不会自动推送远端。</div>
        <label class="field"><span class="field-label">发布到分支</span>
          <select class="text-input" id="modal-publish-target" disabled><option value="">加载中…</option></select>
        </label>
        <div class="modal-error" data-modal-error></div>
      `,
      footHtml: `<button class="flat-btn" type="button" data-modal-cancel>取消</button><button class="flat-btn primary" type="button" id="modal-publish-confirm" disabled>发布</button>`,
      onMount() {
        const select = document.getElementById('modal-publish-target');
        const errorEl = bodyEl.querySelector('[data-modal-error]');
        const publishBtn = document.getElementById('modal-publish-confirm');
        let loaded = false;
        if (!info.projectId) {
          errorEl.textContent = '找不到所属项目';
          return;
        }
        YAH.api.getProjectBranches(info.projectId).then(res => {
          const branches = Array.isArray(res.branches) ? res.branches : [];
          if (!branches.length) {
            select.innerHTML = '<option value="">没有可用目标分支</option>';
            errorEl.textContent = '项目仓库里没有可用分支（内部 yah/* 分支不会出现在这里）。';
            return;
          }
          select.innerHTML = branches.map(branch => `<option value="${esc(branch)}">${esc(branch)}</option>`).join('');
          const preferred = res.defaultTarget && branches.includes(res.defaultTarget) ? res.defaultTarget : branches[0];
          select.value = preferred;
          select.disabled = false;
          publishBtn.disabled = false;
          loaded = true;
        }).catch(error => {
          errorEl.textContent = error.message || '读取分支失败';
        });
        publishBtn.addEventListener('click', async () => {
          if (!loaded) return;
          const targetBranch = String(select.value || '').trim();
          if (!targetBranch) { errorEl.textContent = '请选择目标分支。'; return; }
          publishBtn.disabled = true;
          select.disabled = true;
          errorEl.textContent = '';
          try {
            const res = await YAH.api.publishConversation(conversationId, targetBranch);
            await callbacks.onConversationPublished?.(res);
            close();
          } catch (error) {
            errorEl.textContent = error.message || '发布失败';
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
    return '未命名工作区';
  }

  function openRenameConversation(conversationId) {
    const currentTitle = findConversationTitle(conversationId);
    open({
      title: '重命名',
      bodyHtml: `
        <div class="modal-error" data-modal-error></div>
        <input class="text-input" id="modal-rename-input" type="text" maxlength="200" value="${esc(currentTitle)}" autocomplete="off">
      `,
      footHtml: `<button class="flat-btn" type="button" data-modal-cancel>取消</button><button class="flat-btn primary" type="button" id="modal-rename-save">保存</button>`,
      onMount() {
        const input = document.getElementById('modal-rename-input');
        const errorEl = bodyEl.querySelector('[data-modal-error]');
        const saveBtn = document.getElementById('modal-rename-save');
        input.focus();
        input.select();
        const submit = async () => {
          const title = input.value.trim();
          if (!title) { errorEl.textContent = '请输入标题。'; input.focus(); return; }
          saveBtn.disabled = true;
          errorEl.textContent = '';
          try {
            const res = await YAH.api.renameConversation(conversationId, title);
            await callbacks.onConversationRenamed?.(res.conversation);
            close();
          } catch (error) {
            errorEl.textContent = error.message || '重命名失败';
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
      title: '删除工作区',
      bodyHtml: `
        <div class="confirm-text">确定删除工作区「${esc(title)}」？</div>
        <div class="field-hint">工作区中的所有链、Block、工作区目录与调用记录将一并删除，无法恢复。</div>
        <div class="modal-error" data-modal-error></div>
      `,
      footHtml: `<button class="flat-btn" type="button" data-modal-cancel>取消</button><button class="flat-btn danger-solid" type="button" id="modal-delete-confirm">删除</button>`,
      onMount() {
        const errorEl = bodyEl.querySelector('[data-modal-error]');
        const deleteBtn = document.getElementById('modal-delete-confirm');
        deleteBtn.addEventListener('click', async () => {
          deleteBtn.disabled = true;
          errorEl.textContent = '';
          try {
            await YAH.api.deleteConversation(conversationId);
            await callbacks.onConversationDeleted?.(conversationId);
            close();
          } catch (error) {
            errorEl.textContent = error.message || '删除失败';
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
    return project?.name || '未命名项目';
  }

  function openRenameProject(projectId) {
    const currentName = findProjectName(projectId);
    open({
      title: '重命名项目',
      bodyHtml: `
        <div class="modal-error" data-modal-error></div>
        <input class="text-input" id="modal-project-rename-input" type="text" maxlength="120" value="${esc(currentName)}" autocomplete="off">
      `,
      footHtml: `<button class="flat-btn" type="button" data-modal-cancel>取消</button><button class="flat-btn primary" type="button" id="modal-project-rename-save">保存</button>`,
      onMount() {
        const input = document.getElementById('modal-project-rename-input');
        const errorEl = bodyEl.querySelector('[data-modal-error]');
        const saveBtn = document.getElementById('modal-project-rename-save');
        input.focus();
        input.select();
        const submit = async () => {
          const name = input.value.trim();
          if (!name) { errorEl.textContent = '请输入项目名称。'; input.focus(); return; }
          saveBtn.disabled = true;
          errorEl.textContent = '';
          try {
            const res = await YAH.api.updateProject(projectId, { name });
            await callbacks.onProjectRenamed?.(res.project);
            close();
          } catch (error) {
            errorEl.textContent = error.message || '重命名失败';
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
      title: '删除项目',
      bodyHtml: `
        <div class="confirm-text">确定删除项目「${esc(name)}」？</div>
        <div class="field-hint">项目中的所有工作区、链、Block 与调用记录将一并删除，无法恢复。</div>
        <div class="modal-error" data-modal-error></div>
      `,
      footHtml: `<button class="flat-btn" type="button" data-modal-cancel>取消</button><button class="flat-btn danger-solid" type="button" id="modal-project-delete-confirm">删除</button>`,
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
            errorEl.textContent = error.message || '删除失败';
            deleteBtn.disabled = false;
          }
        });
      },
    });
    overlay.querySelector('[data-modal-cancel]')?.addEventListener('click', close);
  }

  YAH.modals = { configure, open, close, openNewProject, openRenameConversation, openDeleteConversation, openPublishConversation, openRenameProject, openDeleteProject };
})();
