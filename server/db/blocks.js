'use strict';

const { getDb, now, newId, parseArray, parseObject } = require('./connection');

function parseSender(raw) {
  const value = parseObject(raw, {});
  return Object.keys(value).length ? value : { kind: 'user', name: 'User' };
}

function normalizeCompactSkills(rows) {
  const out = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== 'object') continue;
    const content = Array.isArray(row.content) ? row.content.map(item => String(item ?? '')).filter(line => line.trim()).join('\n') : String(row.content ?? '');
    if (!content.trim()) continue;
    const index = out.length + 1;
    out.push({
      id: String(row.id || newId('csk')),
      name: String(row.name || row.title || `Compact ${index}`).slice(0, 120),
      content,
      sourceBlockIds: Array.isArray(row.sourceBlockIds) ? row.sourceBlockIds.map(String).filter(Boolean) : [],
      createdAt: Number(row.createdAt) || now(),
    });
  }
  return out;
}

function blockFromRow(row) {
  if (!row) return null;
  const kind = row.kind === 'compact' ? 'compact'
    : row.kind === 'agent' ? 'agent'
    : row.kind === 'group' ? 'group'
    : row.kind === 'background' ? 'background'
    : 'task';
  return {
    id: row.id,
    conversationId: row.conversation_id,
    parentBlockId: row.parent_block_id || null,
    kind,
    compactSkills: kind === 'compact' ? normalizeCompactSkills(parseArray(row.compact_skills, [])) : [],
    compactedInto: row.compacted_into || null,
    seq: row.seq,
    skills: parseArray(row.skills, []),
    tools: parseArray(row.tools, []),
    input: row.input,
    inputMeta: parseObject(row.input_meta, {}),
    sender: parseSender(row.sender),
    process: parseArray(row.process, []),
    result: row.result || '',
    summary: row.summary || '',
    summaryStatus: row.summary_status || '',
    summaryTokens: Number(row.summary_tokens) || 0,
    summaryTokensEstimated: !!row.summary_tokens_estimated,
    summaryModel: row.summary_model || '',
    summaryAgentId: row.summary_agent_id || '',
    summarySkillId: row.summary_skill_id || '',
    summarySkillVersion: row.summary_skill_version ?? null,
    summaryGeneratedAt: row.summary_generated_at || null,
    summaryError: row.summary_error || null,
    facts: parseArray(row.summary_facts, []).map(String).filter(Boolean),
    keywords: parseArray(row.summary_keywords, []).map(String).filter(Boolean),
    reviewed: !!row.reviewed,
    reviewCount: Number(row.review_count) || 0,
    archivedAt: row.archived_at || null,
    archiveGroupId: row.archive_group_id || null,
    status: row.status,
    pending: row.pending ? parseObject(row.pending, null) : null,
    error: row.error || null,
    createdAt: row.created_at,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    updatedAt: row.updated_at,
    stats: {
      rounds: row.rounds, inputHit: row.input_hit, inputMiss: row.input_miss,
      outputTokens: row.output_tokens, reasoningTokens: row.reasoning_tokens,
      durationMs: row.duration_ms, modelDurationMs: row.model_duration_ms,
      outputDurationMs: row.output_duration_ms || 0,
      toolDurationMs: row.tool_duration_ms,
      firstTokenMsSum: row.first_token_ms_sum, firstTokenRounds: row.first_token_rounds,
      toolCalls: row.tool_calls, toolFailures: row.tool_failures,
      contextTokens: row.context_tokens || 0,
    },
  };
}

function getBlock(id, { compact = false } = {}) {
  const columns = compact ? compactSelectColumns() : '*';
  return blockFromRow(getDb().prepare(`SELECT ${columns} FROM blocks WHERE id = ?`).get(id));
}

// Compact queries keep the live process only for Blocks that are still
// running/waiting; terminal Blocks return an empty process array instead of
// deserializing and shipping megabytes of historical process JSON.
let compactColumnsCache = '';
function compactSelectColumns() {
  if (compactColumnsCache) return compactColumnsCache;
  const cols = getDb().prepare('PRAGMA table_info(blocks)').all().map(col => col.name);
  compactColumnsCache = cols.map(name => (
    name === 'process'
      ? "CASE WHEN status IN ('running','waiting') THEN process ELSE '[]' END AS process"
      : `"${name}"`
  )).join(', ');
  return compactColumnsCache;
}

function listBlocks(conversationId, { includeCompacted = false, compact = false } = {}) {
  const where = includeCompacted
    ? 'conversation_id = ?'
    : "conversation_id = ? AND (compacted_into IS NULL OR compacted_into = '')";
  const columns = compact ? compactSelectColumns() : '*';
  return getDb().prepare(`SELECT ${columns} FROM blocks WHERE ${where} ORDER BY seq ASC`).all(conversationId).map(blockFromRow);
}

function getAgentBlock(conversationId) {
  const rows = getDb().prepare("SELECT * FROM blocks WHERE conversation_id = ? AND kind = 'agent' AND (parent_block_id IS NULL OR parent_block_id = '') ORDER BY seq ASC").all(String(conversationId || ''));
  for (const row of rows) {
    const block = blockFromRow(row);
    if (block && !block.inputMeta?.mainChain) return block;
  }
  return null;
}

function getCompactedBlocks(compactId) {
  // Archived/compacted Blocks are terminal; the compact graph view only needs
  // their metadata and results, never their historical process payloads.
  return getDb().prepare(`SELECT ${compactSelectColumns()} FROM blocks WHERE compacted_into = ? ORDER BY seq ASC`).all(String(compactId || '')).map(blockFromRow);
}

function countBlocks(conversationId) {
  return Number(getDb().prepare("SELECT COUNT(*) AS n FROM blocks WHERE conversation_id = ? AND (compacted_into IS NULL OR compacted_into = '')").get(conversationId).n) || 0;
}

function createBlock(data = {}) {
  const db = getDb();
  const conversations = require('./conversations');
  const conversationId = String(data.conversationId || '').trim();
  const conv = conversations.getConversationRow(conversationId);
  if (!conv) throw Object.assign(new Error('conversation not found'), { status: 404 });
  const parentBlockId = data.parentBlockId ? String(data.parentBlockId) : null;
  if (parentBlockId) {
    const parent = getBlock(parentBlockId);
    if (!parent || parent.conversationId !== conversationId) {
      throw Object.assign(new Error('parent block not found in conversation'), { status: 400 });
    }
  }
  const ts = now();
  const bid = newId('blk');
  const seq = Number(db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM blocks WHERE conversation_id = ?').get(conversationId).n) || 1;
  const skills = Array.isArray(data.skills) ? data.skills : [];
  const tools = Array.isArray(data.tools) ? data.tools.map(String) : [];
  const input = String(data.input ?? '');
  const sender = data.sender && typeof data.sender === 'object' ? data.sender : { kind: 'user', name: 'User' };
  const inputMeta = data.inputMeta && typeof data.inputMeta === 'object' ? data.inputMeta : {};
  const kind = data.kind === 'compact' ? 'compact'
    : data.kind === 'agent' ? 'agent'
    : data.kind === 'group' ? 'group'
    : data.kind === 'background' ? 'background'
    : 'task';
  const compactSkills = kind === 'compact' ? normalizeCompactSkills(data.compactSkills || data.skills) : [];
  db.prepare(`
    INSERT INTO blocks (id, conversation_id, parent_block_id, kind, compact_skills, seq, skills, tools, input, input_meta, sender, process, result, status, pending, error, created_at, started_at, ended_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', '', ?, NULL, NULL, ?, ?, ?, ?)
  `).run(bid, conversationId, parentBlockId, kind, JSON.stringify(compactSkills), seq, JSON.stringify(skills), JSON.stringify(tools), input, JSON.stringify(inputMeta), JSON.stringify(sender), data.status || 'queued', ts, data.startedAt ?? null, data.endedAt ?? null, ts);
  db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(ts, conversationId);
  if (!conv.title && input.trim()) {
    db.prepare('UPDATE conversations SET title = ? WHERE id = ?').run(input.trim().split(/\r?\n/)[0].slice(0, 80), conversationId);
  }
  return getBlock(bid);
}

function updateBlock(id, patch = {}) {
  const current = getBlock(id);
  if (!current) return null;
  const fields = [];
  const values = [];
  const set = (col, val) => { fields.push(`${col} = ?`); values.push(val); };
  if (patch.parentBlockId !== undefined) set('parent_block_id', patch.parentBlockId ? String(patch.parentBlockId) : null);
  if (patch.skills !== undefined) set('skills', JSON.stringify(patch.skills));
  if (patch.compactSkills !== undefined) set('compact_skills', JSON.stringify(normalizeCompactSkills(patch.compactSkills)));
  if (patch.compactedInto !== undefined) set('compacted_into', patch.compactedInto ? String(patch.compactedInto) : null);
  if (patch.tools !== undefined) set('tools', JSON.stringify(patch.tools));
  if (patch.input !== undefined) set('input', String(patch.input));
  if (patch.inputMeta !== undefined) set('input_meta', JSON.stringify(patch.inputMeta || {}));
  if (patch.sender !== undefined) set('sender', JSON.stringify(patch.sender || {}));
  if (patch.process !== undefined) set('process', JSON.stringify(patch.process || []));
  if (patch.result !== undefined) set('result', String(patch.result ?? ''));
  if (patch.summary !== undefined) set('summary', String(patch.summary ?? ''));
  if (patch.summaryStatus !== undefined) set('summary_status', String(patch.summaryStatus ?? ''));
  if (patch.summaryTokens !== undefined) set('summary_tokens', Number(patch.summaryTokens) || 0);
  if (patch.summaryTokensEstimated !== undefined) set('summary_tokens_estimated', patch.summaryTokensEstimated ? 1 : 0);
  if (patch.summaryModel !== undefined) set('summary_model', String(patch.summaryModel ?? ''));
  if (patch.summaryAgentId !== undefined) set('summary_agent_id', String(patch.summaryAgentId ?? ''));
  if (patch.summarySkillId !== undefined) set('summary_skill_id', String(patch.summarySkillId ?? ''));
  if (patch.summarySkillVersion !== undefined) set('summary_skill_version', patch.summarySkillVersion == null ? null : Number(patch.summarySkillVersion));
  if (patch.summaryGeneratedAt !== undefined) set('summary_generated_at', patch.summaryGeneratedAt == null ? null : Number(patch.summaryGeneratedAt));
  if (patch.summaryError !== undefined) set('summary_error', patch.summaryError == null ? null : String(patch.summaryError));
  if (patch.facts !== undefined) set('summary_facts', JSON.stringify(Array.isArray(patch.facts) ? patch.facts.map(String) : []));
  if (patch.keywords !== undefined) set('summary_keywords', JSON.stringify(Array.isArray(patch.keywords) ? patch.keywords.map(String) : []));
  if (patch.reviewed !== undefined) set('reviewed', patch.reviewed ? 1 : 0);
  if (patch.reviewCount !== undefined) set('review_count', Math.max(0, Number(patch.reviewCount) || 0));
  if (patch.archivedAt !== undefined) set('archived_at', patch.archivedAt == null ? null : Number(patch.archivedAt));
  if (patch.archiveGroupId !== undefined) set('archive_group_id', patch.archiveGroupId == null ? null : String(patch.archiveGroupId));
  if (patch.status !== undefined) set('status', String(patch.status));
  if (patch.pending !== undefined) set('pending', patch.pending ? JSON.stringify(patch.pending) : null);
  if (patch.error !== undefined) set('error', patch.error == null ? null : String(patch.error));
  if (patch.startedAt !== undefined) set('started_at', patch.startedAt);
  if (patch.endedAt !== undefined) set('ended_at', patch.endedAt);
  set('updated_at', now());
  values.push(id);
  getDb().prepare(`UPDATE blocks SET ${fields.join(', ')} WHERE id = ?`).run(...values);
  return getBlock(id);
}

// Streaming transcript persistence: write only the process JSON without
// loading/parsing the whole Block row first or returning it afterwards.
function updateBlockProcess(id, process) {
  const ts = now();
  const changed = getDb().prepare('UPDATE blocks SET process = ?, updated_at = ? WHERE id = ?')
    .run(JSON.stringify(Array.isArray(process) ? process : []), ts, String(id || '')).changes;
  return changed > 0 ? ts : 0;
}

function setBlockStatus(id, status, extra = {}) {
  const block = getBlock(id);
  if (!block) return null;
  const patch = { status, ...extra };
  if (status === 'running' && !block.startedAt && patch.startedAt === undefined) patch.startedAt = now();
  if (['done', 'error', 'cancelled'].includes(status) && patch.endedAt === undefined) patch.endedAt = now();
  if (status !== 'waiting' && patch.pending === undefined) patch.pending = null;
  return updateBlock(id, patch);
}

function listBlocksWithStatus(status) {
  return getDb().prepare("SELECT * FROM blocks WHERE status = ? AND kind NOT IN ('group','background') ORDER BY updated_at ASC").all(status).map(blockFromRow);
}

function listGroupBlocks() {
  return getDb().prepare("SELECT * FROM blocks WHERE kind = 'group' ORDER BY updated_at ASC").all().map(blockFromRow);
}

function listQueuedChildren(parentBlockId) {
  return getDb().prepare("SELECT * FROM blocks WHERE parent_block_id = ? AND status = 'queued' ORDER BY created_at ASC, seq ASC")
    .all(String(parentBlockId || '')).map(blockFromRow);
}

function queuedDescendants(blockId) {
  const db = getDb();
  const result = [];
  const queue = [blockId];
  const seen = new Set([blockId]);
  while (queue.length) {
    const current = queue.shift();
    const children = db.prepare("SELECT id FROM blocks WHERE parent_block_id = ? AND status = 'queued'").all(current);
    for (const child of children) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      result.push(child.id);
      queue.push(child.id);
    }
  }
  return result;
}

function cancelQueuedDescendants(blockId, reason = 'parent block did not complete') {
  const ids = queuedDescendants(blockId);
  const ts = now();
  for (const qid of ids) {
    getDb().prepare("UPDATE blocks SET status = 'cancelled', error = ?, ended_at = ?, updated_at = ? WHERE id = ? AND status = 'queued'").run(reason, ts, ts, qid);
  }
  return ids;
}

// The ancestor chain is metadata by default (compact): process payloads of
// terminal ancestors are not parsed unless a caller explicitly asks for full
// Blocks. One compact query of the conversation replaces N full row loads.
function getChain(blockId, { compact = true } = {}) {
  const db = getDb();
  const seed = db.prepare('SELECT conversation_id FROM blocks WHERE id = ?').get(String(blockId || ''));
  if (!seed) return [];
  const all = listBlocks(seed.conversation_id, { includeCompacted: true, compact });
  const byId = new Map(all.map(block => [block.id, block]));
  const chain = [];
  let current = byId.get(String(blockId)) || null;
  const seen = new Set();
  while (current && !seen.has(current.id)) {
    chain.unshift(current);
    seen.add(current.id);
    current = current.parentBlockId ? byId.get(current.parentBlockId) : null;
  }
  return chain;
}

function getBlockDetail(id) {
  // The detail window only reads the Block itself; returning the whole ancestor
  // chain used to ship every ancestor's process JSON and stall the window.
  return getBlock(id);
}

// Returns the block plus every downstream block reachable through parent
// links or compaction links, in BFS order (parents before dependents).
function collectBlockCascade(blockId) {
  const block = getBlock(blockId);
  if (!block) return null;
  // Include archived blocks so their own children are cascaded together when
  // a compact node (or one of its ancestors) is deleted.
  const blocks = listBlocks(block.conversationId, { includeCompacted: true, compact: true });
  const dependents = new Map();
  const link = (key, value) => {
    if (!key) return;
    if (!dependents.has(key)) dependents.set(key, []);
    dependents.get(key).push(value);
  };
  for (const item of blocks) {
    if (item.parentBlockId) link(item.parentBlockId, item.id);
    if (item.compactedInto) link(item.compactedInto, item.id);
  }
  const ids = [];
  const seen = new Set([blockId]);
  const queue = [blockId];
  for (let i = 0; i < queue.length; i += 1) {
    const id = queue[i];
    ids.push(id);
    for (const childId of dependents.get(id) || []) {
      if (seen.has(childId)) continue;
      seen.add(childId);
      queue.push(childId);
    }
  }
  return { block, ids };
}

function archiveBlocksInto(compactId, ids) {
  const compact = getBlock(compactId);
  if (!compact || compact.kind !== 'compact') return [];
  const list = [...new Set((Array.isArray(ids) ? ids : []).map(String).filter(Boolean))];
  const archived = [];
  const db = getDb();
  const ts = now();
  db.exec('BEGIN IMMEDIATE');
  try {
    const stmt = db.prepare('UPDATE blocks SET compacted_into = ?, updated_at = ? WHERE id = ?');
    for (const id of list) {
      const block = getBlock(id);
      if (!block || block.conversationId !== compact.conversationId || id === compact.id || block.kind === 'agent') continue;
      stmt.run(compact.id, ts, id);
      archived.push(id);
    }
    db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(ts, compact.conversationId);
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch (_) {}
    throw error;
  }
  return archived;
}

function deleteBlocks(ids) {
  const list = [...new Set((Array.isArray(ids) ? ids : []).map(String).filter(Boolean))];
  if (!list.length) return 0;
  const db = getDb();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec('PRAGMA defer_foreign_keys = ON');
    const stmt = db.prepare('DELETE FROM blocks WHERE id = ?');
    let changes = 0;
    for (const id of list.slice().reverse()) changes += Number(stmt.run(id).changes) || 0;
    db.exec('COMMIT');
    return changes;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch (_) {}
    throw error;
  }
}

module.exports = {
  getBlock, listBlocks, listGroupBlocks, getAgentBlock, getCompactedBlocks, countBlocks, createBlock, updateBlock, updateBlockProcess,
  listQueuedChildren, listBlocksWithStatus, cancelQueuedDescendants,
  getChain, getBlockDetail, collectBlockCascade, deleteBlocks, archiveBlocksInto,
  normalizeCompactSkills,
};
