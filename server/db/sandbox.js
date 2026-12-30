'use strict';

// Sandbox policies (one row per chain) and the background audit stream.
const { getDb, now } = require('./connection');

const NETWORK_MODES = ['none', 'lan', 'internet'];
const DEFAULT_NETWORK_MODE = 'internet';

function normalizeNetworkMode(value, { strict = false } = {}) {
  const mode = String(value || '').trim().toLowerCase();
  if (NETWORK_MODES.includes(mode)) return mode;
  if (strict) throw Object.assign(new Error('networkMode must be one of: none, lan, internet'), { status: 400 });
  return DEFAULT_NETWORK_MODE;
}

function parseStringArray(raw) {
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed.map(value => String(value || '').trim()).filter(Boolean) : [];
  } catch (_) { return []; }
}

function policyFromRow(row) {
  if (!row) return null;
  return {
    chainId: row.chain_id,
    conversationId: row.conversation_id || '',
    projectId: row.project_id || '',
    networkMode: normalizeNetworkMode(row.network_mode),
    readonlyPaths: parseStringArray(row.readonly_paths),
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
  };
}

function defaultPolicy(chainId, meta = {}) {
  return {
    chainId: String(chainId || ''),
    conversationId: String(meta.conversationId || ''),
    projectId: String(meta.projectId || ''),
    networkMode: DEFAULT_NETWORK_MODE,
    readonlyPaths: [],
    createdAt: 0,
    updatedAt: 0,
    isDefault: true,
  };
}

function getSandboxPolicy(chainId) {
  const id = String(chainId || '').trim();
  if (!id) return null;
  const db = getDb();
  const row = db.prepare('SELECT * FROM sandbox_chains WHERE chain_id = ?').get(id);
  return policyFromRow(row);
}

function ensureSandboxPolicy(chainId, meta = {}) {
  const id = String(chainId || '').trim();
  if (!id) throw Object.assign(new Error('chainId is required'), { status: 400 });
  const db = getDb();
  const ts = now();
  const existing = db.prepare('SELECT * FROM sandbox_chains WHERE chain_id = ?').get(id);
  if (existing) {
    const conversationId = existing.conversation_id || String(meta.conversationId || '');
    const projectId = existing.project_id || String(meta.projectId || '');
    if (conversationId !== existing.conversation_id || projectId !== existing.project_id) {
      db.prepare('UPDATE sandbox_chains SET conversation_id = ?, project_id = ?, updated_at = ? WHERE chain_id = ?')
        .run(conversationId, projectId, ts, id);
    }
    return getSandboxPolicy(id);
  }
  db.prepare(`INSERT INTO sandbox_chains (chain_id, conversation_id, project_id, network_mode, readonly_paths, created_at, updated_at)
    VALUES (?, ?, ?, ?, '[]', ?, ?)`).run(
    id,
    String(meta.conversationId || ''),
    String(meta.projectId || ''),
    DEFAULT_NETWORK_MODE,
    ts,
    ts
  );
  return getSandboxPolicy(id);
}

function getOrCreateSandboxPolicy(chainId, meta = {}) {
  return getSandboxPolicy(chainId) || ensureSandboxPolicy(chainId, meta);
}

function setSandboxNetworkMode(chainId, networkMode, meta = {}) {
  const mode = normalizeNetworkMode(networkMode, { strict: true });
  ensureSandboxPolicy(chainId, meta);
  const db = getDb();
  db.prepare('UPDATE sandbox_chains SET network_mode = ?, updated_at = ? WHERE chain_id = ?').run(mode, now(), String(chainId));
  return getSandboxPolicy(chainId);
}

function setSandboxReadonlyPaths(chainId, paths, meta = {}) {
  ensureSandboxPolicy(chainId, meta);
  const unique = [];
  const seen = new Set();
  for (const raw of Array.isArray(paths) ? paths : []) {
    const value = String(raw || '').trim();
    if (!value) continue;
    const key = process.platform === 'win32' ? value.toLowerCase() : value;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(value);
  }
  const db = getDb();
  db.prepare('UPDATE sandbox_chains SET readonly_paths = ?, updated_at = ? WHERE chain_id = ?')
    .run(JSON.stringify(unique), now(), String(chainId));
  return getSandboxPolicy(chainId);
}

function listSandboxPolicies({ conversationId = '', projectId = '' } = {}) {
  const db = getDb();
  const where = [];
  const params = [];
  if (conversationId) { where.push('conversation_id = ?'); params.push(String(conversationId)); }
  if (projectId) { where.push('project_id = ?'); params.push(String(projectId)); }
  const sql = `SELECT * FROM sandbox_chains${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY updated_at DESC`;
  return db.prepare(sql).all(...params).map(policyFromRow);
}

function deleteSandboxPolicies(chainIds) {
  const ids = (Array.isArray(chainIds) ? chainIds : []).map(String).filter(Boolean);
  if (!ids.length) return 0;
  const db = getDb();
  const stmt = db.prepare('DELETE FROM sandbox_chains WHERE chain_id = ?');
  let removed = 0;
  for (const id of ids) {
    try { removed += Number(stmt.run(id).changes) || 0; } catch (_) {}
  }
  return removed;
}

function addSandboxEvent(event = {}) {
  try {
    const db = getDb();
    const id = `sbe_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    db.prepare(`INSERT INTO sandbox_events (id, ts, chain_id, conversation_id, project_id, block_id, type, severity, source, data)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id,
      Number(event.ts) || now(),
      String(event.chainId || ''),
      String(event.conversationId || ''),
      String(event.projectId || ''),
      String(event.blockId || ''),
      String(event.type || 'event'),
      String(event.severity || 'info'),
      String(event.source || 'host'),
      JSON.stringify(event.data && typeof event.data === 'object' ? event.data : {})
    );
    return id;
  } catch (_) {
    return '';
  }
}

function listSandboxEvents({ chainId = '', blockId = '', type = '', limit = 100 } = {}) {
  const db = getDb();
  const where = [];
  const params = [];
  if (chainId) { where.push('chain_id = ?'); params.push(String(chainId)); }
  if (blockId) { where.push('block_id = ?'); params.push(String(blockId)); }
  if (type) { where.push('type = ?'); params.push(String(type)); }
  const max = Math.max(1, Math.min(500, Number(limit) || 100));
  const rows = db.prepare(`SELECT * FROM sandbox_events${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY ts DESC LIMIT ?`)
    .all(...params, max);
  return rows.map(row => {
    let data = {};
    try { data = JSON.parse(row.data || '{}'); } catch (_) {}
    return {
      id: row.id,
      ts: Number(row.ts) || 0,
      chainId: row.chain_id || '',
      conversationId: row.conversation_id || '',
      projectId: row.project_id || '',
      blockId: row.block_id || '',
      type: row.type || '',
      severity: row.severity || 'info',
      source: row.source || 'host',
      data,
    };
  });
}

module.exports = {
  NETWORK_MODES,
  DEFAULT_NETWORK_MODE,
  normalizeNetworkMode,
  getSandboxPolicy,
  ensureSandboxPolicy,
  getOrCreateSandboxPolicy,
  setSandboxNetworkMode,
  setSandboxReadonlyPaths,
  listSandboxPolicies,
  deleteSandboxPolicies,
  addSandboxEvent,
  listSandboxEvents,
};
