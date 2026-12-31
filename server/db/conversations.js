'use strict';

const { getDb, now, newId, clip, parseObject } = require('./connection');
const { parseSkillContent } = require('./skills');

const STATUSES = ['inbox', 'doing', 'review', 'done'];

function cleanStatus(value, fallback = 'done') {
  const status = String(value || '').trim();
  return STATUSES.includes(status) ? status : fallback;
}

function conversationFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    projectId: row.project_id,
    title: row.title,
    status: cleanStatus(row.status),
    requirementInput: row.requirement_input || '',
    rhsiScope: row.rhsi_scope || '',
    rhsiMeta: parseObject(row.rhsi_meta, {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function getConversationRow(id) {
  return getDb().prepare('SELECT * FROM conversations WHERE id = ?').get(id);
}

function getConversation(id, options = {}) {
  const row = getConversationRow(id);
  if (!row) return null;
  const db = getDb();
  const blocksRepo = require('./blocks');
  const conv = conversationFromRow(row);
  // Compact by default: terminal Blocks ship without their historical process
  // array (live running/waiting Blocks keep it for streaming UI updates).
  const compact = options.compact !== false;
  const blocks = blocksRepo.listBlocks(id, { compact });
  const skillMap = {};
  for (const block of blocks) {
    for (const ref of block.skills || []) {
      const key = `${ref.id}@${ref.version}`;
      if (skillMap[key]) continue;
      const version = db.prepare('SELECT * FROM skill_versions WHERE skill_id = ? AND version = ?').get(ref.id, Number(ref.version) || 0);
      if (version) {
        skillMap[key] = { id: ref.id, version: version.version, name: version.name, description: version.description, content: parseSkillContent(version.content) };
      }
    }
  }
  return { ...conv, blocks, skillVersions: skillMap };
}

function createConversation(projectId, title = '', options = {}) {
  const db = getDb();
  const ts = now();
  const cid = newId('conv');
  const status = cleanStatus(options?.status, 'done');
  const requirementInput = String(options?.requirementInput ?? '');
  const rhsiScope = clip(options?.rhsiScope, 80);
  const rhsiMeta = options?.rhsiMeta && typeof options.rhsiMeta === 'object' ? JSON.stringify(options.rhsiMeta) : '{}';
  db.prepare('INSERT INTO conversations (id, project_id, title, status, requirement_input, rhsi_scope, rhsi_meta, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    cid, projectId, clip(title, 200), status, requirementInput, rhsiScope, rhsiMeta, ts, ts
  );
  return conversationFromRow(getConversationRow(cid));
}

function updateConversationTitle(id, title) {
  getDb().prepare('UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?').run(clip(title, 200), now(), id);
  return conversationFromRow(getConversationRow(id));
}

// Workspaces in a normal project are auto-named workspace 1, workspace 2, ...
// in creation order and can never be renamed by the user.
function nextWorkspaceTitle(projectId) {
  const rows = getDb().prepare('SELECT title FROM conversations WHERE project_id = ?').all(String(projectId || ''));
  let max = 0;
  for (const row of rows) {
    const match = String(row?.title || '').trim().match(/^workspace\s+(\d+)$/i);
    if (match) max = Math.max(max, Number(match[1]) || 0);
  }
  return `workspace ${Math.max(max, rows.length) + 1}`;
}

function updateConversationStatus(id, status) {
  getDb().prepare('UPDATE conversations SET status = ?, updated_at = ? WHERE id = ?').run(cleanStatus(status), now(), id);
  return conversationFromRow(getConversationRow(id));
}

function updateConversationRequirement(id, input) {
  getDb().prepare('UPDATE conversations SET requirement_input = ?, updated_at = ? WHERE id = ?').run(String(input ?? ''), now(), id);
  return conversationFromRow(getConversationRow(id));
}

function listConversationRows(projectId, status = null) {
  const db = getDb();
  if (projectId && status) {
    return db.prepare('SELECT * FROM conversations WHERE project_id = ? AND status = ? ORDER BY created_at ASC').all(projectId, cleanStatus(status));
  }
  if (projectId) {
    return db.prepare('SELECT * FROM conversations WHERE project_id = ? ORDER BY created_at ASC').all(projectId);
  }
  if (status) {
    return db.prepare('SELECT * FROM conversations WHERE status = ? ORDER BY created_at ASC').all(cleanStatus(status));
  }
  return db.prepare('SELECT * FROM conversations ORDER BY created_at ASC').all();
}

function listConversations(projectId, status = null) {
  return listConversationRows(projectId, status).map(conversationFromRow);
}

function deleteConversation(id) {
  getDb().prepare('DELETE FROM conversations WHERE id = ?').run(id);
}

module.exports = {
  STATUSES, cleanStatus,
  getConversationRow, getConversation, createConversation, updateConversationTitle, nextWorkspaceTitle,
  updateConversationStatus, updateConversationRequirement,
  listConversationRows, listConversations, deleteConversation,
};
