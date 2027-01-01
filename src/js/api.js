'use strict';

(function () {
  const YAH = (window.YAH = window.YAH || {});

  async function request(method, path, body, requestOptions = null) {
    const options = { method, headers: {}, ...(requestOptions || {}) };
    if (!options.headers) options.headers = {};
    if (body !== undefined) {
      options.headers['content-type'] = 'application/json';
      options.body = JSON.stringify(body);
    }
    const res = await fetch(path, options);
    let data = null;
    try { data = await res.json(); } catch (_) { data = null; }
    if (!res.ok) {
      const error = new Error(data?.error || `HTTP ${res.status}`);
      error.status = res.status;
      error.data = data;
      throw error;
    }
    return data;
  }

  // Every skill belongs to an agent; all skill requests carry agentId.
  function skillQuery(options = {}) {
    const params = new URLSearchParams();
    if (options.includeDeprecated) params.set('includeDeprecated', '1');
    if (options.agentId) params.set('agentId', options.agentId);
    const query = params.toString();
    return query ? `?${query}` : '';
  }

  const api = {
    bootstrap: () => request('GET', '/api/bootstrap'),
    getPending: () => request('GET', '/api/pending'),
    getNotifications: (options = {}) => {
      const params = new URLSearchParams();
      if (options.limit) params.set('limit', String(options.limit));
      if (options.type) params.set('type', options.type);
      const query = params.toString();
      return request('GET', `/api/notifications${query ? `?${query}` : ''}`);
    },
    listProjects: () => request('GET', '/api/projects'),
    createProject: (payload) => request('POST', '/api/projects', payload),
    updateProject: (id, payload) => request('PATCH', `/api/projects/${encodeURIComponent(id)}`, payload),
    deleteProject: (id) => request('DELETE', `/api/projects/${encodeURIComponent(id)}`),
    getConversation: (id, options = {}) => request('GET', `/api/conversations/${encodeURIComponent(id)}`, undefined, options.signal ? { signal: options.signal } : null),
    getConversationWorkspace: (id) => request('GET', `/api/conversations/${encodeURIComponent(id)}/workspace`),
    initializeWorkspace: (id, payload = {}) => request('POST', `/api/conversations/${encodeURIComponent(id)}/workspace/init`, payload),
    integrateWorkspace: (id) => request('POST', `/api/conversations/${encodeURIComponent(id)}/workspace/integrate`, {}),
    mergeWorkspaceChain: (id, chainId) => request('POST', `/api/conversations/${encodeURIComponent(id)}/workspace/merge`, { chainId }),
    renameConversation: (id, title) => request('PATCH', `/api/conversations/${encodeURIComponent(id)}`, { title }),
    deleteConversation: (id) => request('DELETE', `/api/conversations/${encodeURIComponent(id)}`),
    getProjectBranches: (projectId) => request('GET', `/api/projects/${encodeURIComponent(projectId)}/branches`),
    publishConversation: (conversationId, targetBranch) => request('POST', `/api/conversations/${encodeURIComponent(conversationId)}/publish`, { targetBranch }),
    createTask: (projectId, payload = {}) => request('POST', `/api/projects/${encodeURIComponent(projectId)}/conversations`, payload),
    createRequirement: (projectId, conversationId, input) => request('POST', `/api/projects/${encodeURIComponent(projectId)}/requirements`, { conversationId, input }),
    addRawRequirement: (projectId, payload = {}) => request('POST', `/api/projects/${encodeURIComponent(projectId)}/raw-requirements`, payload),
    getAgentMemory: (agentId) => request('GET', `/api/agents/${encodeURIComponent(agentId)}/memory`),
    getAgentMemoryFile: (agentId, filePath) => request('GET', `/api/agents/${encodeURIComponent(agentId)}/memory/file?path=${encodeURIComponent(filePath)}`),
    getWorkIndex: (projectId, includeArchived = true) => request('GET', `/api/projects/${encodeURIComponent(projectId)}/work-index${includeArchived ? '' : '?includeArchived=false'}`),
    getGoals: (projectId, options = {}) => {
      const params = new URLSearchParams();
      if (options.limit != null) params.set('limit', String(Math.max(1, Number(options.limit) || 12)));
      if (options.offset != null) params.set('offset', String(Math.max(0, Number(options.offset) || 0)));
      const qs = params.toString();
      return request('GET', `/api/projects/${encodeURIComponent(projectId)}/goals${qs ? `?${qs}` : ''}`);
    },
    getGoalRequirements: (projectId, options = {}) => {
      const params = new URLSearchParams();
      params.set('limit', String(Math.max(1, Number(options.limit) || 12)));
      params.set('offset', String(Math.max(0, Number(options.offset) || 0)));
      return request('GET', `/api/projects/${encodeURIComponent(projectId)}/goals/requirements?${params.toString()}`);
    },
    getArchivedGoals: (projectId, options = {}) => {
      const params = new URLSearchParams();
      params.set('limit', String(Number(options.limit) || 10));
      params.set('offset', String(Math.max(0, Number(options.offset) || 0)));
      return request('GET', `/api/projects/${encodeURIComponent(projectId)}/goals/archived?${params.toString()}`);
    },
    getBackgrounds: (projectId) => request('GET', `/api/projects/${encodeURIComponent(projectId)}/backgrounds`),
    stopBackgroundJob: (projectId, jobId) => request('POST', `/api/projects/${encodeURIComponent(projectId)}/backgrounds/${encodeURIComponent(jobId)}/stop`, {}),
    updateGoal: (goalId, payload = {}) => request('PATCH', `/api/goals/${encodeURIComponent(goalId)}`, payload),
    searchWork: (projectId, payload = {}) => request('POST', `/api/projects/${encodeURIComponent(projectId)}/work-search`, payload),
    getWork: (blockId, mode = 'summary', cursor = 0) => request('GET', `/api/blocks/${encodeURIComponent(blockId)}/work?mode=${encodeURIComponent(mode)}&cursor=${Number(cursor) || 0}`),
    getWorkAskDefault: () => request('GET', '/api/work/ask-default'),
    askWork: (payload = {}) => request('POST', '/api/work/ask', payload),
    getBlockAsks: (blockId, limit = 50) => request('GET', `/api/blocks/${encodeURIComponent(blockId)}/asks?limit=${Number(limit) || 50}`),
    archiveBlock: (blockId, payload = {}) => request('POST', `/api/blocks/${encodeURIComponent(blockId)}/archive`, payload),
    restoreBlock: (blockId, payload = {}) => request('POST', `/api/blocks/${encodeURIComponent(blockId)}/restore`, payload),
    restoreProjectWork: (projectId, payload = {}) => request('POST', `/api/projects/${encodeURIComponent(projectId)}/work-restore`, payload),
    retrySummary: (blockId) => request('POST', `/api/blocks/${encodeURIComponent(blockId)}/summary/retry`, {}),
    saveProjectEnv: (projectId, env) => request('PUT', `/api/projects/${encodeURIComponent(projectId)}/env`, { env }),
    getTools: (options = {}) => request('GET', `/api/tools${options.agentId ? `?agentId=${encodeURIComponent(options.agentId)}` : ''}`),
    createChildBlock: (conversationId, payload) => request('POST', `/api/conversations/${encodeURIComponent(conversationId)}/blocks`, payload),
    createAgentNode: (conversationId, payload) => request('POST', `/api/conversations/${encodeURIComponent(conversationId)}/agents`, payload),
    createCompactBlock: (conversationId, payload) => request('POST', `/api/conversations/${encodeURIComponent(conversationId)}/compacts`, payload),
    getCompactedBlocks: (blockId) => request('GET', `/api/blocks/${encodeURIComponent(blockId)}/compacted`),
    resolveBlock: (blockId, payload) => request('POST', `/api/blocks/${encodeURIComponent(blockId)}/resolve`, payload),
    cancelBlock: (blockId) => request('POST', `/api/blocks/${encodeURIComponent(blockId)}/cancel`, {}),
    terminateBlock: (blockId) => request('POST', `/api/blocks/${encodeURIComponent(blockId)}/terminate`, {}),
    pauseBlock: (blockId) => request('POST', `/api/blocks/${encodeURIComponent(blockId)}/pause`, {}),
    restartBlock: (blockId) => request('POST', `/api/blocks/${encodeURIComponent(blockId)}/restart`, {}),
    redispatchBlock: (blockId) => request('POST', `/api/blocks/${encodeURIComponent(blockId)}/redispatch`, {}),
    stopBackgroundBlock: (blockId) => request('POST', `/api/blocks/${encodeURIComponent(blockId)}/stop-background`, {}),
    deleteBlock: (blockId) => request('DELETE', `/api/blocks/${encodeURIComponent(blockId)}`),
    getBlock: (blockId) => request('GET', `/api/blocks/${encodeURIComponent(blockId)}`),
    getBlockWorktree: (blockId) => request('GET', `/api/blocks/${encodeURIComponent(blockId)}/worktree`),
    getAgents: (options = {}) => {
      const params = new URLSearchParams();
      if (options.projectId) params.set('projectId', options.projectId);
      if (options.scope) params.set('scope', options.scope);
      const query = params.toString();
      return request('GET', `/api/agents${query ? `?${query}` : ''}`);
    },
    getBoard: (projectId) => request('GET', `/api/projects/${encodeURIComponent(projectId)}/board`),
    createBoardItem: (projectId, payload) => request('POST', `/api/projects/${encodeURIComponent(projectId)}/board/items`, payload),
    clearBoardItems: (projectId, kinds) => request('POST', `/api/projects/${encodeURIComponent(projectId)}/board/clear`, { kinds }),
    updateBoardItem: (itemId, payload) => request('PATCH', `/api/board/items/${encodeURIComponent(itemId)}`, payload),
    deleteBoardItem: (itemId) => request('DELETE', `/api/board/items/${encodeURIComponent(itemId)}`),
    sendBoardNote: (itemId) => request('POST', `/api/board/items/${encodeURIComponent(itemId)}/send`, {}),
    getProjectDesigns: (projectId, options = {}) => {
      const params = new URLSearchParams();
      if (options.requirementId) params.set('requirementId', options.requirementId);
      if (options.status) params.set('status', options.status);
      const query = params.toString();
      return request('GET', `/api/projects/${encodeURIComponent(projectId)}/designs${query ? `?${query}` : ''}`);
    },
    getDesign: (designId) => request('GET', `/api/designs/${encodeURIComponent(designId)}`),
    approveDesign: (designId, payload = {}) => request('POST', `/api/designs/${encodeURIComponent(designId)}/approve`, payload),
    requestDesignChanges: (designId, payload = {}) => request('POST', `/api/designs/${encodeURIComponent(designId)}/request-changes`, payload),
    addDesignComment: (designId, payload = {}) => request('POST', `/api/designs/${encodeURIComponent(designId)}/comments`, payload),
    forkBlock: (blockId, input) => request('POST', `/api/blocks/${encodeURIComponent(blockId)}/fork`, { input }),
    listSkills: (options = {}) => request('GET', `/api/skills${skillQuery(options)}`),
    createSkill: (payload, options = {}) => request('POST', `/api/skills${skillQuery(options)}`, payload),
    updateSkill: (id, payload, options = {}) => request('PUT', `/api/skills/${encodeURIComponent(id)}${skillQuery(options)}`, payload),
    addSkillItem: (id, payload, options = {}) => request('POST', `/api/skills/${encodeURIComponent(id)}/items${skillQuery(options)}`, payload),
    updateSkillItem: (id, index, payload, options = {}) => request('PATCH', `/api/skills/${encodeURIComponent(id)}/items/${index}${skillQuery(options)}`, payload),
    deleteSkillItem: (id, index, payload = {}, options = {}) => request('DELETE', `/api/skills/${encodeURIComponent(id)}/items/${index}${skillQuery(options)}`, payload),
    listSkillVersions: (id) => request('GET', `/api/skills/${encodeURIComponent(id)}/versions`),
    deprecateSkill: (id, options = {}) => request('POST', `/api/skills/${encodeURIComponent(id)}/deprecate${skillQuery(options)}`, {}),
    getSettings: () => request('GET', '/api/settings'),
    saveSettings: (payload) => request('PUT', '/api/settings', payload),
    checkGitBash: () => request('GET', '/api/git-bash/check'),
    getAutomations: () => request('GET', '/api/automations'),
    createAutomation: (payload) => request('POST', '/api/automations', payload),
    updateAutomation: (id, payload) => request('PATCH', `/api/automations/${encodeURIComponent(id)}`, payload),
    deleteAutomation: (id) => request('DELETE', `/api/automations/${encodeURIComponent(id)}`),
    runAutomation: (id) => request('POST', `/api/automations/${encodeURIComponent(id)}/run`, {}),
    checkAutomations: () => request('POST', '/api/automations/check', {}),
    getAutomationStats: () => request('GET', '/api/automation-stats'),
    getAutomationRuns: (limit = 30) => request('GET', `/api/automation-runs?limit=${Number(limit) || 30}`),
    getSandboxStatus: (options = {}) => {
      const params = new URLSearchParams();
      if (options.chainId) params.set('chainId', options.chainId);
      if (options.blockId) params.set('blockId', options.blockId);
      if (options.conversationId) params.set('conversationId', options.conversationId);
      if (options.projectId) params.set('projectId', options.projectId);
      const query = params.toString();
      return request('GET', `/api/sandbox/status${query ? `?${query}` : ''}`);
    },
    addSandboxReadonlyPath: (payload) => request('POST', '/api/sandbox/readonly', payload),
    removeSandboxReadonlyPath: (payload) => request('POST', '/api/sandbox/readonly/remove', payload),
    getSandboxEvents: (options = {}) => {
      const params = new URLSearchParams();
      if (options.chainId) params.set('chainId', options.chainId);
      if (options.blockId) params.set('blockId', options.blockId);
      if (options.type) params.set('type', options.type);
      if (options.limit) params.set('limit', String(options.limit));
      const query = params.toString();
      return request('GET', `/api/sandbox/events${query ? `?${query}` : ''}`);
    },
    subscribeEvents(handlers) {
      const source = new EventSource('/api/events');
      source.onmessage = event => {
        let data = null;
        try { data = JSON.parse(event.data); } catch (_) { return; }
        if (!data || !data.type) return;
        handlers(data);
      };
      source.onerror = () => { /* EventSource reconnects automatically */ };
      return source;
    },
  };

  YAH.api = api;
})();
