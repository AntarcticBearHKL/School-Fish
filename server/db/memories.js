'use strict';

// Durable per-Agent memory learned during RSI: reusable problem-solving
// methods, user habits/preferences, and how to use newly created tools.
// Memories belong to a project Agent key and are injected into that Agent's
// visible prompt as an "Agent Memory" document.
const { getDb, now, newId, parseArray, clip } = require('./connection');

const KINDS = new Set(['problem_solving', 'user_habit', 'tool_usage']);

function memoryFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    projectId: row.project_id || '',
    agentId: row.agent_id || '',
    kind: row.kind || 'problem_solving',
    title: row.title || '',
    content: row.content || '',
    keywords: parseArray(row.keywords, []).map(String).filter(Boolean),
    sourceBlockId: row.source_block_id || '',
    sourceConversationId: row.source_conversation_id || '',
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
  };
}

function listAgentMemories(agentId, options = {}) {
  const id = String(agentId || '').trim();
  if (!id) return [];
  const limit = Math.max(1, Math.min(200, Number(options.limit) || 50));
  const kind = String(options.kind || '').trim();
  const rows = kind
    ? getDb().prepare('SELECT * FROM agent_memories WHERE agent_id = ? AND kind = ? ORDER BY updated_at DESC, rowid DESC LIMIT ?').all(id, kind, limit)
    : getDb().prepare('SELECT * FROM agent_memories WHERE agent_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT ?').all(id, limit);
  return rows.map(memoryFromRow);
}

function getAgentMemory(id) {
  return memoryFromRow(getDb().prepare('SELECT * FROM agent_memories WHERE id = ?').get(String(id || '')));
}

function saveAgentMemory(input = {}) {
  const agentId = String(input.agentId || '').trim();
  if (!agentId) throw Object.assign(new Error('agentId is required'), { status: 400 });
  const kind = KINDS.has(String(input.kind || '')) ? String(input.kind) : 'problem_solving';
  const title = clip(String(input.title || '').replace(/\s+/g, ' ').trim(), 160);
  const content = clip(String(input.content || '').replace(/\s+/g, ' ').trim(), 1200);
  if (!title || !content) return null;
  const db = getDb();
  const ts = now();
  const existing = db.prepare('SELECT * FROM agent_memories WHERE agent_id = ? AND kind = ? AND LOWER(title) = LOWER(?) LIMIT 1')
    .get(agentId, kind, title);
  const keywords = Array.isArray(input.keywords)
    ? [...new Set(input.keywords.map(item => String(item ?? '').trim()).filter(Boolean))].slice(0, 20)
    : [];
  if (existing) {
    db.prepare(`UPDATE agent_memories SET
        project_id = ?, title = ?, content = ?, keywords = ?, source_block_id = ?, source_conversation_id = ?, updated_at = ?
      WHERE id = ?`).run(
      String(input.projectId || existing.project_id || ''),
      title,
      content,
      JSON.stringify(keywords.length ? keywords : parseArray(existing.keywords, [])),
      String(input.sourceBlockId || existing.source_block_id || ''),
      String(input.sourceConversationId || existing.source_conversation_id || ''),
      ts,
      existing.id
    );
    return getAgentMemory(existing.id);
  }
  const id = newId('mem');
  db.prepare(`INSERT INTO agent_memories
      (id, project_id, agent_id, kind, title, content, keywords, source_block_id, source_conversation_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    id,
    String(input.projectId || ''),
    agentId,
    kind,
    title,
    content,
    JSON.stringify(keywords),
    String(input.sourceBlockId || ''),
    String(input.sourceConversationId || ''),
    ts,
    ts
  );
  return getAgentMemory(id);
}

function deleteAgentMemory(id) {
  const result = getDb().prepare('DELETE FROM agent_memories WHERE id = ?').run(String(id || ''));
  return Number(result.changes) > 0;
}

// Format memories for the visible Agent Memory prompt document.
function formatMemoriesForPrompt(memories) {
  const list = Array.isArray(memories) ? memories : [];
  if (!list.length) return '';
  const labels = { problem_solving: 'Problem solving', user_habit: 'User habits', tool_usage: 'Tool usage' };
  const lines = ['## Agent Memory (RSI)'];
  for (const kind of ['problem_solving', 'user_habit', 'tool_usage']) {
    const group = list.filter(item => item.kind === kind);
    if (!group.length) continue;
    lines.push(`### ${labels[kind]}`);
    for (const item of group) lines.push(`- ${item.title}: ${item.content}`);
  }
  return lines.join('\n');
}

module.exports = {
  KINDS,
  memoryFromRow,
  listAgentMemories,
  getAgentMemory,
  saveAgentMemory,
  deleteAgentMemory,
  formatMemoriesForPrompt,
};
