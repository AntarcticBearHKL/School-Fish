'use strict';

(function () {
  const YAH = (window.YAH = window.YAH || {});

  async function request(method, path, body) {
    const options = { method, headers: {} };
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
    getConversation: (id) => request('GET', `/api/conversations/${encodeURIComponent(id)}`),
    renameConversation: (id, title) => request('PATCH', `/api/conversations/${encodeURIComponent(id)}`, { title }),
    deleteConversation: (id) => request('DELETE', `/api/conversations/${encodeURIComponent(id)}`),
    getProjectBranches: (projectId) => request('GET', `/api/projects/${encodeURIComponent(projectId)}/branches`),
    publishConversation: (conversationId, targetBranch) => request('POST', `/api/conversations/${encodeURIComponent(conversationId)}/publish`, { targetBranch }),
    createTask: (projectId, payload = {}) => request('POST', `/api/projects/${encodeURIComponent(projectId)}/conversations`, payload),
    createRequirement: (projectId, conversationId, input) => request('POST', `/api/projects/${encodeURIComponent(projectId)}/requirements`, { conversationId, input }),
    getMemory: (projectId) => request('GET', `/api/projects/${encodeURIComponent(projectId)}/memory`),
    rescanMemory: (projectId) => request('POST', `/api/projects/${encodeURIComponent(projectId)}/memory/rescan`, {}),
    getAgentMemory: (agentId) => request('GET', `/api/agents/${encodeURIComponent(agentId)}/memory`),
    getAgentMemoryFile: (agentId, filePath) => request('GET', `/api/agents/${encodeURIComponent(agentId)}/memory/file?path=${encodeURIComponent(filePath)}`),
    getWorkIndex: (projectId, includeArchived = true) => request('GET', `/api/projects/${encodeURIComponent(projectId)}/work-index${includeArchived ? '' : '?includeArchived=false'}`),
    searchWork: (projectId, payload = {}) => request('POST', `/api/projects/${encodeURIComponent(projectId)}/work-search`, payload),
    getWork: (blockId, mode = 'summary', cursor = 0) => request('GET', `/api/blocks/${encodeURIComponent(blockId)}/work?mode=${encodeURIComponent(mode)}&cursor=${Number(cursor) || 0}`),
    getWorkAskDefault: () => request('GET', '/api/work/ask-default'),
    askWork: (payload = {}) => request('POST', '/api/work/ask', payload),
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
    getAgents: () => request('GET', '/api/agents'),
    getMergeManager: (projectId) => request('GET', `/api/projects/${encodeURIComponent(projectId)}/merge-manager`),
    createMergeWork: (projectId, payload) => request('POST', `/api/projects/${encodeURIComponent(projectId)}/merge-work`, payload),
    getMergeJob: (jobId) => request('GET', `/api/merge-jobs/${encodeURIComponent(jobId)}`),
    cancelMergeJob: (jobId) => request('POST', `/api/merge-jobs/${encodeURIComponent(jobId)}/cancel`, {}),
    resolveMergeJob: (jobId, payload = {}) => request('POST', `/api/merge-jobs/${encodeURIComponent(jobId)}/resolve`, payload),
    agentResolveMergeJob: (jobId) => request('POST', `/api/merge-jobs/${encodeURIComponent(jobId)}/agent-resolve`, {}),
    abortMergeJob: (jobId) => request('POST', `/api/merge-jobs/${encodeURIComponent(jobId)}/abort`, {}),
    getMergeBlock: (blockId) => request('GET', `/api/blocks/${encodeURIComponent(blockId)}/merge`),
    resolveMergeBlock: (blockId, payload = {}) => request('POST', `/api/blocks/${encodeURIComponent(blockId)}/merge/resolve`, payload),
    abortMergeBlock: (blockId) => request('POST', `/api/blocks/${encodeURIComponent(blockId)}/merge/abort`, {}),
    retryMergeBlock: (blockId) => request('POST', `/api/blocks/${encodeURIComponent(blockId)}/merge/retry`, {}),
    confirmMergeBlock: (blockId) => request('POST', `/api/blocks/${encodeURIComponent(blockId)}/merge/confirm`, {}),
    agentResolveMergeBlock: (blockId) => request('POST', `/api/blocks/${encodeURIComponent(blockId)}/merge/agent-resolve`, {}),
    setMergeFlow: (blockId, flow) => request('POST', `/api/blocks/${encodeURIComponent(blockId)}/merge/flow`, { flow }),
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
