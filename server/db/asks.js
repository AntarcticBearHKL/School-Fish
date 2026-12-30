'use strict';

// Persisted Ask (提问) records for a Block. Each row is one successful LLM
// extraction over the Block's complete local context: the questions, the
// answer, and the model/token/duration metadata. Together with summary,
// facts, keywords and result it forms the Block's five-layer long-term data.
const { getDb, now, newId, parseArray } = require('./connection');

function normalizeQuestions(list) {
  return (Array.isArray(list) ? list : [list])
    .map(item => String(item ?? '').trim())
    .filter(Boolean)
    .slice(0, 50);
}

function askFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    blockId: row.block_id,
    projectId: row.project_id || '',
    prompt: row.prompt || '',
    questions: normalizeQuestions(parseArray(row.questions, [])),
    output: row.output || '',
    error: row.error || null,
    model: row.model || '',
    inputTokens: Number(row.input_tokens) || 0,
    outputTokens: Number(row.output_tokens) || 0,
    durationMs: Number(row.duration_ms) || 0,
    customPrompt: !!row.custom_prompt,
    createdAt: Number(row.created_at) || 0,
  };
}

function getBlockAsk(id) {
  if (!id) return null;
  return askFromRow(getDb().prepare('SELECT * FROM block_asks WHERE id = ?').get(String(id)));
}

function listBlockAsks(blockId, options = {}) {
  const id = String(blockId || '').trim();
  if (!id) return [];
  const limit = Math.max(1, Math.min(200, Number(options.limit) || 50));
  return getDb()
    .prepare('SELECT * FROM block_asks WHERE block_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?')
    .all(id, limit)
    .map(askFromRow);
}

function saveBlockAsk(input = {}) {
  const blockId = String(input.blockId || '').trim();
  if (!blockId) throw Object.assign(new Error('blockId is required'), { status: 400 });
  const output = String(input.output ?? '').trim();
  if (!output) throw Object.assign(new Error('output is required'), { status: 400 });
  const id = newId('ask');
  const createdAt = Number(input.createdAt) || now();
  const questions = normalizeQuestions(input.questions);
  const record = {
    block_id: blockId,
    project_id: String(input.projectId || ''),
    prompt: String(input.prompt || ''),
    questions: JSON.stringify(questions),
    output,
    error: input.error == null ? null : String(input.error),
    model: String(input.model || ''),
    input_tokens: Math.max(0, Number(input.inputTokens) || 0),
    output_tokens: Math.max(0, Number(input.outputTokens) || 0),
    duration_ms: Math.max(0, Number(input.durationMs) || 0),
    custom_prompt: input.customPrompt ? 1 : 0,
    created_at: createdAt,
  };
  getDb().prepare(`INSERT INTO block_asks (
      id, block_id, project_id, prompt, questions, output, error, model,
      input_tokens, output_tokens, duration_ms, custom_prompt, created_at
    ) VALUES (
      :id, :block_id, :project_id, :prompt, :questions, :output, :error, :model,
      :input_tokens, :output_tokens, :duration_ms, :custom_prompt, :created_at
    )`).run({ id, ...record });
  return getBlockAsk(id);
}

module.exports = { askFromRow, getBlockAsk, listBlockAsks, saveBlockAsk };
