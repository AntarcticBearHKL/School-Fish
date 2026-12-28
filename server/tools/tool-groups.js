'use strict';

/*
 * Tool catalog grouping shared by the renderer and the Node test suite.
 * Function names stay English; only labels are localized.
 */

(function (root) {
  const TOOL_GROUPS = [
    {
      id: 'system',
      label: '系统',
      pattern: /shell|exec|command|process|terminal|system|bash/i,
    },
    {
      id: 'search',
      label: '网络',
      pattern: /search|web|browse|fetch|http|url/i,
    },
    {
      id: 'view',
      label: '交互',
      pattern: /view|code|pdf|chrome|browser|devtools|playwright/i,
    },
    {
      id: 'background',
      label: '任务',
      pattern: /background/i,
    },
    {
      id: 'knowledge',
      label: '知识',
      pattern: /^knowledge_/i,
    },
    {
      id: 'memory',
      label: '工作记忆',
      pattern: /^work_/i,
    },
    {
      id: 'canvas',
      label: 'Agent',
      pattern: /^worknode_/i,
    },
    {
      id: 'subagent',
      label: 'Subagent',
      pattern: /^subagent_/i,
    },
  ];

  const TOOL_GROUP_BY_NAME = new Map([
    ['websearch', 'search'],
    ['webfetch', 'search'],
    ['shell', 'system'],
    ['mouse', 'system'],
    ['chrome', 'view'],
    ['background_start', 'background'],
    ['background_list', 'background'],
    ['background_stop', 'background'],
    ['background_adopt', 'background'],
    ['knowledge_get', 'knowledge'],
    ['knowledge_update', 'knowledge'],
    ['knowledge_delete', 'knowledge'],
    ['work_search', 'memory'],
    ['work_get', 'memory'],
    ['dispatch_tasks', 'subagent'],
    ['question', 'view'],
  ]);

  function toolGroupFor(fn) {
    const name = String(fn?.name || '');
    const description = String(fn?.description || '');
    const explicit = TOOL_GROUP_BY_NAME.get(name);
    if (explicit) {
      return TOOL_GROUPS.find((group) => group.id === explicit);
    }
    return (
      TOOL_GROUPS.find((group) => group.pattern.test(name)) ||
      TOOL_GROUPS.find((group) => group.pattern.test(description)) || {
        id: 'other',
        label: '画布',
      }
    );
  }

  function toolCountsByGroup(tools) {
    const counts = new Map();
    if (!Array.isArray(tools)) return counts;
    for (const entry of tools) {
      const fn = entry.function || entry;
      const group = toolGroupFor(fn);
      counts.set(group.id, (counts.get(group.id) || 0) + 1);
    }
    return counts;
  }

  const api = {
    TOOL_GROUPS,
    TOOL_GROUP_BY_NAME,
    toolGroupFor,
    toolCountsByGroup,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root) {
    Object.assign(root, api);
  }
})(typeof window !== 'undefined' ? window : null);
