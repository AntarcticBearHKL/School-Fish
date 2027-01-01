'use strict';

// RHSI is Too Many Fish's self-inspection project. Its workspace is the Too Many Fish install
// root, and every normal project gets a paired RHSI task. RHSI conversations
// carry a scope: 'global' or a normal project id.
const path = require('node:path');
const store = require('./store');
const connection = require('./db/connection');

const INSTALL_ROOT = path.resolve(__dirname, '..');
const RHSI_PROJECT_ID = 'prj_rhsi';
const RHSI_NAME = 'RHSI';

function metaGet(key) {
  try {
    return connection.getDb().prepare('SELECT value FROM meta WHERE key = ?').get(String(key))?.value || '';
  } catch (_) { return ''; }
}

function metaSet(key, value) {
  try {
    connection.getDb().prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(String(key), String(value));
  } catch (_) {}
}

function isRhsi(project) {
  return !!project && project.kind === 'rhsi';
}

function getRhsiProject() {
  const direct = store.getProject(RHSI_PROJECT_ID);
  if (direct && direct.kind === 'rhsi') return direct;
  return store.listProjects().find(project => project.kind === 'rhsi') || null;
}

function ensureRhsiProject() {
  let project = getRhsiProject();
  if (!project) project = store.createRhsiProject({ name: RHSI_NAME, directories: [INSTALL_ROOT] });
  return project;
}

function ensureGlobalAudit(project) {
  if (metaGet('rhsi_global_audit_created')) return;
  const existing = store.listConversations(project.id)
    .find(conv => conv.rhsiScope === 'global' && conv.rhsiMeta?.source === 'system');
  if (!existing) {
    store.createConversation(project.id, 'Global Audit', {
      status: 'done',
      rhsiScope: 'global',
      rhsiMeta: { source: 'system', global: true },
    });
  }
  metaSet('rhsi_global_audit_created', '1');
}

// Keep paired RHSI tasks in sync with the normal project list: one task per
// project (same name), removed when the project is gone and the task is empty.
function syncProjects() {
  const project = ensureRhsiProject();
  const all = store.listProjects();
  const normal = all.filter(item => item.kind !== 'rhsi');
  const normalIds = new Set(normal.map(item => item.id));
  const paired = store.listConversations(project.id)
    .filter(conv => conv.rhsiMeta?.source === 'paired');
  // Existing paired tasks (if any) are kept in sync by title only; missing
  // ones are never auto-created. RHSI is empty by default.
  for (const item of normal) {
    const existing = paired.find(conv => conv.rhsiScope === item.id);
    if (existing && existing.title !== item.name) {
      store.updateConversationTitle(existing.id, item.name);
    }
  }
  for (const conv of paired) {
    if (normalIds.has(conv.rhsiScope)) continue;
    try {
      if (store.countBlocks(conv.id) === 0) store.deleteConversation(conv.id);
    } catch (_) {}
  }
  return project;
}

function ensure() {
  // RHSI starts empty: do not auto-create a global audit task or paired
  // per-project tasks. Tasks are only created when the user explicitly adds
  // one to the RHSI project.
  return ensureRhsiProject();
}

module.exports = {
  INSTALL_ROOT,
  RHSI_PROJECT_ID,
  RHSI_NAME,
  ensure,
  syncProjects,
  getRhsiProject,
  ensureRhsiProject,
  isRhsi,
};
