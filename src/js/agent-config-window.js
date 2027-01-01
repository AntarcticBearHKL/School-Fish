'use strict';

// Unified Agent configuration window. Two scopes share this UI:
//   - project scope (opened from the Agent button on each project row):
//     shows that project's own Worker + Orchestrator Agents.
//   - system scope (opened from Setting → System Agent): edits the templates
//     every newly created project starts from.
// Left: agent list. Right: Skill / (Memory) / Tools tabs for the selected agent.
(function () {
  const TMF = (window.TMF = window.TMF || {});

  function init() {
    const dom = TMF.dom;
    const api = TMF.api;
    const esc = dom.esc;
    const params = new URLSearchParams(location.search);
    const subcontent = document.getElementById('subcontent');
    if (!subcontent) return;
    const projectId = String(params.get('projectId') || '').trim();
    const scope = projectId ? 'project' : 'system';
    const isSystem = scope === 'system';
    const requestedAgent = String(params.get('agentId') || 'worker').trim() || 'worker';

    subcontent.innerHTML = `
      <div class="agentcfg">
        <aside class="agentcfg-side" data-window-drag>
          <div class="agentcfg-side-title" id="agentcfg-side-title">${isSystem ? 'System Agent' : 'Project Agent'}</div>
          <div class="agentcfg-scope-name" id="agentcfg-scope-name">${isSystem ? 'New project default templates' : ''}</div>
          <div class="agentcfg-agents" id="agentcfg-agents"></div>
        </aside>
        <section class="agentcfg-main">
          <div class="agentcfg-top" data-window-drag>
            <div class="agentcfg-title" id="agentcfg-title">Agent</div>
            <div class="agentcfg-tabs" id="agentcfg-tabs" role="tablist">
              <button class="agentcfg-tab active" type="button" role="tab" data-agent-tab="skills">Skill</button>
              <button class="agentcfg-tab" type="button" role="tab" data-agent-tab="memory">Memory</button>
              <button class="agentcfg-tab" type="button" role="tab" data-agent-tab="tools">Tools</button>
            </div>
          </div>
          <div class="agentcfg-body">
            <div class="agentcfg-pane active" data-agent-pane="skills"><div class="agentcfg-skills" id="agentcfg-skills"></div></div>
            <div class="agentcfg-pane" data-agent-pane="memory"><div class="agentcfg-memory" id="agentcfg-memory"></div></div>
            <div class="agentcfg-pane" data-agent-pane="tools"><div class="agentcfg-tools" id="agentcfg-tools"></div></div>
          </div>
        </section>
      </div>`;

    const agentsEl = document.getElementById('agentcfg-agents');
    const scopeNameEl = document.getElementById('agentcfg-scope-name');
    const titleEl = document.getElementById('agentcfg-title');
    const tabsEl = document.getElementById('agentcfg-tabs');
    const skillsHost = document.getElementById('agentcfg-skills');
    const memoryHost = document.getElementById('agentcfg-memory');
    const toolsHost = document.getElementById('agentcfg-tools');
    // System Agent templates cover prompts/skills and custom Python tools;
    // template memory files are not propagated to new projects.
    if (isSystem) tabsEl.querySelector('[data-agent-tab="memory"]')?.remove();
    {
      const sk = (w, cls = '') => `<div class="sk-line${cls ? ` ${cls}` : ''}" style="width:${w}"></div>`;
      agentsEl.innerHTML = `<div class="sk-stack">${sk('72%', 'lg')}${sk('84%')}${sk('64%')}</div>`;
      skillsHost.innerHTML = `<div class="sk-stack"><div class="sk-card">${sk('68%', 'lg')}${sk('94%', 'sm')}${sk('86%', 'sm')}</div><div class="sk-card">${sk('58%', 'lg')}${sk('90%', 'sm')}</div></div>`;
      memoryHost.innerHTML = `<div class="sk-stack"><div class="sk-card">${sk('64%', 'lg')}${sk('92%', 'sm')}${sk('76%', 'sm')}</div></div>`;
      toolsHost.innerHTML = `<div class="sk-stack"><div class="sk-card">${sk('70%', 'lg')}${sk('88%', 'sm')}</div><div class="sk-card">${sk('56%', 'lg')}${sk('84%', 'sm')}</div></div>`;
    }

    let agents = [];
    let projectName = '';
    let activeAgentId = '';
    let activeTab = 'skills';
    let skillsMountedFor = '';
    let toolsCache = null;
    let memoryEntries = [];
    let memoryRecords = [];
    let memoryActive = '';
    let memoryLoading = false;

    function paneOf(name) { return subcontent.querySelector(`.agentcfg-pane[data-agent-pane="${name}"]`); }
    function setTab(name) {
      let next = ['skills', 'memory', 'tools'].includes(name) ? name : 'skills';
      if (isSystem && next === 'memory') next = 'skills';
      activeTab = next;
      tabsEl.querySelectorAll('[data-agent-tab]').forEach(btn => {
        const on = btn.dataset.agentTab === activeTab;
        btn.classList.toggle('active', on);
        btn.setAttribute('aria-selected', on ? 'true' : 'false');
      });
      subcontent.querySelectorAll('.agentcfg-pane').forEach(pane => pane.classList.toggle('active', pane.dataset.agentPane === activeTab));
      if (activeTab === 'skills') ensureSkills();
      else if (activeTab === 'memory') ensureMemory();
      else if (activeTab === 'tools') ensureTools();
    }

    function ensureSkills() {
      if (!activeAgentId) return;
      if (skillsMountedFor === activeAgentId) return;
      skillsMountedFor = activeAgentId;
      skillsHost.innerHTML = '';
      if (TMF.skillsWindow) TMF.skillsWindow.mount(skillsHost, { agentId: activeAgentId });
    }

    const MEMORY_KIND_LABELS = { problem_solving: 'Problem solving', user_habit: 'User habits', tool_usage: 'Tool usage' };
    function memoryRecordText(record) {
      const lines = [
        `[${MEMORY_KIND_LABELS[record.kind] || record.kind}] ${record.title || ''}`,
        '',
        String(record.content || ''),
      ];
      if (Array.isArray(record.keywords) && record.keywords.length) lines.push('', `Keywords: ${record.keywords.join(', ')}`);
      if (record.sourceBlockId) lines.push(`Source Block: ${record.sourceBlockId}`);
      if (record.updatedAt) lines.push(`Updated: ${new Date(Number(record.updatedAt)).toLocaleString()}`);
      return lines.join('\n');
    }
    function renderMemory() {
      if (!activeAgentId) return;
      const entries = memoryEntries;
      const records = memoryRecords;
      const recordList = records.map(record => {
        const label = `${MEMORY_KIND_LABELS[record.kind] || record.kind} · ${record.title || ''}`;
        const key = `record:${record.id}`;
        return `<button class="agentcfg-mem-item${key === memoryActive ? ' active' : ''}" type="button" data-mem-record="${esc(record.id)}" title="${esc(record.content || '')}">${esc(label)}</button>`;
      }).join('');
      const list = entries.map(entry => {
        const label = entry.name || entry.path || 'Untitled';
        const key = `file:${entry.path}`;
        return `<button class="agentcfg-mem-item${key === memoryActive ? ' active' : ''}" type="button" data-mem-path="${esc(entry.path)}" title="${esc(entry.path)}">${esc(label)}</button>`;
      }).join('');
      memoryHost.innerHTML = `
        <div class="agentcfg-split">
          <aside class="agentcfg-subside" data-window-drag>
            <div class="agentcfg-subsect">Agent Memory <em>${records.length}</em></div>
            <div class="agentcfg-mem-list">${recordList || '<div class="cat-empty">No Agent memory</div>'}</div>
            <div class="agentcfg-subsect">Memory files <em>${entries.length}</em></div>
            <div class="agentcfg-mem-list">${list || '<div class="cat-empty">No memory files</div>'}</div>
          </aside>
          <div class="agentcfg-submain"><pre class="agentcfg-mem-code" id="agentcfg-mem-code">${memoryLoading ? 'Loading…' : esc(memoryActive ? '' : 'No memory')}</pre></div>
        </div>`;
    }
    async function selectMemory(key) {
      memoryActive = String(key || '');
      memoryLoading = !!memoryActive;
      renderMemory();
      if (!memoryActive) return;
      const requested = memoryActive;
      const codeEl = () => document.getElementById('agentcfg-mem-code');
      if (requested.startsWith('record:')) {
        const record = memoryRecords.find(item => `record:${item.id}` === requested);
        memoryLoading = false;
        if (codeEl()) codeEl().textContent = record ? memoryRecordText(record) : 'Memory not found';
        return;
      }
      const filePath = requested.startsWith('file:') ? requested.slice(5) : requested;
      try {
        const res = await api.getAgentMemoryFile(activeAgentId, filePath);
        if (memoryActive !== requested) return;
        if (codeEl()) codeEl().textContent = String(res?.entry?.content ?? '');
      } catch (error) {
        if (codeEl()) codeEl().textContent = `Failed to load: ${error?.message || error}`;
      }
      memoryLoading = false;
    }
    async function ensureMemory(force = false) {
      if (!activeAgentId) return;
      if ((memoryEntries.length || memoryRecords.length) && !force && !memoryActive) return;
      const agentId = activeAgentId;
      try {
        const res = await api.getAgentMemory(agentId);
        if (agentId !== activeAgentId) return;
        memoryEntries = Array.isArray(res.entries) ? res.entries : [];
        memoryRecords = Array.isArray(res.memories) ? res.memories : [];
        const valid = new Set([
          ...memoryEntries.map(entry => `file:${entry.path}`),
          ...memoryRecords.map(record => `record:${record.id}`),
        ]);
        if (!valid.has(memoryActive)) memoryActive = memoryRecords[0] ? `record:${memoryRecords[0].id}` : (memoryEntries[0] ? `file:${memoryEntries[0].path}` : '');
        await selectMemory(memoryActive);
      } catch (_) {
        if (agentId !== activeAgentId) return;
        memoryEntries = [];
        memoryRecords = [];
        memoryActive = '';
        renderMemory();
      }
    }
    memoryHost.addEventListener('click', ev => {
      const recordBtn = ev.target.closest('[data-mem-record]');
      if (recordBtn) { selectMemory(`record:${recordBtn.dataset.memRecord}`); return; }
      const btn = ev.target.closest('[data-mem-path]');
      if (btn) selectMemory(`file:${btn.dataset.memPath}`);
    });

    function renderTools() {
      if (!activeAgentId) return;
      if (!toolsCache) { toolsHost.innerHTML = '<div class="cat-empty">Loading…</div>'; return; }
      const { tools, groups, activeGroup } = toolsCache;
      const groupList = groups.map(group => `<button class="agentcfg-tool-group${group.id === activeGroup ? ' active' : ''}" type="button" data-tool-group="${esc(group.id)}"><span>${esc(group.label)}</span><em>${group.count}</em></button>`).join('');
      const list = tools.filter(tool => String(tool.group || 'all') === activeGroup).map(tool => {
        const props = tool.parameters?.properties || {};
        const count = Object.keys(props).length;
        const meta = [tool.custom ? 'python' : '', count ? `${count} params` : 'no params', tool.requiresApproval ? 'approval' : ''].filter(Boolean).join(' · ');
        return `<div class="agentcfg-tool"${tool.custom && tool.path ? ` title="${esc(tool.path)}"` : ''}>
          <div class="agentcfg-tool-head"><b>${esc(tool.name)}</b><span>${esc(meta)}</span></div>
          <div class="agentcfg-tool-desc">${esc(tool.description || '')}</div>
        </div>`;
      }).join('');
      toolsHost.innerHTML = `
        <div class="agentcfg-split">
          <aside class="agentcfg-subside" data-window-drag>
            <div class="agentcfg-subsect">Tool groups</div>
            <div class="agentcfg-tool-groups">${groupList}</div>
          </aside>
          <div class="agentcfg-submain agentcfg-tool-list">${list || '<div class="cat-empty">—</div>'}</div>
        </div>`;
    }
    async function ensureTools(force = false) {
      if (!activeAgentId) return;
      if (toolsCache && !force) { renderTools(); return; }
      toolsHost.innerHTML = '<div class="cat-empty">Loading…</div>';
      const agentId = activeAgentId;
      try {
        const res = await api.getTools({ agentId });
        if (agentId !== activeAgentId) return;
        const tools = Array.isArray(res?.tools) ? res.tools : [];
        const groups = Array.isArray(res?.groups) && res.groups.length ? res.groups : [{ id: 'all', label: 'All', count: tools.length }];
        toolsCache = { tools, groups, activeGroup: groups[0].id };
        renderTools();
      } catch (_) {
        if (agentId !== activeAgentId) return;
        toolsCache = null;
        toolsHost.innerHTML = '<div class="cat-empty">—</div>';
      }
    }
    toolsHost.addEventListener('click', ev => {
      const btn = ev.target.closest('[data-tool-group]');
      if (!btn || !toolsCache) return;
      toolsCache.activeGroup = btn.dataset.toolGroup;
      renderTools();
    });

    function renderAgents() {
      agentsEl.innerHTML = agents.map(agent => {
        const on = agent.id === activeAgentId;
        return `<button class="agentcfg-agent${on ? ' active' : ''}" type="button" data-agent-id="${esc(agent.id)}">
          <span class="agentcfg-agent-name">${esc(agent.name || agent.id)}</span>
          <span class="agentcfg-agent-meta">${(agent.skills || []).length} prompts · ${(agent.tools || []).length} tools</span>
        </button>`;
      }).join('') || '<div class="cat-empty">—</div>';
    }

    function selectAgent(agentId) {
      const agent = agents.find(item => item.id === agentId) || agents[0];
      if (!agent) return;
      activeAgentId = agent.id;
      const scopeLabel = isSystem ? 'System Agent' : (projectName || 'Project Agent');
      document.title = `${agent.name || agent.id} · ${scopeLabel}`;
      titleEl.textContent = agent.name || agent.id;
      renderAgents();
      skillsMountedFor = '';
      toolsCache = null;
      memoryEntries = [];
      memoryRecords = [];
      memoryActive = '';
      skillsHost.innerHTML = '';
      toolsHost.innerHTML = '';
      memoryHost.innerHTML = '';
      setTab(activeTab);
    }

    agentsEl.addEventListener('click', ev => {
      const btn = ev.target.closest('[data-agent-id]');
      if (btn) selectAgent(btn.dataset.agentId);
    });
    tabsEl.addEventListener('click', ev => {
      const btn = ev.target.closest('[data-agent-tab]');
      if (btn) setTab(btn.dataset.agentTab);
    });

    function signalReady() {
      try {
        if (TMF.perf?.contentReady) TMF.perf.contentReady();
        else window.tmf?.contentReady?.({ page: 'agent-config' });
      } catch (_) {}
    }
    TMF.perf?.mark?.('agent-config-init');
    api.getAgents(isSystem ? { scope: 'system' } : { projectId }).then(res => {
      agents = Array.isArray(res?.agents) ? res.agents : [];
      projectName = String(res?.project?.name || '');
      if (!isSystem) {
        if (scopeNameEl) scopeNameEl.textContent = projectName || 'Project Agent';
        if (projectName) document.title = `Agent · ${projectName}`;
      }
      const match = agents.find(agent => agent.id === requestedAgent || agent.role === requestedAgent) || agents[0];
      selectAgent(match?.id || '');
      signalReady();
    }).catch(() => {
      agentsEl.innerHTML = '<div class="cat-empty">—</div>';
      signalReady();
    });
  }

  TMF.agentConfigWindow = { init };
})();
