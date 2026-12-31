'use strict';

const zlib = require('node:zlib');
const { getDb, now, newId, str, parseObject } = require('./connection');

function gzipJson(value) {
  return zlib.gzipSync(Buffer.from(JSON.stringify(value ?? null), 'utf8'));
}
function gunzipJson(buffer) {
  if (buffer == null) return null;
  try {
    const data = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    return JSON.parse(zlib.gunzipSync(data).toString('utf8'));
  } catch (_) {
    try { return JSON.parse(Buffer.from(buffer).toString('utf8')); } catch (_) { return null; }
  }
}

function callFromRow(row, options = {}) {
  if (!row) return null;
  // Model request/response payloads are large gzipped blobs. UI and stats only
  // need metadata, so callers opt in to payload decompression explicitly.
  const includePayload = options.includePayload !== false;
  return {
    id: row.id,
    blockId: row.block_id,
    seq: row.seq,
    phase: row.phase || 'work',
    status: row.status,
    model: row.model,
    provider: row.provider,
    route: parseObject(row.route, {}),
    request: includePayload && row.request ? gunzipJson(row.request) : null,
    usage: row.usage ? parseObject(row.usage, {}) : null,
    responseMeta: includePayload && row.response_meta ? parseObject(row.response_meta, {}) : null,
    inputTokens: row.input_tokens,
    cacheHitTokens: row.cache_hit_tokens,
    outputTokens: row.output_tokens,
    reasoningTokens: row.reasoning_tokens,
    firstTokenMs: row.first_token_ms,
    durationMs: row.duration_ms,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    error: row.error || null,
  };
}

function getCall(id, options = {}) {
  return callFromRow(getDb().prepare('SELECT * FROM calls WHERE id = ?').get(id), options);
}

// Every call row gets the next global seq of its Block at insert time. Several
// loops of one Block may start requests concurrently, so caller-computed seqs would collide on UNIQUE(block_id, seq).
function createCall(blockId, _seq, data = {}) {
  const db = getDb();
  const cid = newId('call');
  const seq = Number(db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM calls WHERE block_id = ?').get(blockId).n) || 1;
  const startedAt = data.startedAt || now();
  db.prepare(`
    INSERT INTO calls (id, block_id, seq, phase, status, model, provider, route, request, started_at)
    VALUES (?, ?, ?, ?, 'running', ?, ?, ?, ?, ?)
  `).run(cid, blockId, seq, String(data.phase || 'work'), str(data.model), str(data.provider), JSON.stringify(data.route || {}), data.request ? gzipJson(data.request) : null, startedAt);
  return getCall(cid, { includePayload: false });
}

function updateCall(id, patch = {}) {
  const fields = [];
  const values = [];
  const set = (col, val) => { fields.push(`${col} = ?`); values.push(val); };
  if (patch.status !== undefined) set('status', patch.status);
  if (patch.usage !== undefined) set('usage', patch.usage == null ? null : JSON.stringify(patch.usage));
  if (patch.responseMeta !== undefined) set('response_meta', patch.responseMeta == null ? null : JSON.stringify(patch.responseMeta));
  if (patch.inputTokens !== undefined) set('input_tokens', Number(patch.inputTokens) || 0);
  if (patch.cacheHitTokens !== undefined) set('cache_hit_tokens', Number(patch.cacheHitTokens) || 0);
  if (patch.outputTokens !== undefined) set('output_tokens', Number(patch.outputTokens) || 0);
  if (patch.reasoningTokens !== undefined) set('reasoning_tokens', Number(patch.reasoningTokens) || 0);
  if (patch.firstTokenMs !== undefined) set('first_token_ms', patch.firstTokenMs == null ? null : Math.round(Number(patch.firstTokenMs) || 0));
  if (patch.durationMs !== undefined) set('duration_ms', Math.max(0, Math.round(Number(patch.durationMs) || 0)));
  if (patch.endedAt !== undefined) set('ended_at', patch.endedAt);
  if (patch.error !== undefined) set('error', patch.error == null ? null : String(patch.error));
  if (patch.route !== undefined) set('route', JSON.stringify(patch.route || {}));
  if (patch.model !== undefined) set('model', str(patch.model));
  if (patch.provider !== undefined) set('provider', str(patch.provider));
  if (!fields.length) return getCall(id, { includePayload: false });
  values.push(id);
  getDb().prepare(`UPDATE calls SET ${fields.join(', ')} WHERE id = ?`).run(...values);
  return getCall(id, { includePayload: false });
}

function listCalls(blockId, options = {}) {
  const phase = options && Object.prototype.hasOwnProperty.call(options, 'phase') ? options.phase : 'work';
  const includePayload = options.includePayload !== false;
  const rows = (phase === 'all' || phase === null)
    ? getDb().prepare('SELECT * FROM calls WHERE block_id = ? ORDER BY seq ASC').all(blockId)
    : getDb().prepare('SELECT * FROM calls WHERE block_id = ? AND phase = ? ORDER BY seq ASC').all(blockId, String(phase));
  return rows.map(row => callFromRow(row, { includePayload }));
}

function getLastCall(blockId, phase = 'work') {
  const row = getDb().prepare('SELECT * FROM calls WHERE block_id = ? AND phase = ? ORDER BY seq DESC LIMIT 1').get(String(blockId || ''), String(phase || 'work'));
  return callFromRow(row, { includePayload: true });
}

function countCalls(blockId, phase = 'work') {
  if (phase === 'all' || phase === null) {
    return Number(getDb().prepare('SELECT COUNT(*) AS n FROM calls WHERE block_id = ?').get(blockId).n) || 0;
  }
  return Number(getDb().prepare('SELECT COUNT(*) AS n FROM calls WHERE block_id = ? AND phase = ?').get(blockId, String(phase)).n) || 0;
}

function deleteCall(id) {
  return getDb().prepare('DELETE FROM calls WHERE id = ?').run(id).changes > 0;
}

function recomputeBlockStats(blockId, options = {}) {
  const blocks = require('./blocks');
  const providedProcess = Array.isArray(options?.process) ? options.process : null;
  let process = providedProcess;
  if (!process) {
    const block = blocks.getBlock(blockId);
    if (!block) return null;
    process = block.process || [];
  }
  // Stats only read token/duration columns; never gunzip the request blobs.
  const calls = listCalls(blockId, { phase: 'work', includePayload: false });
  const nowMs = now();
  let inputHit = 0, inputMiss = 0, outputTokens = 0, reasoningTokens = 0;
  let modelDurationMs = 0, firstTokenMsSum = 0, firstTokenRounds = 0;
  let contextTokens = 0;
  for (const call of calls) {
    inputHit += call.cacheHitTokens || 0;
    inputMiss += Math.max(0, (call.inputTokens || 0) - (call.cacheHitTokens || 0));
    outputTokens += call.outputTokens || 0;
    reasoningTokens += call.reasoningTokens || 0;
    // A running call has no duration_ms yet; count its elapsed time so live
    // running nodes keep growing. Completed calls use their recorded duration.
    const storedMs = Math.max(0, Number(call.durationMs) || 0);
    const callMs = call.status === 'running'
      ? Math.max(storedMs, Math.max(0, nowMs - (Number(call.startedAt) || nowMs)))
      : storedMs;
    modelDurationMs += callMs;
    const first = call.firstTokenMs == null ? 0 : Math.min(callMs, Math.max(0, Number(call.firstTokenMs) || 0));
    if (call.firstTokenMs != null) { firstTokenMsSum += first; firstTokenRounds += 1; }
    // Current context length is the latest completed request's full prompt
    // (input tokens) plus its response — never a sum across earlier rounds.
    const callTokens = (call.inputTokens || 0) + (call.outputTokens || 0);
    if (call.status === 'ok' && callTokens > 0) contextTokens = callTokens;
  }
  let toolCalls = 0, toolFailures = 0, toolDurationMs = 0;
  for (const item of process) {
    if (item && item.kind === 'tool_call') toolCalls += 1;
    if (item && item.kind === 'tool_result') {
      toolDurationMs += Math.max(0, Number(item.durationMs) || 0);
      if (item.ok === false) toolFailures += 1;
    }
  }
  // Work time is partitioned into first-token latency, model output text time
  // and tool call time; the three components always add up to total duration.
  const outputDurationMs = Math.max(0, modelDurationMs - firstTokenMsSum);
  const durationMs = firstTokenMsSum + outputDurationMs + toolDurationMs;
  const stats = {
    rounds: calls.length, inputHit, inputMiss, outputTokens, reasoningTokens,
    durationMs, modelDurationMs, outputDurationMs, toolDurationMs,
    firstTokenMsSum, firstTokenRounds, toolCalls, toolFailures, contextTokens,
  };
  getDb().prepare(`
    UPDATE blocks SET rounds = ?, input_hit = ?, input_miss = ?, output_tokens = ?, reasoning_tokens = ?,
      duration_ms = ?, model_duration_ms = ?, output_duration_ms = ?, tool_duration_ms = ?,
      first_token_ms_sum = ?, first_token_rounds = ?, tool_calls = ?, tool_failures = ?, context_tokens = ?
    WHERE id = ?
  `).run(stats.rounds, stats.inputHit, stats.inputMiss, stats.outputTokens, stats.reasoningTokens,
    stats.durationMs, stats.modelDurationMs, stats.outputDurationMs, stats.toolDurationMs,
    stats.firstTokenMsSum, stats.firstTokenRounds, stats.toolCalls, stats.toolFailures, stats.contextTokens, blockId);
  return stats;
}

function getChainStats(blockId) {
  const blocks = require('./blocks');
  const chain = blocks.getChain(blockId, { compact: true });
  const totals = {
    blocks: chain.length, rounds: 0, inputHit: 0, inputMiss: 0, outputTokens: 0, reasoningTokens: 0,
    durationMs: 0, modelDurationMs: 0, outputDurationMs: 0, toolDurationMs: 0,
    firstTokenMsSum: 0, firstTokenRounds: 0, toolCalls: 0, toolFailures: 0,
  };
  for (const b of chain) {
    const s = b.stats;
    totals.rounds += s.rounds; totals.inputHit += s.inputHit; totals.inputMiss += s.inputMiss;
    totals.outputTokens += s.outputTokens; totals.reasoningTokens += s.reasoningTokens;
    totals.durationMs += s.durationMs; totals.modelDurationMs += s.modelDurationMs || 0;
    totals.outputDurationMs += s.outputDurationMs || 0; totals.toolDurationMs += s.toolDurationMs || 0;
    totals.firstTokenMsSum += s.firstTokenMsSum;
    totals.firstTokenRounds += s.firstTokenRounds; totals.toolCalls += s.toolCalls; totals.toolFailures += s.toolFailures;
  }
  return totals;
}

module.exports = {
  gzipJson, gunzipJson, getCall, createCall, updateCall, listCalls, getLastCall, countCalls, deleteCall,
  recomputeBlockStats, getChainStats,
};
