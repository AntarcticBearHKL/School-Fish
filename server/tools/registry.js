'use strict';

const { shell } = require('./shell');
const { readTool } = require('./read');
const { editTool } = require('./edit');
const { writeTool } = require('./write');
const { deletePathsTool } = require('./delete');
const web = require('./web');
const { question } = require('./question');
const { mergedDefinitions } = require('./definitions');
const { TOOL_GROUPS, toolGroupFor } = require('./tool-groups');
const { toolDisplayDescription, toolParamDescription } = require('./tool-i18n');
const legacyProcess = require('./legacy/process');
const legacyMouse = require('./legacy/mouse');
const legacyChrome = require('./legacy/chrome');
const knowledge = require('./knowledge');
const { dispatchTasksTool } = require('./dispatch');
const { workSearchTool, workGetTool } = require('./work');
const { legacyContext } = require('./legacy-context');

const EXTRA_PARAM_DESCRIPTIONS = {
  background_adopt: { pid: 'Process id to adopt' },
};

function localizeDefinition(def) {
  const next = JSON.parse(JSON.stringify(def));
  const fn = next.function;
  const description = toolDisplayDescription(fn.name, fn.description || '');
  if (description) fn.description = description;
  const properties = fn.parameters?.properties || {};
  for (const key of Object.keys(properties)) {
    const text = EXTRA_PARAM_DESCRIPTIONS[fn.name]?.[key] || toolParamDescription(fn.name, key);
    if (text && properties[key] && typeof properties[key] === 'object' && !properties[key].description) {
      properties[key].description = text;
    }
  }
  return next;
}

const definitionsByName = new Map();
const catalogOrder = [];
for (const raw of mergedDefinitions()) {
  const def = localizeDefinition(raw);
  const name = def.function.name;
  definitionsByName.set(name, def);
  catalogOrder.push(name);
}
// The current agent uses web_search; the catalog exposes websearch. Keep both callable.
const webSearchAlias = JSON.parse(JSON.stringify(definitionsByName.get('websearch')));
webSearchAlias.function.name = 'web_search';
webSearchAlias.function.description = web.web_search.description;
webSearchAlias.function.parameters = JSON.parse(JSON.stringify(web.web_search.parameters));
definitionsByName.set('web_search', webSearchAlias);

function legacyWrap(name, fn, options = {}) {
  return {
    name,
    description: definitionsByName.get(name)?.function?.description || '',
    execute: (args, ctx) => fn(args || {}, legacyContext(ctx)),
    parallelSafe: true,
    requiresApproval: options.requiresApproval === true,
    timeoutMs: options.timeoutMs || 60000,
    control: null,
  };
}

const handlers = {};

handlers.shell = {
  ...shell,
  async execute(args, ctx) {
    const next = { ...args };
    if (next.workdir && !next.cwd) next.cwd = next.workdir;
    if (next.timeout != null && next.timeoutMs == null) {
      const timeout = Number(next.timeout);
      next.timeoutMs = timeout > 0 && timeout < 1000 ? timeout * 1000 : timeout;
    }
    return shell.execute(next, ctx);
  },
};
handlers.read = readTool();
handlers.edit = editTool();
handlers.write = writeTool();
handlers.delete_paths = deletePathsTool();
handlers.webfetch = web.webfetch;
handlers.web_search = web.web_search;
handlers.websearch = {
  ...web.web_search,
  name: 'websearch',
};
handlers.question = question;

handlers.mouse = legacyWrap('mouse', legacyMouse.mouseTool, { timeoutMs: 120000 });
handlers.chrome = legacyWrap('chrome', legacyChrome.chromeTool, { timeoutMs: 60000 });
handlers.background_start = legacyWrap('background_start', legacyProcess.backgroundStart);
handlers.background_list = legacyWrap('background_list', legacyProcess.backgroundList);
handlers.background_stop = legacyWrap('background_stop', legacyProcess.backgroundStop);
handlers.background_adopt = legacyWrap('background_adopt', legacyProcess.backgroundAdopt);

handlers.knowledge_get = legacyWrap('knowledge_get', knowledge.knowledgeGet);
handlers.knowledge_update = legacyWrap('knowledge_update', knowledge.knowledgeUpdate);
handlers.knowledge_delete = legacyWrap('knowledge_delete', knowledge.knowledgeDelete);
handlers.dispatch_tasks = dispatchTasksTool();
handlers.work_search = workSearchTool();
handlers.work_get = workGetTool();

// Catalog entries can be narrowed to an explicit tool-name list (an agent's
// tool whitelist). System Tools omits the list and shows every catalog tool.
function catalogNames(names) {
  if (!Array.isArray(names)) return catalogOrder.slice();
  const allowed = new Set(names.map(String));
  return catalogOrder.filter(name => allowed.has(name));
}

const registry = {
  catalog(names) {
    return catalogNames(names).map(name => entryFor(name)).filter(Boolean);
  },
  groups(names) {
    const counts = new Map();
    for (const name of catalogNames(names)) {
      const def = definitionsByName.get(name);
      if (!def) continue;
      const group = toolGroupFor(def.function);
      counts.set(group.id, (counts.get(group.id) || 0) + 1);
    }
    const out = TOOL_GROUPS
      .map(group => ({ id: group.id, label: group.label, count: counts.get(group.id) || 0 }))
      .filter(group => group.count > 0);
    if (counts.get('other')) out.push({ id: 'other', label: 'Canvas', count: counts.get('other') });
    return out;
  },
  getTool(name) { return handlers[String(name || '')] || null; },
  definitionsForNames(names) {
    const allowed = new Set((Array.isArray(names) ? names : []).map(String));
    return [...allowed].map(name => definitionsByName.get(name)).filter(Boolean);
  },
  requiresApproval(tool, args, context = null) {
    if (typeof tool?.requiresApproval === 'function') {
      try { return !!tool.requiresApproval(args, context); } catch (_) { return false; }
    }
    return tool?.requiresApproval === true;
  },
};

function entryFor(name) {
  const def = definitionsByName.get(name);
  if (!def) return null;
  const fn = def.function;
  const handler = handlers[name];
  const group = toolGroupFor(fn);
  return {
    name: fn.name,
    description: fn.description,
    parameters: fn.parameters,
    parallelSafe: true,
    requiresApproval: handler ? handler.requiresApproval === true || typeof handler.requiresApproval === 'function' : false,
    timeoutMs: handler && Number.isFinite(Number(handler.timeoutMs)) ? Number(handler.timeoutMs) : 30000,
    control: handler?.control || null,
    group: group.id,
    groupLabel: group.label,
  };
}

module.exports = registry;
