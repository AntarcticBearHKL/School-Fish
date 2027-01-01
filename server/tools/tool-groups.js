'use strict';

/*
 * Tool catalog grouping shared by the renderer and the Node test suite.
 * Function names stay English; only labels are localized.
 */

(function (root) {
  const TOOL_GROUPS = [
    {
      id: 'system',
      label: 'System',
      pattern: /shell|exec|command|process|terminal|system|bash/i,
    },
    {
      id: 'search',
      label: 'Web',
      pattern: /search|web|browse|fetch|http|url/i,
    },
    {
      id: 'view',
      label: 'Interaction',
      pattern: /view|code|pdf|chrome|browser|devtools|playwright/i,
    },
    {
      id: 'background',
      label: 'Background',
      pattern: /background/i,
    },
    {
      id: 'knowledge',
      label: 'Knowledge',
      pattern: /^knowledge_/i,
    },
    {
      id: 'memory',
      label: 'Work Memory',
      pattern: /^work_/i,
    },
    {
      id: 'design',
      label: 'Design',
      pattern: /^design_/i,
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
    {
      id: 'custom',
      label: 'Agent Tools',
      pattern: /^tool_/i,
    },
  ];

  const TOOL_GROUP_BY_NAME = new Map([
    ['websearch', 'search'],
    ['webfetch', 'search'],
    ['shell', 'system'],
    ['read', 'system'],
    ['edit', 'system'],
    ['write', 'system'],
    ['mouse', 'system'],
    ['chrome', 'view'],
    ['background_start', 'background'],
    ['background_list', 'background'],
    ['background_stop', 'background'],
    ['background_adopt', 'background'],
    ['work_search', 'memory'],
    ['work_get', 'memory'],
    ['goal_board', 'memory'],
    ['send_report', 'memory'],
    ['design_create', 'design'],
    ['design_update', 'design'],
    ['design_review', 'design'],
    ['design_get', 'design'],
    ['design_list', 'design'],
    ['dispatch_tasks', 'subagent'],
    ['question', 'view'],
    ['tool_register', 'custom'],
    ['tool_list', 'custom'],
    ['tool_delete', 'custom'],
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
        label: 'Canvas',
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
