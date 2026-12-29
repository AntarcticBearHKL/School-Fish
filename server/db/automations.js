'use strict';

const { getDb, now, newId, clip, parseObject } = require('./connection');

function automationFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name || '',
    enabled: !!row.enabled,
    scope: row.scope || 'global',
    metric: row.metric || 'blocks_error',
    operator: row.operator || '>=',
    threshold: Number(row.threshold) || 0,
    prompt: row.prompt || '',
    cooldownMinutes: Number(row.cooldown_minutes) || 0,
    lastTriggeredAt: row.last_triggered_at || null,
    triggerCount: Number(row.trigger_count) || 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function runFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    automationId: row.automation_id || '',
    automationName: row.automation_name || '',
    scope: row.scope || 'global',
    metric: row.metric || '',
    operator: row.operator || '',
    threshold: Number(row.threshold) || 0,
    metricValue: Number(row.metric_value) || 0,
    snapshot: parseObject(row.snapshot, {}),
    conversationId: row.conversation_id || '',
    blockId: row.block_id || '',
    status: row.status || 'triggered',
    error: row.error || '',
    createdAt: row.created_at,
  };
}

function listAutomations() {
  return getDb().prepare('SELECT * FROM automations ORDER BY created_at ASC').all().map(automationFromRow);
}

function getAutomation(id) {
  return automationFromRow(getDb().prepare('SELECT * FROM automations WHERE id = ?').get(String(id || '')));
}

function createAutomation(data = {}) {
  const db = getDb();
  const ts = now();
  const id = newId('auto');
  db.prepare(`
    INSERT INTO automations (id, name, enabled, scope, metric, operator, threshold, prompt, cooldown_minutes, trigger_count, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
  `).run(
    id,
    clip(data.name, 80),
    data.enabled === false ? 0 : 1,
    clip(data.scope, 80) || 'global',
    clip(data.metric, 60),
    clip(data.operator, 8),
    Number(data.threshold) || 0,
    String(data.prompt ?? ''),
    Math.max(0, Math.round(Number(data.cooldownMinutes) || 0)),
    ts,
    ts
  );
  return getAutomation(id);
}

function updateAutomation(id, patch = {}) {
  const current = getAutomation(id);
  if (!current) return null;
  const fields = [];
  const values = [];
  const set = (col, value) => { fields.push(`${col} = ?`); values.push(value); };
  if (patch.name !== undefined) set('name', clip(patch.name, 80));
  if (patch.enabled !== undefined) set('enabled', patch.enabled ? 1 : 0);
  if (patch.scope !== undefined) set('scope', clip(patch.scope, 80) || 'global');
  if (patch.metric !== undefined) set('metric', clip(patch.metric, 60));
  if (patch.operator !== undefined) set('operator', clip(patch.operator, 8));
  if (patch.threshold !== undefined) set('threshold', Number(patch.threshold) || 0);
  if (patch.prompt !== undefined) set('prompt', String(patch.prompt ?? ''));
  if (patch.cooldownMinutes !== undefined) set('cooldown_minutes', Math.max(0, Math.round(Number(patch.cooldownMinutes) || 0)));
  if (patch.lastTriggeredAt !== undefined) set('last_triggered_at', patch.lastTriggeredAt == null ? null : Number(patch.lastTriggeredAt));
  if (patch.triggerCount !== undefined) set('trigger_count', Math.max(0, Math.round(Number(patch.triggerCount) || 0)));
  set('updated_at', now());
  values.push(id);
  getDb().prepare(`UPDATE automations SET ${fields.join(', ')} WHERE id = ?`).run(...values);
  return getAutomation(id);
}

function deleteAutomation(id) {
  const db = getDb();
  const changed = db.prepare('DELETE FROM automations WHERE id = ?').run(String(id || '')).changes > 0;
  if (changed) db.prepare('DELETE FROM automation_runs WHERE automation_id = ?').run(String(id || ''));
  return changed;
}

function recordAutomationTrigger(id, ts) {
  getDb().prepare('UPDATE automations SET last_triggered_at = ?, trigger_count = trigger_count + 1, updated_at = ? WHERE id = ?').run(
    Number(ts) || now(), now(), String(id || '')
  );
  return getAutomation(id);
}

function createAutomationRun(data = {}) {
  const db = getDb();
  const id = newId('arun');
  const ts = Number(data.createdAt) || now();
  db.prepare(`
    INSERT INTO automation_runs (id, automation_id, automation_name, scope, metric, operator, threshold, metric_value, snapshot, conversation_id, block_id, status, error, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    String(data.automationId || ''),
    clip(data.automationName, 120),
    clip(data.scope, 80) || 'global',
    clip(data.metric, 60),
    clip(data.operator, 8),
    Number(data.threshold) || 0,
    Number(data.metricValue) || 0,
    JSON.stringify(data.snapshot && typeof data.snapshot === 'object' ? data.snapshot : {}),
    String(data.conversationId || ''),
    String(data.blockId || ''),
    String(data.status || 'triggered'),
    String(data.error || ''),
    ts
  );
  return runFromRow(db.prepare('SELECT * FROM automation_runs WHERE id = ?').get(id));
}

function listAutomationRuns(options = {}) {
  const db = getDb();
  const limit = Math.max(1, Math.min(200, Number(options.limit) || 50));
  const automationId = String(options.automationId || '').trim();
  const rows = automationId
    ? db.prepare('SELECT * FROM automation_runs WHERE automation_id = ? ORDER BY created_at DESC LIMIT ?').all(automationId, limit)
    : db.prepare('SELECT * FROM automation_runs ORDER BY created_at DESC LIMIT ?').all(limit);
  return rows.map(runFromRow);
}

function countAutomationRunsSince(since) {
  return Number(getDb().prepare('SELECT COUNT(*) AS n FROM automation_runs WHERE created_at >= ?').get(Number(since) || 0).n) || 0;
}

module.exports = {
  listAutomations,
  getAutomation,
  createAutomation,
  updateAutomation,
  deleteAutomation,
  recordAutomationTrigger,
  createAutomationRun,
  listAutomationRuns,
  countAutomationRunsSince,
};
