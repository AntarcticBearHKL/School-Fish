'use strict';

(function () {
  const TMF = (window.TMF = window.TMF || {});
  const { esc } = TMF.dom;

  function mount(container, options = {}) {
    const api = TMF.api;
    // Skills exist only per agent: every Skill window is opened for an agentId.
    const agentId = String(options.agentId || '').trim();
    if (!agentId) { container.innerHTML = '<div class="cat-empty">—</div>'; return; }
    const scopeOptions = { agentId };
    container.innerHTML = `
      <div class="catalog-split">
        <aside class="cat-side" data-window-drag>
          <div class="cat-list" id="skill-list"></div>
          <button class="cat-new" id="skill-new" type="button"><span class="cat-new-plus">+</span><span>New Skill</span></button>
        </aside>
        <section class="cat-main skill-main" data-window-drag>
          <div class="skill-top">
            <div class="skill-top-main">
              <div class="skill-top-row"><span class="skill-name" id="skill-ed-title"></span><span class="skill-chip" id="skill-chip"></span></div>
              <div class="skill-sub" id="skill-ed-sub"></div>
            </div>
            <div class="skill-top-actions"><button class="skill-ghost" id="skill-edit-meta" type="button">Edit info</button></div>
          </div>
          <div class="skill-meta-form" id="skill-meta-form">
            <div class="skill-meta-grid">
              <label class="skill-field"><span>Skill ID</span><input class="text-input" id="skill-meta-id" type="text" placeholder="skill.id" autocomplete="off"></label>
              <label class="skill-field"><span>Name</span><input class="text-input" id="skill-meta-name" type="text" placeholder="Name" autocomplete="off"></label>
            </div>
            <label class="skill-field"><span>Description</span><input class="text-input" id="skill-meta-desc" type="text" placeholder="" autocomplete="off"></label>
            <div class="skill-meta-actions" id="skill-meta-actions">
              <button class="skill-mini primary" id="skill-meta-save" type="button">Save</button>
              <button class="skill-mini" id="skill-meta-cancel" type="button">Cancel</button>
            </div>
          </div>
          <div class="skill-rules-head"><span class="skill-rules-title">Rules<em id="skill-rule-count"></em></span></div>
          <div class="cat-items skill-rules" id="skill-rules"></div>
          <div class="skill-add-row" id="skill-add-row">
            <textarea class="skill-add-input" id="skill-add-input" rows="1" placeholder="Add a rule, press Enter" autocomplete="off" spellcheck="false"></textarea>
            <button class="flat-btn primary skill-add-btn" id="skill-add-btn" type="button">Add</button>
          </div>
          <div class="skill-foot">
            <div class="skill-foot-left">
              <button class="skill-link-danger" id="skill-deprecate" type="button">Deprecate</button>
              <span class="skill-readonly-note skill-hide" id="skill-readonly-note">Read-only</span>
            </div>
            <div class="skill-foot-right">
              <span class="skill-status" id="skill-status"></span>
              <div class="skill-draft-actions skill-hide" id="skill-draft-actions">
                <button class="flat-btn skill-draft-cancel" id="skill-draft-cancel" type="button">Cancel</button>
                <button class="flat-btn primary" id="skill-draft-create" type="button">Create</button>
              </div>
            </div>
          </div>
        </section>
      </div>`;

    const el = {};
    for (const id of [
      'skill-new', 'skill-list', 'skill-ed-title', 'skill-ed-sub', 'skill-chip', 'skill-edit-meta',
      'skill-meta-form', 'skill-meta-id', 'skill-meta-name', 'skill-meta-desc', 'skill-meta-actions', 'skill-meta-save', 'skill-meta-cancel',
      'skill-rule-count', 'skill-rules', 'skill-add-row', 'skill-add-input', 'skill-add-btn', 'skill-deprecate',
      'skill-readonly-note', 'skill-status', 'skill-draft-actions', 'skill-draft-cancel', 'skill-draft-create',
    ]) el[id.replace(/^skill-/, '').replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = document.getElementById(id);

    let skills = [];
    let selectedId = null;
    let draft = null;
    let editingIndex = null;
    let metaOpen = false;
    let metaDraft = null;
    let busy = false;
    let statusTimer = 0;

    const clean = value => String(value || '').replace(/\r?\n+/g, ' ').trim();
    const findSkill = id => skills.find(skill => skill.id === id) || null;
    const activeSkill = () => (draft ? draft : findSkill(selectedId));
    const isReadonly = skill => !draft && !!skill && skill.status === 'deprecated';
    const versionOf = skill => skill?.version ?? skill?.latestVersion ?? 0;

    function flash(message = '', warn = false) {
      clearTimeout(statusTimer);
      el.status.textContent = message;
      el.status.classList.toggle('warn', !!warn);
      el.status.classList.toggle('show', !!message);
      if (message) {
        statusTimer = setTimeout(() => {
          el.status.classList.remove('show', 'warn');
          el.status.textContent = '';
        }, 2400);
      }
    }

    function applyResponse(res) {
      if (Array.isArray(res?.skills)) skills = res.skills;
      if (res?.skill?.id) selectedId = res.skill.id;
      return res?.skill || null;
    }

    function renderList() {
      el.list.innerHTML = skills.map(skill => {
        const active = !draft && skill.id === selectedId;
        return `<button class="cat-item${active ? ' active' : ''}${skill.status === 'deprecated' ? ' deprecated' : ''}" type="button" data-skill-id="${esc(skill.id)}">
          <span class="cat-name">${esc(skill.name)}</span>
          ${skill.required ? '<span class="cat-req" title="Built-in required, cannot be deleted">Required</span>' : ''}
          <span class="cat-count">${(skill.content || []).length}</span>
        </button>`;
      }).join('') || '<div class="cat-empty">—</div>';
    }

    function renderEditor() {
      const skill = activeSkill();
      if (!skill) {
        el.edTitle.textContent = '';
        el.edSub.textContent = '';
        el.chip.textContent = '';
        el.ruleCount.textContent = '';
        el.rules.innerHTML = '';
        el.editMeta.classList.add('skill-hide');
        el.metaForm.classList.remove('open');
        el.addRow.classList.add('skill-hide');
        el.deprecate.classList.add('skill-hide');
        el.readonlyNote.classList.add('skill-hide');
        el.draftActions.classList.add('skill-hide');
        return;
      }
      const draftMode = !!draft;
      const readonly = isReadonly(skill);
      const required = !draftMode && !!skill.required;
      el.edTitle.textContent = draftMode ? 'New Skill' : skill.name;
      el.edSub.textContent = draftMode ? '' : `${skill.id}${skill.description ? ` · ${skill.description}` : ''}`;
      el.chip.textContent = draftMode ? 'Draft' : (readonly ? 'Deprecated' : `v${versionOf(skill)}`);
      el.chip.classList.toggle('muted', draftMode || readonly);
      el.editMeta.classList.toggle('skill-hide', draftMode || readonly);
      el.editMeta.textContent = metaOpen ? 'Collapse' : 'Edit info';

      const formOpen = draftMode || (metaOpen && !readonly);
      el.metaForm.classList.toggle('open', formOpen);
      el.metaActions.classList.toggle('skill-hide', draftMode);
      if (draftMode) {
        el.metaId.value = draft.id || '';
        el.metaName.value = draft.name || '';
        el.metaDesc.value = draft.description || '';
      } else if (formOpen && metaDraft) {
        el.metaId.value = skill.id;
        el.metaName.value = metaDraft.name;
        el.metaDesc.value = metaDraft.description;
      }
      el.metaId.disabled = !draftMode;
      el.metaName.disabled = readonly;
      el.metaDesc.disabled = readonly;

      const items = (draftMode ? draft.content : skill.content) || [];
      el.ruleCount.textContent = `${items.length}`;
      if (!items.length) {
        el.rules.innerHTML = `<div class="skill-rules-empty">${readonly ? '—' : '—'}</div>`;
      } else {
        el.rules.innerHTML = items.map((text, index) => {
          if (editingIndex === index && !readonly) {
            return `<div class="skill-rule editing" data-index="${index}">
              <span class="skill-rule-num">${index + 1}</span>
              <textarea class="skill-rule-edit" rows="2" spellcheck="false"></textarea>
              <div class="skill-rule-acts"><button class="skill-act primary" type="button" data-rule-act="save" data-index="${index}">Save</button><button class="skill-act" type="button" data-rule-act="cancel">Cancel</button></div>
            </div>`;
          }
          return `<div class="skill-rule" data-index="${index}">
            <span class="skill-rule-num">${index + 1}</span>
            <div class="skill-rule-text">${esc(text)}</div>
            ${readonly ? '' : `<div class="skill-rule-acts"><button class="skill-act" type="button" data-rule-act="edit" data-index="${index}">Edit</button><button class="skill-act del" type="button" data-rule-act="delete" data-index="${index}">Delete</button></div>`}
          </div>`;
        }).join('');
      }
      if (editingIndex !== null && !readonly) {
        const input = el.rules.querySelector('.skill-rule-edit');
        if (input) {
          input.value = items[editingIndex] ?? '';
          requestAnimationFrame(() => {
            input.focus();
            const end = input.value.length;
            try { input.setSelectionRange(end, end); } catch (_) {}
          });
        }
      }

      el.addRow.classList.toggle('skill-hide', readonly);
      el.addInput.disabled = readonly;
      el.addBtn.disabled = readonly;
      el.deprecate.classList.toggle('skill-hide', draftMode || readonly || required);
      el.readonlyNote.textContent = readonly ? 'Read-only' : 'Built-in required · cannot be deleted';
      el.readonlyNote.classList.toggle('skill-hide', draftMode || !(readonly || required));
      el.draftActions.classList.toggle('skill-hide', !draftMode);
    }

    function renderAll() {
      renderList();
      renderEditor();
    }

    async function addRule() {
      if (busy) return;
      const skill = activeSkill();
      if (!skill || isReadonly(skill)) return;
      if (!draft && editingIndex !== null) { flash('Save or cancel the edit first', true); return; }
      const text = clean(el.addInput.value);
      if (!text) { el.addInput.focus(); return; }
      if (draft) {
        draft.content.push(text);
        el.addInput.value = '';
        renderEditor();
        el.addInput.focus();
        return;
      }
      busy = true;
      try {
        const res = await api.addSkillItem(selectedId, { text }, scopeOptions);
        applyResponse(res);
        el.addInput.value = '';
        renderAll();
        el.addInput.focus();
        flash('Added');
      } catch (error) {
        flash(error.message || 'Failed to add', true);
      } finally { busy = false; }
    }

    async function saveEdit(index) {
      if (busy) return;
      const skill = activeSkill();
      if (!skill || isReadonly(skill)) return;
      const input = el.rules.querySelector('.skill-rule-edit');
      const text = clean(input ? input.value : '');
      if (!text) { flash('Content cannot be empty', true); input?.focus(); return; }
      if (draft) {
        draft.content[index] = text;
        editingIndex = null;
        renderEditor();
        return;
      }
      if ((skill.content || [])[index] === text) {
        editingIndex = null;
        renderEditor();
        return;
      }
      busy = true;
      try {
        const res = await api.updateSkillItem(selectedId, index, { text }, scopeOptions);
        applyResponse(res);
        editingIndex = null;
        renderAll();
        flash('Saved');
      } catch (error) {
        flash(error.message || 'Failed to save', true);
      } finally { busy = false; }
    }

    async function removeRule(index) {
      if (busy) return;
      const skill = activeSkill();
      if (!skill || isReadonly(skill)) return;
      if (!draft && editingIndex !== null) { flash('Save or cancel the edit first', true); return; }
      if (draft) {
        draft.content.splice(index, 1);
        editingIndex = null;
        renderEditor();
        return;
      }
      busy = true;
      try {
        const res = await api.deleteSkillItem(selectedId, index, {}, scopeOptions);
        applyResponse(res);
        editingIndex = null;
        renderAll();
        flash('Deleted');
      } catch (error) {
        flash(error.message || 'Failed to delete', true);
      } finally { busy = false; }
    }

    async function saveMeta() {
      if (busy || draft) return;
      const skill = findSkill(selectedId);
      if (!skill || isReadonly(skill) || !metaOpen || !metaDraft) return;
      const name = clean(metaDraft.name) || skill.name;
      const description = String(metaDraft.description ?? '').trim();
      if (name === skill.name && description === (skill.description || '')) {
        metaOpen = false;
        metaDraft = null;
        renderEditor();
        return;
      }
      busy = true;
      try {
        const res = await api.updateSkill(selectedId, { name, description }, scopeOptions);
        applyResponse(res);
        metaOpen = false;
        metaDraft = null;
        editingIndex = null;
        renderAll();
        flash('Saved');
      } catch (error) {
        flash(error.message || 'Failed to save', true);
      } finally { busy = false; }
    }

    async function createDraft() {
      if (busy || !draft) return;
      const id = clean(el.metaId.value || draft.id);
      const name = clean(el.metaName.value || draft.name) || id;
      const description = String(el.metaDesc.value ?? draft.description ?? '').trim();
      if (!id && !name) { flash('Enter a Skill ID or name', true); el.metaId.focus(); return; }
      if (!draft.content.length) { flash('Add at least one rule', true); el.addInput.focus(); return; }
      if (id && !/^[A-Za-z0-9._-]+$/.test(id)) { flash('ID may only contain letters, digits, . _ -', true); el.metaId.focus(); return; }
      if (id && findSkill(id)) { flash(`ID already exists: ${id}`, true); el.metaId.focus(); return; }
      busy = true;
      try {
        const res = await api.createSkill({ id: id || undefined, name, description, content: [...draft.content], agentId }, scopeOptions);
        applyResponse(res);
        draft = null;
        editingIndex = null;
        metaOpen = false;
        metaDraft = null;
        el.addInput.value = '';
        renderAll();
        flash('Created');
      } catch (error) {
        flash(error.message || 'Failed to create', true);
      } finally { busy = false; }
    }

    el.list.addEventListener('click', ev => {
      const row = ev.target.closest('[data-skill-id]');
      if (!row || busy) return;
      draft = null;
      selectedId = row.dataset.skillId;
      editingIndex = null;
      metaOpen = false;
      metaDraft = null;
      el.addInput.value = '';
      flash('');
      renderAll();
    });

    el.new.addEventListener('click', () => {
      if (busy) return;
      draft = { id: '', name: '', description: '', content: [] };
      selectedId = null;
      editingIndex = null;
      metaOpen = false;
      metaDraft = null;
      el.addInput.value = '';
      flash('');
      renderAll();
      el.metaId.focus();
    });

    el.rules.addEventListener('click', ev => {
      const btn = ev.target.closest('[data-rule-act]');
      if (!btn || busy) return;
      const act = btn.dataset.ruleAct;
      const index = Number(btn.dataset.index);
      const skill = activeSkill();
      if (!skill) return;
      if (act === 'edit') {
        if (isReadonly(skill)) return;
        editingIndex = index;
        flash('');
        renderEditor();
      } else if (act === 'cancel') {
        editingIndex = null;
        renderEditor();
      } else if (act === 'save') {
        saveEdit(index);
      } else if (act === 'delete') {
        removeRule(index);
      }
    });

    el.rules.addEventListener('keydown', ev => {
      if (!ev.target.classList.contains('skill-rule-edit') || ev.isComposing) return;
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        editingIndex = null;
        renderEditor();
      } else if (ev.key === 'Enter' && !ev.shiftKey) {
        ev.preventDefault();
        const index = Number(ev.target.closest('.skill-rule')?.dataset.index ?? editingIndex);
        saveEdit(index);
      }
    });

    el.addBtn.addEventListener('click', addRule);
    el.addInput.addEventListener('keydown', ev => {
      if (ev.isComposing) return;
      if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); addRule(); }
    });

    el.editMeta.addEventListener('click', () => {
      if (busy || draft) return;
      const skill = findSkill(selectedId);
      if (!skill || isReadonly(skill)) return;
      if (editingIndex !== null) { flash('Save or cancel the edit first', true); return; }
      metaOpen = !metaOpen;
      metaDraft = metaOpen ? { name: skill.name, description: skill.description || '' } : null;
      renderEditor();
      if (metaOpen) el.metaName.focus();
    });

    el.metaId.addEventListener('input', () => { if (draft) draft.id = el.metaId.value; });
    el.metaName.addEventListener('input', () => {
      if (draft) draft.name = el.metaName.value;
      else if (metaOpen && metaDraft) metaDraft.name = el.metaName.value;
    });
    el.metaDesc.addEventListener('input', () => {
      if (draft) draft.description = el.metaDesc.value;
      else if (metaOpen && metaDraft) metaDraft.description = el.metaDesc.value;
    });
    el.metaSave.addEventListener('click', saveMeta);
    el.metaCancel.addEventListener('click', () => {
      metaOpen = false;
      metaDraft = null;
      renderEditor();
    });
    el.draftCreate.addEventListener('click', createDraft);
    el.draftCancel.addEventListener('click', () => {
      if (busy) return;
      draft = null;
      editingIndex = null;
      el.addInput.value = '';
      flash('');
      selectedId = skills[0]?.id || null;
      renderAll();
    });

    el.deprecate.addEventListener('click', async () => {
      if (busy || draft) return;
      const skill = findSkill(selectedId);
      if (!skill || isReadonly(skill)) return;
      if (editingIndex !== null) { flash('Save or cancel the edit first', true); return; }
      busy = true;
      try {
        const res = await api.deprecateSkill(selectedId, scopeOptions);
        // Required prompts never reach this call: the deprecate button is hidden
        // and the server rejects it with 400.
        applyResponse(res);
        editingIndex = null;
        metaOpen = false;
        metaDraft = null;
        renderAll();
        flash('Deprecated');
      } catch (error) {
        flash(error.message || 'Failed to deprecate', true);
      } finally { busy = false; }
    });

    (async () => {
      try {
        const res = await api.listSkills({ includeDeprecated: true, ...scopeOptions });
        skills = res.skills || [];
        selectedId = skills[0]?.id || null;
        if (!selectedId) draft = { id: '', name: '', description: '', content: [] };
        renderAll();
      } catch (error) {
        flash(error.message || 'Failed to load', true);
      }
    })();
  }

  TMF.skillsWindow = { mount };
})();
