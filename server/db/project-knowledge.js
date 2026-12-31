'use strict';

// Shared project knowledge. Entries live in the YAH SQLite database and are
// visible to every workspace, chain and agent of the same project; they are
// never written into repository files or branch history.

const { getDb, now, clip, parseArray } = require('./connection');

function normalizeFormat(value) {
  const format = String(value || '').trim().toLowerCase();
  return ['markdown', 'json', 'text'].includes(format) ? format : 'markdown';
}

function knowledgeFromRow(row) {
  if (!row) return null;
  return {
    projectId: row.project_id || '',
    key: row.key || '',
    summary: row.summary || '',
    content: row.content || '',
    category: row.category || '',
    tags: parseArray(row.tags, []).map(String).filter(Boolean),
    format: normalizeFormat(row.format),
    updatedBy: row.updated_by || '',
    sourceBlockId: row.source_block_id || '',
    sourceConversationId: row.source_conversation_id || '',
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
  };
}

function publicEntry(entry) {
  if (!entry) return null;
  return {
    summary: entry.summary,
    content: entry.content,
    category: entry.category,
    tags: entry.tags,
    format: entry.format,
    updatedAt: entry.updatedAt,
  };
}

function getProjectKnowledge(projectId, key) {
  const pid = String(projectId || '').trim();
  const name = String(key || '').trim();
  if (!pid || !name) return null;
  return knowledgeFromRow(getDb().prepare('SELECT * FROM project_knowledge WHERE project_id = ? AND key = ?').get(pid, name));
}

function listProjectKnowledge(projectId, options = {}) {
  const pid = String(projectId || '').trim();
  if (!pid) return [];
  const limit = Math.max(1, Math.min(2000, Number(options.limit) || 1000));
  return getDb().prepare(`SELECT * FROM project_knowledge
    WHERE project_id = ? ORDER BY updated_at DESC, key ASC LIMIT ?`).all(pid, limit).map(knowledgeFromRow);
}

function getProjectKnowledgeMap(projectId) {
  const out = {};
  for (const entry of listProjectKnowledge(projectId, { limit: 2000 })) out[entry.key] = publicEntry(entry);
  return out;
}

function upsertProjectKnowledge(input = {}) {
  const projectId = String(input.projectId || '').trim();
  const key = String(input.key || '').trim();
  if (!projectId) throw Object.assign(new Error('projectId is required'), { status: 400 });
  if (!key) throw Object.assign(new Error('key is required'), { status: 400 });
  const ts = now();
  const existing = getProjectKnowledge(projectId, key);
  const createdAt = existing?.createdAt || ts;
  const updatedAt = Number(input.updatedAt) || ts;
  const summary = clip(String(input.summary || '').trim(), 300) || existing?.summary || key;
  const content = clip(String(input.content ?? ''), 64000);
  const category = clip(String(input.category || '').trim(), 80) || existing?.category || 'general';
  const tags = (Array.isArray(input.tags) ? input.tags : []).map(tag => clip(String(tag || '').trim(), 60)).filter(Boolean).slice(0, 20);
  const format = normalizeFormat(input.format || existing?.format || 'markdown');
  const updatedBy = String(input.updatedBy || '').trim();
  const sourceBlockId = String(input.sourceBlockId || '').trim();
  const sourceConversationId = String(input.sourceConversationId || '').trim();
  getDb().prepare(`INSERT INTO project_knowledge
      (project_id, key, summary, content, category, tags, format, updated_by, source_block_id, source_conversation_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(project_id, key) DO UPDATE SET
        summary = excluded.summary,
        content = excluded.content,
        category = excluded.category,
        tags = excluded.tags,
        format = excluded.format,
        updated_by = CASE WHEN excluded.updated_by != '' THEN excluded.updated_by ELSE project_knowledge.updated_by END,
        source_block_id = CASE WHEN excluded.source_block_id != '' THEN excluded.source_block_id ELSE project_knowledge.source_block_id END,
        source_conversation_id = CASE WHEN excluded.source_conversation_id != '' THEN excluded.source_conversation_id ELSE project_knowledge.source_conversation_id END,
        updated_at = excluded.updated_at`).run(
    projectId, key, summary, content, category, JSON.stringify(tags), format, updatedBy, sourceBlockId, sourceConversationId, createdAt, updatedAt
  );
  return getProjectKnowledge(projectId, key);
}

function deleteProjectKnowledge(projectId, key) {
  const pid = String(projectId || '').trim();
  const name = String(key || '').trim();
  if (!pid || !name) return false;
  const result = getDb().prepare('DELETE FROM project_knowledge WHERE project_id = ? AND key = ?').run(pid, name);
  return Number(result.changes) > 0;
}

module.exports = {
  knowledgeFromRow,
  publicEntry,
  getProjectKnowledge,
  getProjectKnowledgeMap,
  listProjectKnowledge,
  upsertProjectKnowledge,
  deleteProjectKnowledge,
};
