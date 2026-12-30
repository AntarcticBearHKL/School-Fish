'use strict';

// Block work index ("behaviour memory"): every terminal task Block gets one
// row with its summary, a local deterministic feature vector, result excerpt
// and reference statistics. Search is hybrid (vector cosine + keyword overlap
// + same-project + recency), so it works without an external embedding
// provider; the stored model/dim allow swapping providers later.
const store = require('./store');
const { getDb, now, parseArray } = require('./db/connection');
const { localTranscriptText } = require('./local-transcript');

const EMBED_MODEL = 'local-hash-v1';
const EMBED_DIM = 192;
const RECENT_REF_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const REF_DEDUPE_MS = 10 * 60 * 1000;
const HOT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const PAGE_CHARS = 16000;
const STRONG_KINDS = new Set(['get_result', 'get_full', 'ask']);
const REF_WEIGHTS = { chain_inherit: 1, search_hit: 0.25, get_result: 1, get_full: 2, ask: 2, manual_pin: 0.5 };

function hash32(value) {
  let h = 0x811c9dc5;
  const s = String(value ?? '');
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function features(text) {
  const raw = String(text || '').toLowerCase();
  const out = [];
  for (const word of raw.match(/[a-z0-9_]+/g) || []) {
    if (word.length < 2) continue;
    out.push(`w:${word}`);
    if (word.length >= 5) {
      for (let i = 0; i + 3 <= word.length; i += 1) out.push(`g:${word.slice(i, i + 3)}`);
    }
  }
  for (const run of raw.match(/[\u3400-\u9fff\uf900-\ufaff]+/g) || []) {
    for (let i = 0; i < run.length; i += 1) {
      out.push(`c:${run[i]}`);
      if (i + 1 < run.length) out.push(`b:${run[i]}${run[i + 1]}`);
    }
  }
  return out;
}

function embed(text) {
  const vec = new Float32Array(EMBED_DIM);
  const counts = new Map();
  for (const feat of features(text)) counts.set(feat, (counts.get(feat) || 0) + 1);
  for (const [feat, count] of counts) {
    const h = hash32(feat);
    const idx = h % EMBED_DIM;
    const sign = ((h >>> 12) & 1) ? -1 : 1;
    vec[idx] += sign * (1 + Math.log(count));
  }
  let norm = 0;
  for (let i = 0; i < EMBED_DIM; i += 1) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < EMBED_DIM; i += 1) vec[i] /= norm;
  return { model: EMBED_MODEL, dim: EMBED_DIM, vector: vec, blob: Buffer.from(vec.buffer.slice(0)) };
}

function vectorFromBlob(blob, dim) {
  if (!blob) return null;
  try {
    const buf = Buffer.isBuffer(blob) ? blob : Buffer.from(blob);
    const size = Number(dim) || EMBED_DIM;
    if (buf.length < size * 4) return null;
    const out = new Float32Array(size);
    for (let i = 0; i < size; i += 1) out[i] = buf.readFloatLE(i * 4);
    return out;
  } catch (_) {
    return null;
  }
}

function cosine(a, b) {
  if (!a || !b) return 0;
  let sum = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 1) sum += a[i] * b[i];
  return sum;
}

function titleOf(block) {
  const meta = block?.inputMeta || {};
  const explicit = String(meta.title || '').trim();
  if (explicit) return explicit.slice(0, 120);
  const first = String(block?.input || '').split(/\r?\n/).map(line => line.trim()).find(Boolean) || '';
  return (first.replace(/^#+\s*/, '').slice(0, 100) || block?.id || 'Block');
}

function oneLine(value, max = 500) {
  const plain = String(value ?? '').replace(/\s+/g, ' ').trim();
  return plain.length > max ? `${plain.slice(0, max)}…` : plain;
}

function payloadBytesOf(block) {
  try { return Buffer.byteLength(JSON.stringify(block?.process || []), 'utf8'); } catch (_) { return 0; }
}

function agentIdOf(block) {
  return String(block?.summaryAgentId || block?.inputMeta?.agentId || 'worker');
}

function tierFor(archivedAt, refTotal, lastRefAt, timestamp = now()) {
  if (!archivedAt) return 'hot';
  if (lastRefAt && timestamp - lastRefAt <= HOT_WINDOW_MS) return 'hot';
  if (refTotal > 0) return 'warm';
  return 'cold';
}

function indexBlock(input) {
  const block = typeof input === 'string' ? store.getBlock(input) : input;
  if (!block || !block.id || block.kind !== 'task') return null;
  const conv = store.getConversationRow(block.conversationId);
  const existing = getRow(block.id);
  const summary = String(block.summary || '');
  const excerpt = oneLine(block.result || '', 600);
  const title = titleOf(block);
  const facts = (Array.isArray(block.facts) ? block.facts : []).map(item => String(item ?? '').trim()).filter(Boolean);
  const keywords = (Array.isArray(block.keywords) ? block.keywords : []).map(item => String(item ?? '').trim()).filter(Boolean);
  const reviewed = block.reviewed ? 1 : 0;
  const reviewCount = Math.max(0, Number(block.reviewCount) || 0);
  const knowledgeTime = Number(block.endedAt) || Number(block.updatedAt) || Number(block.createdAt) || now();
  const embedText = [title, summary, keywords.join(' '), facts.join('\n'), excerpt].filter(Boolean).join('\n');
  const vec = embed(embedText);
  const timestamp = now();
  const refTotal = existing?.ref_count_total ?? 0;
  const lastRefAt = existing?.last_referenced_at ?? null;
  const archivedAt = block.archivedAt || null;
  const tier = tierFor(archivedAt, refTotal, lastRefAt, timestamp);
  const row = {
    block_id: block.id,
    project_id: conv?.project_id || '',
    conversation_id: block.conversationId || '',
    parent_block_id: block.parentBlockId || null,
    agent_id: agentIdOf(block),
    title,
    summary,
    summary_tokens: Number(block.summaryTokens) || 0,
    facts: JSON.stringify(facts),
    keywords: JSON.stringify(keywords),
    reviewed,
    review_count: reviewCount,
    knowledge_time: knowledgeTime,
    embedding: vec.blob,
    embedding_model: vec.model,
    embedding_dim: vec.dim,
    result_excerpt: excerpt,
    worktree_id: String(block.inputMeta?.worktreeId || ''),
    branch: String(block.inputMeta?.worktreeBranch || block.inputMeta?.branch || ''),
    block_status: block.status || '',
    archived_at: archivedAt,
    created_at: Number(block.createdAt) || timestamp,
    updated_at: timestamp,
    ref_count_total: refTotal,
    ref_count_recent: existing?.ref_count_recent ?? 0,
    last_referenced_at: lastRefAt,
    payload_bytes: payloadBytesOf(block),
    storage_tier: tier,
  };
  getDb().prepare(`INSERT INTO work_index (
      block_id, project_id, conversation_id, parent_block_id, agent_id, title, summary,
      summary_tokens, facts, keywords, reviewed, review_count, knowledge_time,
      embedding, embedding_model, embedding_dim, result_excerpt,
      worktree_id, branch, block_status, archived_at, created_at, updated_at,
      ref_count_total, ref_count_recent, last_referenced_at, payload_bytes, storage_tier
    ) VALUES (
      :block_id, :project_id, :conversation_id, :parent_block_id, :agent_id, :title, :summary,
      :summary_tokens, :facts, :keywords, :reviewed, :review_count, :knowledge_time,
      :embedding, :embedding_model, :embedding_dim, :result_excerpt,
      :worktree_id, :branch, :block_status, :archived_at, :created_at, :updated_at,
      :ref_count_total, :ref_count_recent, :last_referenced_at, :payload_bytes, :storage_tier
    )
    ON CONFLICT(block_id) DO UPDATE SET
      project_id=excluded.project_id, conversation_id=excluded.conversation_id,
      parent_block_id=excluded.parent_block_id, agent_id=excluded.agent_id,
      title=excluded.title, summary=excluded.summary, summary_tokens=excluded.summary_tokens,
      facts=excluded.facts, keywords=excluded.keywords,
      reviewed=excluded.reviewed, review_count=excluded.review_count,
      knowledge_time=excluded.knowledge_time,
      embedding=excluded.embedding, embedding_model=excluded.embedding_model,
      embedding_dim=excluded.embedding_dim, result_excerpt=excluded.result_excerpt,
      worktree_id=excluded.worktree_id, branch=excluded.branch, block_status=excluded.block_status,
      archived_at=excluded.archived_at, updated_at=excluded.updated_at,
      payload_bytes=excluded.payload_bytes, storage_tier=excluded.storage_tier`
  ).run(row);
  return getRow(block.id);
}

function getRow(blockId) {
  if (!blockId) return null;
  return getDb().prepare('SELECT * FROM work_index WHERE block_id = ?').get(String(blockId)) || null;
}

function removeBlocks(blockIds) {
  const ids = (Array.isArray(blockIds) ? blockIds : [blockIds]).filter(Boolean).map(String);
  if (!ids.length) return;
  const db = getDb();
  const delRow = db.prepare('DELETE FROM work_index WHERE block_id = ?');
  const delRefs = db.prepare('DELETE FROM work_references WHERE target_block_id = ? OR source_block_id = ?');
  for (const id of ids) {
    try { delRow.run(id); } catch (_) {}
    try { delRefs.run(id, id); } catch (_) {}
  }
}

// References are deduplicated per (target, source, kind) inside a time window
// so one Block calling work_get repeatedly cannot inflate its own counters.
// Only work_get (get_result / get_full) counts as a strong reference.
function recordReference(targetBlockId, sourceBlockId, kind, options = {}) {
  const target = String(targetBlockId || '');
  const source = String(sourceBlockId || '');
  if (!target) return { recorded: false };
  if (source && source === target) return { recorded: false, self: true };
  const db = getDb();
  const row = getRow(target);
  if (!row) return { recorded: false };
  const timestamp = now();
  const dedupeMs = Number.isFinite(options.dedupeMs) ? Number(options.dedupeMs) : REF_DEDUPE_MS;
  const recent = db.prepare(
    'SELECT id FROM work_references WHERE target_block_id = ? AND source_block_id = ? AND kind = ? AND created_at >= ? LIMIT 1'
  ).get(target, source, kind, timestamp - dedupeMs);
  if (recent) return { recorded: false, duplicate: true };
  const weight = Number.isFinite(options.weight) ? Number(options.weight) : (REF_WEIGHTS[kind] ?? 1);
  db.prepare(
    'INSERT INTO work_references (target_block_id, source_block_id, kind, weight, created_at) VALUES (?, ?, ?, ?, ?)'
  ).run(target, source, kind, weight, timestamp);
  if (STRONG_KINDS.has(kind) || options.strong === true) {
    db.prepare(`UPDATE work_index SET
        ref_count_total = ref_count_total + 1,
        ref_count_recent = ref_count_recent + 1,
        last_referenced_at = ?,
        storage_tier = ?
      WHERE block_id = ?`).run(
      timestamp,
      tierFor(row.archived_at, Number(row.ref_count_total) + 1, timestamp, timestamp),
      target
    );
  }
  return { recorded: true, weight };
}

function workFromRow(row, extra = {}) {
  if (!row) return null;
  const archived = !!row.archived_at;
  return {
    blockId: row.block_id,
    projectId: row.project_id || '',
    conversationId: row.conversation_id || '',
    parentBlockId: row.parent_block_id || null,
    agentId: row.agent_id || 'worker',
    title: row.title || '',
    summary: row.summary || '',
    facts: parseArray(row.facts, []).map(String).filter(Boolean),
    keywords: parseArray(row.keywords, []).map(String).filter(Boolean),
    reviewed: !!row.reviewed,
    reviewCount: Number(row.review_count) || 0,
    knowledgeTime: Number(row.knowledge_time) || Number(row.updated_at) || 0,
    summaryTokens: Number(row.summary_tokens) || 0,
    summaryStatus: extra.summaryStatus || '',
    summaryTokensEstimated: !!extra.summaryTokensEstimated,
    status: row.block_status || '',
    branch: row.branch || '',
    worktreeId: row.worktree_id || '',
    resultExcerpt: row.result_excerpt || '',
    archived,
    archivedAt: row.archived_at || null,
    archiveGroupId: extra.archiveGroupId || null,
    refCount: Number(row.ref_count_total) || 0,
    refCountRecent: Number(row.ref_count_recent) || 0,
    lastReferencedAt: row.last_referenced_at || null,
    payloadBytes: Number(row.payload_bytes) || 0,
    storageTier: row.storage_tier || 'hot',
    embeddingModel: row.embedding_model || '',
    createdAt: row.created_at || 0,
    updatedAt: row.updated_at || 0,
    ...extra,
  };
}

// Lightweight Block metadata for work-index views: never deserialize the
// historical process payload of every listed Block.
function blockIndexMeta(db, blockId) {
  return db.prepare('SELECT summary, summary_status, summary_tokens_estimated, summary_model, summary_generated_at, summary_error, archive_group_id FROM blocks WHERE id = ?').get(String(blockId || '')) || null;
}

function workExtraFromMeta(meta) {
  return {
    summaryStatus: meta?.summary_status || (meta?.summary ? 'ready' : ''),
    summaryTokensEstimated: !!meta?.summary_tokens_estimated,
    summaryModel: meta?.summary_model || '',
    summaryGeneratedAt: meta?.summary_generated_at || null,
    summaryError: meta?.summary_error || null,
    archiveGroupId: meta?.archive_group_id || null,
  };
}

function listWork(projectId, options = {}) {
  const includeArchived = options.includeArchived !== false;
  const limit = Math.max(1, Math.min(500, Number(options.limit) || 300));
  const db = getDb();
  const rows = projectId
    ? db.prepare('SELECT * FROM work_index WHERE project_id = ? ORDER BY updated_at DESC LIMIT ?').all(String(projectId), limit)
    : db.prepare('SELECT * FROM work_index ORDER BY updated_at DESC LIMIT ?').all(limit);
  const out = [];
  for (const row of rows) {
    if (!includeArchived && row.archived_at) continue;
    const meta = blockIndexMeta(db, row.block_id);
    if (!meta) continue;
    out.push(workFromRow(row, workExtraFromMeta(meta)));
  }
  return out;
}

function keywordsOf(text) {
  const set = new Set();
  const raw = String(text || '').toLowerCase();
  for (const word of raw.match(/[a-z0-9_]{2,}/g) || []) set.add(word);
  for (const run of raw.match(/[\u3400-\u9fff\uf900-\ufaff]+/g) || []) {
    for (let i = 0; i < run.length; i += 1) {
      set.add(run[i]);
      if (i + 1 < run.length) set.add(run.slice(i, i + 2));
    }
  }
  return set;
}

function search(query, options = {}) {
  const text = String(query || '').trim();
  const projectId = String(options.projectId || '');
  const scope = options.scope === 'all' ? 'all' : 'project';
  const limit = Math.max(1, Math.min(50, Number(options.limit) || 5));
  const includeArchived = options.includeArchived !== false;
  const sourceBlockId = String(options.sourceBlockId || '');
  const db = getDb();
  const rows = (scope === 'all' || !projectId
    ? db.prepare('SELECT * FROM work_index ORDER BY updated_at DESC LIMIT 2000').all()
    : db.prepare('SELECT * FROM work_index WHERE project_id = ? ORDER BY updated_at DESC LIMIT 1000').all(projectId));
  const qVec = text ? embed(text).vector : null;
  const qWords = keywordsOf(text);
  const timestamp = now();
  // Newer knowledge wins: an older Block that a newer Block supersedes or
  // conflicts with is penalized and annotated in the results.
  const supersededByMap = new Map();
  try {
    const relRows = db.prepare("SELECT newer_block_id, older_block_id, relation FROM knowledge_relations WHERE project_id = ? AND relation IN ('supersedes','conflicts')")
      .all(projectId || '');
    for (const rel of relRows) {
      if (!supersededByMap.has(rel.older_block_id)) supersededByMap.set(rel.older_block_id, []);
      supersededByMap.get(rel.older_block_id).push({ blockId: rel.newer_block_id, relation: rel.relation });
    }
  } catch (_) {}
  const scored = [];
  for (const row of rows) {
    if (!includeArchived && row.archived_at) continue;
    // Never return the searching Block itself as a search candidate.
    if (sourceBlockId && String(row.block_id) === sourceBlockId) continue;
    const hay = [
      row.title || '',
      row.summary || '',
      parseArray(row.facts, []).join(' '),
      parseArray(row.keywords, []).join(' '),
      row.result_excerpt || '',
    ].join('\n');
    let vectorScore = 0;
    if (qVec) {
      const rv = row.embedding_model === EMBED_MODEL ? vectorFromBlob(row.embedding, row.embedding_dim) : null;
      vectorScore = cosine(qVec, rv);
    }
    let keywordScore = 0;
    if (qWords.size) {
      const words = keywordsOf(hay);
      let hits = 0;
      for (const token of qWords) if (words.has(token)) hits += 1;
      keywordScore = hits / qWords.size;
    }
    const sameProject = projectId && row.project_id === projectId ? 0.08 : 0;
    const knowledgeAt = Number(row.knowledge_time) || Number(row.updated_at) || timestamp;
    const ageDays = Math.max(0, (timestamp - knowledgeAt) / 86400000);
    const recency = 0.07 * Math.exp(-ageDays / 14);
    const refBoost = Math.min(0.05, (Number(row.ref_count_total) || 0) * 0.01);
    const archivePenalty = row.archived_at ? 0.03 : 0;
    const supersededBy = supersededByMap.get(row.block_id) || [];
    const knowledgePenalty = supersededBy.length ? 0.14 : 0;
    const score = text
      ? (vectorScore * 0.55) + (keywordScore * 0.30) + sameProject + recency + refBoost - archivePenalty - knowledgePenalty
      : sameProject + recency + refBoost - archivePenalty - knowledgePenalty;
    if (text && keywordScore === 0 && vectorScore < 0.08) continue;
    scored.push({ row, score, vectorScore, keywordScore, supersededBy });
  }
  scored.sort((a, b) => b.score - a.score || (b.row.updated_at || 0) - (a.row.updated_at || 0));
  const top = scored.slice(0, limit);
  for (const item of top) {
    if (sourceBlockId) {
      try { recordReference(item.row.block_id, sourceBlockId, 'search_hit', { dedupeMs: 60000, strong: false }); } catch (_) {}
    }
  }
  return top.map(item => {
    const meta = blockIndexMeta(db, item.row.block_id);
    return workFromRow(item.row, {
      ...workExtraFromMeta(meta),
      score: Number(item.score.toFixed(4)),
      vectorScore: Number(item.vectorScore.toFixed(4)),
      keywordScore: Number(item.keywordScore.toFixed(4)),
      ...(item.supersededBy?.length ? { supersededBy: item.supersededBy } : {}),
    });
  });
}

function pageText(text, cursor, pageChars) {
  const raw = String(text || '');
  const start = Math.max(0, Math.min(raw.length, Number(cursor) || 0));
  const size = Math.max(1000, Math.min(40000, Number(pageChars) || PAGE_CHARS));
  const end = Math.min(raw.length, start + size);
  return {
    content: raw.slice(start, end),
    cursor: start,
    nextCursor: end < raw.length ? end : null,
    totalChars: raw.length,
    pageChars: size,
    done: end >= raw.length,
  };
}

// work_get modes:
//  - summary:  the Block's one-paragraph work summary (falls back to its title)
//  - facts:    every extracted factual statement, one per line
//  - keywords: every extracted search keyword, one per line
//  - result:   the Block's entire final reply content
//  - process:  the full LOCAL work transcript (input + tools + result), paginated
// Only work_get / work-ask from a tool counts as a strong reference.
function getWork(blockId, options = {}) {
  const id = String(blockId || '').trim();
  const block = id ? store.getBlock(id) : null;
  if (!block) throw Object.assign(new Error('block not found'), { status: 404 });
  const requested = String(options.mode || 'summary');
  const mode = ['summary', 'facts', 'keywords', 'result', 'process'].includes(requested) ? requested : 'summary';
  const sourceBlockId = String(options.sourceBlockId || '');
  const cursor = Math.max(0, Number(options.cursor) || 0);
  const facts = (Array.isArray(block.facts) ? block.facts : []).map(String).filter(Boolean);
  const keywords = (Array.isArray(block.keywords) ? block.keywords : []).map(String).filter(Boolean);
  let fullText;
  if (mode === 'process') fullText = localTranscriptText(block);
  else if (mode === 'summary') fullText = String(block.summary || '').trim();
  else if (mode === 'facts') fullText = facts.map(fact => `- ${fact}`).join('\n');
  else if (mode === 'keywords') fullText = keywords.join('\n');
  else fullText = String(block.result || '');
  const page = mode === 'process'
    ? pageText(fullText, cursor, options.pageChars)
    : { content: fullText, cursor: 0, nextCursor: null, totalChars: fullText.length, pageChars: fullText.length, done: true };
  if (sourceBlockId) {
    try {
      recordReference(id, sourceBlockId, mode === 'process' ? 'get_full' : 'get_result', { dedupeMs: 5 * 60 * 1000, strong: true });
    } catch (_) {}
  }
  const row = getRow(id);
  return {
    blockId: id,
    title: titleOf(block),
    mode,
    ...page,
    summary: String(block.summary || ''),
    facts,
    keywords,
    reviewed: !!block.reviewed,
    reviewCount: Number(block.reviewCount) || 0,
    knowledgeTime: Number(row?.knowledge_time) || Number(block.endedAt) || Number(block.updatedAt) || Number(block.createdAt) || 0,
    relations: store.relationsForBlock(id),
    summaryTokens: Number(block.summaryTokens) || 0,
    summaryTokensEstimated: !!block.summaryTokensEstimated,
    summaryStatus: block.summaryStatus || '',
    status: block.status || '',
    branch: String(block.inputMeta?.worktreeBranch || block.inputMeta?.branch || ''),
    archived: !!block.archivedAt,
    refCount: Number(row?.ref_count_total) || 0,
    storageTier: row?.storage_tier || 'hot',
  };
}

function assertArchivable(block) {
  if (!block) throw Object.assign(new Error('block not found'), { status: 404 });
  if (['running', 'waiting', 'queued'].includes(block.status)) {
    throw Object.assign(new Error('running or waiting blocks cannot be archived'), { status: 409 });
  }
  if (block.inputMeta?.pausedAt || block.inputMeta?.pauseRequestedAt) {
    throw Object.assign(new Error('paused blocks cannot be archived'), { status: 409 });
  }
  if (block.kind === 'task' && block.status === 'cancelled' && block.inputMeta?.pausedAt) {
    throw Object.assign(new Error('paused blocks cannot be archived'), { status: 409 });
  }
}

function descendantTaskIds(rootBlock) {
  const all = store.listBlocks(rootBlock.conversationId, { compact: true }).filter(item => item.kind === 'task');
  const ids = new Set([rootBlock.id]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const item of all) {
      if (ids.has(item.id)) continue;
      if (item.parentBlockId && ids.has(item.parentBlockId)) {
        ids.add(item.id);
        changed = true;
      }
    }
  }
  return [...ids];
}

function archiveBlocks(blockId, options = {}) {
  const block = store.getBlock(blockId);
  if (!block) throw Object.assign(new Error('block not found'), { status: 404 });
  const scope = ['chain', 'subtree'].includes(options.scope) ? options.scope : 'block';
  let targets = [block];
  if (scope === 'chain') {
    targets = store.getChain(block.id).filter(item => item.kind === 'task');
  } else if (scope === 'subtree') {
    targets = descendantTaskIds(block).map(id => store.getBlock(id)).filter(Boolean);
  }
  for (const item of targets) assertArchivable(item);
  const groupId = String(options.groupId || `arc_${block.id}_${now().toString(36)}`);
  const timestamp = now();
  const archivedIds = [];
  for (const item of targets) {
    if (item.archivedAt) continue;
    store.updateBlock(item.id, { archivedAt: timestamp, archiveGroupId: groupId });
    const row = getRow(item.id);
    if (row) {
      getDb().prepare('UPDATE work_index SET archived_at = ?, storage_tier = ?, updated_at = ? WHERE block_id = ?')
        .run(timestamp, tierFor(timestamp, Number(row.ref_count_total) || 0, row.last_referenced_at, timestamp), timestamp, item.id);
    } else {
      try { indexBlock(store.getBlock(item.id)); } catch (_) {}
      getDb().prepare('UPDATE work_index SET archived_at = ?, storage_tier = ? WHERE block_id = ?')
        .run(timestamp, 'cold', item.id);
    }
    archivedIds.push(item.id);
  }
  return { groupId, blockIds: archivedIds, scope };
}

function restoreArchive(options = {}) {
  const db = getDb();
  const groupId = String(options.groupId || '');
  const blockId = String(options.blockId || '');
  let rows = [];
  if (groupId) {
    rows = db.prepare('SELECT id, archive_group_id FROM blocks WHERE archive_group_id = ?').all(groupId);
  } else if (blockId) {
    const block = store.getBlock(blockId);
    if (!block) throw Object.assign(new Error('block not found'), { status: 404 });
    if (block.archiveGroupId) {
      rows = db.prepare('SELECT id, archive_group_id FROM blocks WHERE archive_group_id = ?').all(block.archiveGroupId);
    } else if (block.archivedAt) {
      rows = [{ id: block.id, archive_group_id: null }];
    }
  }
  if (!rows.length) return { blockIds: [], groupId: groupId || null };
  const restored = [];
  const timestamp = now();
  for (const row of rows) {
    store.updateBlock(row.id, { archivedAt: null, archiveGroupId: null });
    db.prepare('UPDATE work_index SET archived_at = NULL, storage_tier = ?, updated_at = ? WHERE block_id = ?')
      .run('hot', timestamp, row.id);
    restored.push(row.id);
  }
  return { blockIds: restored, groupId: groupId || rows[0].archive_group_id || null };
}

// Recompute reference recency + hot/warm/cold tier for archived rows. The
// payload itself stays in SQLite; tiers are a usage hint for future cleanup.
function updateTiers() {
  const db = getDb();
  const rows = db.prepare('SELECT block_id, archived_at, ref_count_total, last_referenced_at FROM work_index').all();
  const timestamp = now();
  const countRefs = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(weight), 0) AS w FROM work_references WHERE target_block_id = ? AND created_at >= ?');
  const payloadBytes = db.prepare("SELECT LENGTH(CAST(process AS BLOB)) AS n FROM blocks WHERE id = ?");
  const del = db.prepare('DELETE FROM work_index WHERE block_id = ?');
  const upd = db.prepare('UPDATE work_index SET ref_count_recent = ?, ref_count_total = MAX(ref_count_total, ?), last_referenced_at = ?, payload_bytes = ?, storage_tier = ? WHERE block_id = ?');
  for (const row of rows) {
    const recent = countRefs.get(row.block_id, timestamp - RECENT_REF_WINDOW_MS);
    const totalRefs = Number(row.ref_count_total) || 0;
    const block = payloadBytes.get(row.block_id);
    if (!block) { try { del.run(row.block_id); } catch (_) {} continue; }
    const total = Math.max(totalRefs, Math.ceil(Number(recent.w) / 3));
    const tier = tierFor(row.archived_at, total, row.last_referenced_at, timestamp);
    upd.run(Number(recent.n) || 0, total, row.last_referenced_at, Number(block.n) || 0, tier, row.block_id);
  }
}

function backfill() {
  const db = getDb();
  let rows = [];
  try {
    rows = db.prepare(`SELECT b.id FROM blocks b LEFT JOIN work_index w ON w.block_id = b.id
      WHERE b.kind = 'task' AND b.status IN ('done','error','cancelled')
        AND (w.block_id IS NULL
          OR (b.summary_status = 'ready' AND (w.summary <> b.summary OR w.summary_tokens <> b.summary_tokens))
          OR w.facts <> b.summary_facts OR w.keywords <> b.summary_keywords
          OR w.reviewed <> b.reviewed OR w.review_count <> b.review_count
          OR w.knowledge_time = 0)
      ORDER BY b.updated_at DESC LIMIT 500`).all();
  } catch (_) { return 0; }
  let count = 0;
  for (const row of rows) {
    try { if (indexBlock(row.id)) count += 1; } catch (error) {
      console.error('work index backfill failed:', row.id, error?.message || error);
    }
  }
  return count;
}

module.exports = {
  EMBED_MODEL,
  EMBED_DIM,
  PAGE_CHARS,
  embed,
  titleOf,
  indexBlock,
  getRow,
  removeBlocks,
  recordReference,
  listWork,
  search,
  getWork,
  archiveBlocks,
  restoreArchive,
  updateTiers,
  backfill,
};
