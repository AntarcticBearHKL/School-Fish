'use strict';

// Temporal knowledge relations between Blocks: every newer Block may
// supersede, conflict with, extend or depend on earlier project knowledge.
// When facts conflict, the newer Block (later knowledge_time / supersedes)
// is the knowledge that wins.
const { getDb, now } = require('./connection');

const RELATIONS = new Set(['supersedes', 'conflicts', 'extends', 'depends', 'duplicates']);

function relationFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    projectId: row.project_id || '',
    newerBlockId: row.newer_block_id,
    olderBlockId: row.older_block_id,
    relation: row.relation,
    topic: row.topic || '',
    reason: row.reason || '',
    createdAt: Number(row.created_at) || 0,
  };
}

function listRelationsForBlock(blockId) {
  const id = String(blockId || '').trim();
  if (!id) return [];
  return getDb().prepare('SELECT * FROM knowledge_relations WHERE newer_block_id = ? OR older_block_id = ? ORDER BY created_at ASC')
    .all(id, id)
    .map(relationFromRow);
}

// Shape used by work_get / search / UI: relations this Block declares about
// earlier knowledge plus relations newer Blocks declared about this Block.
function relationsForBlock(blockId) {
  const rows = listRelationsForBlock(blockId);
  const id = String(blockId || '');
  const out = {
    supersedes: [],
    conflicts: [],
    extends: [],
    depends: [],
    duplicates: [],
    supersededBy: [],
    conflictedBy: [],
    extendedBy: [],
    dependedOnBy: [],
    duplicatedBy: [],
  };
  for (const row of rows) {
    const isNewer = row.newerBlockId === id;
    const target = isNewer ? row.olderBlockId : row.newerBlockId;
    if (isNewer) {
      if (out[row.relation]) out[row.relation].push({ blockId: target, topic: row.topic, reason: row.reason, createdAt: row.createdAt });
    } else {
      const key = `${row.relation}By`;
      if (out[key]) out[key].push({ blockId: target, topic: row.topic, reason: row.reason, createdAt: row.createdAt });
    }
  }
  return out;
}

function hasRelations(rel) {
  if (!rel) return false;
  return Object.values(rel).some(list => Array.isArray(list) && list.length > 0);
}

// Replace the relations declared by a newer Block. Only older Blocks in the
// same project are accepted; unknown ids or invalid relation names are ignored.
function saveBlockRelations(newerBlockId, projectId, relations) {
  const db = getDb();
  const newerId = String(newerBlockId || '').trim();
  const pid = String(projectId || '').trim();
  if (!newerId) return [];
  const newer = db.prepare(`SELECT b.id, b.created_at, c.project_id
    FROM blocks b JOIN conversations c ON c.id = b.conversation_id WHERE b.id = ?`).get(newerId);
  if (!newer) return [];
  const project = pid || newer.project_id || '';
  const seen = new Set();
  const clean = [];
  for (const item of Array.isArray(relations) ? relations : []) {
    if (!item || typeof item !== 'object') continue;
    const olderId = String(item.olderBlockId || item.older_block_id || item.blockId || '').trim();
    const relation = String(item.relation || '').trim().toLowerCase();
    if (!olderId || olderId === newerId || !RELATIONS.has(relation)) continue;
    const key = `${olderId}|${relation}`;
    if (seen.has(key)) continue;
    const older = db.prepare(`SELECT b.id, b.created_at, c.project_id
      FROM blocks b JOIN conversations c ON c.id = b.conversation_id WHERE b.id = ?`).get(olderId);
    if (!older) continue;
    if (project && older.project_id && older.project_id !== project) continue;
    if (Number(older.created_at) > Number(newer.created_at)) continue;
    seen.add(key);
    clean.push({
      olderId,
      relation,
      topic: String(item.topic || '').replace(/\s+/g, ' ').trim().slice(0, 160),
      reason: String(item.reason || '').replace(/\s+/g, ' ').trim().slice(0, 600),
    });
  }
  db.prepare('DELETE FROM knowledge_relations WHERE newer_block_id = ?').run(newerId);
  const ts = now();
  const insert = db.prepare(`INSERT OR IGNORE INTO knowledge_relations
    (project_id, newer_block_id, older_block_id, relation, topic, reason, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  for (const row of clean) insert.run(project, newerId, row.olderId, row.relation, row.topic, row.reason, ts);
  return listRelationsForBlock(newerId).filter(row => row.newerBlockId === newerId);
}

function listProjectRelations(projectId, { limit = 300 } = {}) {
  const pid = String(projectId || '').trim();
  const max = Math.max(1, Math.min(1000, Number(limit) || 300));
  const rows = pid
    ? getDb().prepare('SELECT * FROM knowledge_relations WHERE project_id = ? ORDER BY created_at DESC, id DESC LIMIT ?').all(pid, max)
    : getDb().prepare('SELECT * FROM knowledge_relations ORDER BY created_at DESC, id DESC LIMIT ?').all(max);
  return rows.map(relationFromRow);
}

module.exports = {
  RELATIONS,
  relationFromRow,
  listRelationsForBlock,
  relationsForBlock,
  hasRelations,
  saveBlockRelations,
  listProjectRelations,
};
