'use strict';

const fs = require('node:fs');
const path = require('node:path');
const store = require('./store');
const events = require('./engine/events');

const timers = new Map();
const structureCache = new Map();
const STRUCTURE_TTL_MS = 60 * 1000;
const IGNORED_NAMES = new Set([
  'node_modules', '.git', 'dist', 'build', '.next', 'coverage', '__pycache__', '.cache', '.idea', '.vscode',
  '.DS_Store', 'yah.db', 'yah.db-wal', 'yah.db-shm',
]);
let initialized = false;

function clean(text, max = 0) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return max > 0 && value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function cleanInline(value) {
  return clean(String(value || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\*\*/g, '')
    .replace(/`/g, '')
    .replace(/^#+\s*/gm, ''));
}

function reqCode(conversationId) {
  const tail = String(conversationId || '').replace(/^conv_/, '').slice(-4).toUpperCase();
  return `R-${tail || '0000'}`;
}

function firstLine(text, max = 26) {
  const value = clean(String(text ?? '').split(/\r?\n/).find(line => line.trim()) || '', max);
  return value.replace(/^#+\s*/, '');
}

function isDirectory(dir) {
  try { return fs.statSync(dir).isDirectory(); } catch (_) { return false; }
}

function listEntries(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter(entry => !IGNORED_NAMES.has(entry.name) && !entry.name.startsWith('.'))
      .sort((a, b) => {
        const ad = a.isDirectory() ? 0 : 1;
        const bd = b.isDirectory() ? 0 : 1;
        return ad !== bd ? ad - bd : a.name.localeCompare(b.name);
      });
  } catch (_) { return []; }
}

function countFiles(dir, depth = 0) {
  if (depth > 4) return 0;
  let count = 0;
  for (const entry of listEntries(dir)) {
    if (count > 500) break;
    if (entry.isDirectory()) count += countFiles(path.join(dir, entry.name), depth + 1);
    else count += 1;
  }
  return Math.min(count, 500);
}

function readCommands(dir) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const scripts = pkg && pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
    const keys = Object.keys(scripts);
    const preferred = ['test', 'check', 'typecheck', 'lint', 'build', 'dev', 'start'];
    keys.sort((a, b) => {
      const ia = preferred.indexOf(a);
      const ib = preferred.indexOf(b);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });
    return keys.slice(0, 2).map(key => (key === 'test' ? 'npm test' : `npm run ${key}`));
  } catch (_) { return []; }
}

function scanProjectDir(dir, projectName) {
  const entries = listEntries(dir).slice(0, 40);
  const nodes = entries.map(entry => {
    if (entry.isDirectory()) {
      const childDir = path.join(dir, entry.name);
      const children = listEntries(childDir).slice(0, 12).map(child => ({
        name: child.name,
        type: child.isDirectory() ? 'dir' : 'file',
        children: [],
      }));
      return { name: entry.name, type: 'dir', count: countFiles(childDir), children };
    }
    return { name: entry.name, type: 'file', children: [] };
  });
  return {
    structure: { root: projectName || path.basename(dir), path: dir, topCount: nodes.length, nodes },
    keyInfo: [dir, ...readCommands(dir)],
  };
}

function getStructureInfo(project, { force = false } = {}) {
  const dirs = (Array.isArray(project?.directories) ? project.directories : []).map(value => String(value || '').trim()).filter(Boolean);
  const dir = dirs.find(isDirectory) || dirs[0] || '';
  const cacheKey = `${project?.id || 'project'}|${dir}`;
  const cached = structureCache.get(cacheKey);
  const now = Date.now();
  if (!force && cached && now - cached.at < STRUCTURE_TTL_MS) return cached.info;
  let info = {
    structure: { root: project?.name || '', path: dir, topCount: 0, nodes: [] },
    keyInfo: dir ? [dir] : [],
  };
  if (dir && isDirectory(dir)) info = scanProjectDir(dir, project?.name || path.basename(dir));
  structureCache.set(cacheKey, { at: now, info });
  return info;
}

function publicMemory(row) {
  const data = row.data || {};
  return {
    projectId: row.projectId,
    version: Number(row.version) || 0,
    updatedAt: Number(row.updatedAt) || 0,
    goal: data.goal || '',
    goalSource: data.goalSource || '',
    items: Array.isArray(data.items) ? data.items : [],
    decisions: Array.isArray(data.decisions) ? data.decisions : [],
    keyInfo: Array.isArray(data.keyInfo) ? data.keyInfo : [],
    structure: data.structure || { root: '', path: '', topCount: 0, nodes: [] },
  };
}

function getMemory(projectId) {
  return publicMemory(store.getProjectMemoryRow(projectId));
}

function blockLabel() {
  return 'Worker';
}

function blockMemoryTitle(block) {
  const meta = block.inputMeta || {};
  if (meta.memoryTitle) return clean(meta.memoryTitle, 44);
  if (meta.title) return clean(meta.title, 30);
  return firstLine(block.input, 28) || '处理任务';
}

function sectionFor(block) {
  if (block.status === 'done') return 'done';
  if (block.status === 'running') return 'doing';
  if (block.status === 'queued') return 'todo';
  return 'blocked';
}

function collectDecisions(withBlocks) {
  const decisions = [];
  for (const { conv, full } of withBlocks) {
    const byId = new Map((full.blocks || []).map(block => [block.id, block]));
    for (const block of full.blocks) {
      if (block.kind !== 'task' || block.status !== 'done') continue;
      // A top-level worker is a task whose parent is the conversation's Agent root.
      if (block.parentBlockId) {
        const parent = byId.get(block.parentBlockId);
        if (!parent || parent.kind !== 'agent') continue;
      }
      const text = cleanInline(block.result).slice(0, 90);
      if (!text) continue;
      decisions.push({
        id: `dec:${block.id}`,
        text,
        tag: reqCode(conv.id),
        tagTone: 'decision',
        blockId: block.id,
        conversationId: conv.id,
        updatedAt: block.updatedAt || block.endedAt || block.createdAt || 0,
      });
    }
  }
  decisions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return decisions.slice(0, 5);
}

function buildData(project, conversations, structureInfo) {
  const structure = structureInfo?.structure || { root: project?.name || '', path: '', topCount: 0, nodes: [] };
  const keyInfo = structureInfo?.keyInfo || [];
  if (!project || !conversations.length) {
    return { goal: '', goalSource: '', items: [], decisions: [], keyInfo, structure };
  }
  const withBlocks = conversations.map(conv => ({ conv, full: store.getConversation(conv.id) })).filter(entry => entry.full);
  const byRecent = [...withBlocks].sort((a, b) => (b.conv.updatedAt || 0) - (a.conv.updatedAt || 0));
  const activeEntry = byRecent.find(e => e.conv.status === 'doing')
    || byRecent.find(e => e.conv.status === 'review')
    || byRecent.find(e => e.conv.status === 'inbox')
    || byRecent[0];
  const activeConv = activeEntry?.full || null;
  const firstTask = activeConv?.blocks.find(block => block.kind === 'task');
  const goal = clean(activeConv?.requirementInput || firstTask?.input || activeConv?.title || '', 160);
  const goalSource = activeConv ? `来自 ${reqCode(activeConv.id)}` : '';

  const targets = [];
  if (activeEntry) targets.push(activeEntry);
  for (const entry of byRecent) {
    if (targets.length >= 4) break;
    if (entry.conv.id !== activeEntry?.conv.id) targets.push(entry);
  }

  const items = [];
  const doneItems = [];
  for (const { conv, full } of targets) {
    const taskBlocks = full.blocks.filter(block => block.kind === 'task');
    if (!taskBlocks.length) {
      if (conv.status === 'inbox') {
        items.push({
          id: `inbox:${conv.id}`,
          section: 'todo',
          text: `等待排期：${clean(conv.requirementInput || conv.title || '新需求', 26)}`,
          tag: '收件箱',
          tagTone: '',
          blockId: null,
          conversationId: conv.id,
          updatedAt: conv.updatedAt,
        });
      }
      continue;
    }
    for (const block of taskBlocks) {
      const section = sectionFor(block);
      const item = {
        id: `${section}:${block.id}`,
        section,
        text: blockMemoryTitle(block),
        tag: blockLabel(),
        tagTone: section === 'blocked' ? 'warn' : '',
        blockId: block.id,
        conversationId: conv.id,
        updatedAt: block.updatedAt || block.endedAt || block.createdAt || 0,
      };
      if (section === 'done') doneItems.push(item);
      else items.push(item);
    }
  }
  doneItems.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  const recentDone = doneItems.slice(0, 8);
  const order = { doing: 0, todo: 1, blocked: 2, done: 3 };
  items.push(...recentDone);
  items.sort((a, b) => (order[a.section] - order[b.section]) || ((b.updatedAt || 0) - (a.updatedAt || 0)));

  return {
    goal,
    goalSource,
    items,
    decisions: collectDecisions(byRecent.slice(0, 6)),
    keyInfo,
    structure,
  };
}

function computeProjectMemory(projectId) {
  const project = store.getProject(projectId);
  if (!project) return null;
  const conversations = store.listConversations(projectId);
  const structureInfo = getStructureInfo(project);
  return buildData(project, conversations, structureInfo);
}

function refreshProject(projectId, options = {}) {
  const project = store.getProject(projectId);
  if (!project) return null;
  const conversations = store.listConversations(projectId);
  const structureInfo = getStructureInfo(project, { force: options.forceStructure === true });
  const existing = store.getProjectMemoryRow(projectId);
  const data = buildData(project, conversations, structureInfo);
  const same = JSON.stringify(existing.data) === JSON.stringify(data);
  if (same && existing.version > 0) return publicMemory(existing);
  if (same && existing.version === 0) {
    return publicMemory({ projectId, version: 0, data, updatedAt: 0 });
  }
  const saved = store.saveProjectMemory(projectId, existing.version + 1, data, Date.now());
  const memory = publicMemory(saved);
  events.publish({ type: 'memory', projectId, memory });
  return memory;
}

function rescanProject(projectId) {
  structureCache.delete(`${projectId}|${(store.getProject(projectId)?.directories || []).find(isDirectory) || (store.getProject(projectId)?.directories || [])[0] || ''}`);
  for (const key of [...structureCache.keys()]) if (key.startsWith(`${projectId}|`)) structureCache.delete(key);
  const memory = refreshProject(projectId, { forceStructure: true });
  if (memory) events.publish({ type: 'memory', projectId, memory });
  return memory;
}

function scheduleProject(projectId, delay = 70) {
  if (!projectId) return;
  if (timers.has(projectId)) return;
  const timer = setTimeout(() => {
    timers.delete(projectId);
    try { refreshProject(projectId); } catch (error) { console.error('memory refresh failed', error); }
  }, delay);
  timer.unref?.();
  timers.set(projectId, timer);
}

function scheduleAllProjects() {
  for (const project of store.listProjects()) scheduleProject(project.id);
}

function init() {
  if (initialized) return;
  initialized = true;
  events.subscribe(event => {
    if (!event) return;
    if (event.type === 'block' && event.block?.conversationId) {
      const row = store.getConversationRow(event.block.conversationId);
      if (row) scheduleProject(row.project_id);
    } else if (event.type === 'projects') {
      scheduleAllProjects();
    }
  });
}

module.exports = {
  init,
  getMemory,
  refreshProject,
  rescanProject,
  computeProjectMemory,
  scheduleProject,
  scheduleAllProjects,
  getStructureInfo,
  reqCode,
};
