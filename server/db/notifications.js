'use strict';

const { getDb, now, newId, clip } = require('./connection');

function parseArgs(value) {
  if (value && typeof value === 'object') return value;
  try {
    const parsed = JSON.parse(String(value ?? '{}'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (_) {
    return {};
  }
}

function notificationFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    type: row.type || 'approval',
    projectId: row.project_id || '',
    projectName: row.project_name || '',
    conversationId: row.conversation_id || '',
    conversationTitle: row.conversation_title || '',
    blockId: row.block_id || '',
    title: row.title || '',
    tool: row.tool || '',
    decision: row.decision || '',
    timeout: !!row.timeout,
    command: row.command || '',
    args: parseArgs(row.args),
    createdAt: Number(row.created_at) || 0,
  };
}

function createNotification(data = {}) {
  const db = getDb();
  const id = newId('ntf');
  const ts = Number(data.createdAt) || now();
  const args = data.args && typeof data.args === 'object' ? data.args : {};
  db.prepare(`
    INSERT INTO notifications (id, type, project_id, project_name, conversation_id, conversation_title, block_id, title, tool, decision, timeout, command, args, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    String(data.type || 'approval'),
    String(data.projectId || ''),
    clip(data.projectName || '', 160),
    String(data.conversationId || ''),
    clip(data.conversationTitle || '', 200),
    String(data.blockId || ''),
    clip(data.title || '', 200),
    clip(data.tool || '', 80),
    String(data.decision || ''),
    data.timeout ? 1 : 0,
    clip(data.command || '', 8000),
    JSON.stringify(args),
    ts
  );
  return getNotification(id);
}

function getNotification(id) {
  return notificationFromRow(getDb().prepare('SELECT * FROM notifications WHERE id = ?').get(String(id || '')));
}

function listNotifications({ limit = 200, type = '' } = {}) {
  const db = getDb();
  const max = Math.max(1, Math.min(1000, Number(limit) || 200));
  if (type) {
    return db.prepare('SELECT * FROM notifications WHERE type = ? ORDER BY created_at DESC, id DESC LIMIT ?')
      .all(String(type), max).map(notificationFromRow);
  }
  return db.prepare('SELECT * FROM notifications ORDER BY created_at DESC, id DESC LIMIT ?')
    .all(max).map(notificationFromRow);
}

module.exports = {
  createNotification,
  getNotification,
  listNotifications,
};
