'use strict';

// Persistent Main Chain request queue. Every merge/publish/init request is
// stored as a request row first; the workspace Main Chain heartbeat dispatches
// pending requests one at a time as normal task Blocks.

const { getDb, now, newId, parseObject } = require('./connection');

function requestFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    projectId: row.project_id || '',
    workspaceId: row.workspace_id || '',
    workspaceTitle: row.workspace_title || '',
    requestType: row.request_type || '',
    status: row.status || 'pending',
    sourceId: row.source_id || '',
    sourceBranch: row.source_branch || '',
    sourceHead: row.source_head || '',
    targetBranch: row.target_branch || '',
    title: row.title || '',
    payload: parseObject(row.payload, {}),
    taskBlockId: row.task_block_id || '',
    error: row.error || '',
    result: row.result || '',
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
    startedAt: row.started_at ? Number(row.started_at) : null,
    endedAt: row.ended_at ? Number(row.ended_at) : null,
  };
}

function createRequest(input = {}) {
  const workspaceId = String(input.workspaceId || '').trim();
  if (!workspaceId) throw Object.assign(new Error('workspaceId is required'), { status: 400 });
  const ts = now();
  const id = newId('mcr');
  getDb().prepare(`INSERT INTO main_chain_requests
    (id, project_id, workspace_id, request_type, status, source_id, source_branch, source_head,
     target_branch, title, payload, task_block_id, error, result, created_at, updated_at, started_at, ended_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    id,
    String(input.projectId || ''),
    workspaceId,
    String(input.requestType || 'merge_chain'),
    String(input.status || 'pending'),
    String(input.sourceId || ''),
    String(input.sourceBranch || ''),
    String(input.sourceHead || ''),
    String(input.targetBranch || ''),
    String(input.title || ''),
    JSON.stringify(input.payload && typeof input.payload === 'object' ? input.payload : {}),
    String(input.taskBlockId || ''),
    String(input.error || ''),
    String(input.result || ''),
    ts,
    ts,
    null,
    null
  );
  return getRequest(id);
}

function getRequest(id) {
  const key = String(id || '').trim();
  if (!key) return null;
  return requestFromRow(getDb().prepare('SELECT * FROM main_chain_requests WHERE id = ?').get(key));
}

function listRequests(workspaceId, options = {}) {
  const cid = String(workspaceId || '').trim();
  if (!cid) return [];
  const where = ['workspace_id = ?'];
  const params = [cid];
  const status = String(options.status || '').trim();
  if (status) { where.push('status = ?'); params.push(status); }
  const type = String(options.requestType || '').trim();
  if (type) { where.push('request_type = ?'); params.push(type); }
  const limit = Math.max(1, Math.min(500, Number(options.limit) || 200));
  const sql = `SELECT * FROM main_chain_requests WHERE ${where.join(' AND ')} ORDER BY created_at ASC, rowid ASC LIMIT ?`;
  return getDb().prepare(sql).all(...params, limit).map(requestFromRow);
}

function latestRequestForSource(workspaceId, requestType, sourceId) {
  const cid = String(workspaceId || '').trim();
  if (!cid) return null;
  const row = getDb().prepare(`SELECT * FROM main_chain_requests
    WHERE workspace_id = ? AND request_type = ? AND source_id = ?
    ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(cid, String(requestType || ''), String(sourceId || ''));
  return requestFromRow(row);
}

function listRequestsBySource(projectId, requestType, sourceId) {
  const pid = String(projectId || '').trim();
  const type = String(requestType || '').trim();
  const sid = String(sourceId || '').trim();
  if (!type || !sid) return [];
  const where = ['request_type = ?', 'source_id = ?'];
  const params = [type, sid];
  if (pid) { where.unshift('project_id = ?'); params.unshift(pid); }
  return getDb().prepare(`SELECT * FROM main_chain_requests WHERE ${where.join(' AND ')} ORDER BY created_at ASC, rowid ASC`)
    .all(...params).map(requestFromRow);
}

function listOpenRequests(workspaceId, requestType = '') {
  const cid = String(workspaceId || '').trim();
  if (!cid) return [];
  const where = ["workspace_id = ?", "status IN ('pending','dispatched')"];
  const params = [cid];
  if (requestType) { where.push('request_type = ?'); params.push(String(requestType)); }
  return getDb().prepare(`SELECT * FROM main_chain_requests WHERE ${where.join(' AND ')} ORDER BY created_at ASC, rowid ASC`).all(...params).map(requestFromRow);
}

function hasOpenRequest(workspaceId, requestType, sourceId = '') {
  const cid = String(workspaceId || '').trim();
  if (!cid) return false;
  const params = [cid, String(requestType || '')];
  let sql = "SELECT 1 AS x FROM main_chain_requests WHERE workspace_id = ? AND request_type = ? AND status IN ('pending','dispatched')";
  if (sourceId !== '') { sql += ' AND source_id = ?'; params.push(String(sourceId)); }
  sql += ' LIMIT 1';
  return !!getDb().prepare(sql).get(...params);
}

function listProjectRequests(projectId, options = {}) {
  const pid = String(projectId || '').trim();
  if (!pid) return [];
  const limit = Math.max(1, Math.min(100, Number(options.limit) || 30));
  const rows = getDb().prepare(`
    SELECT r.*, c.title AS workspace_title
    FROM main_chain_requests r
    LEFT JOIN conversations c ON c.id = r.workspace_id
    WHERE r.project_id = ? AND r.request_type IN ('merge_chain', 'workspace_publish')
    ORDER BY
      CASE WHEN r.status IN ('pending', 'dispatched') THEN 0 ELSE 1 END,
      CASE WHEN r.status IN ('pending', 'dispatched') THEN r.created_at ELSE r.updated_at END DESC,
      r.rowid DESC
    LIMIT ?
  `).all(pid, limit);
  return rows.map(requestFromRow);
}

function updateRequest(id, patch = {}) {
  const key = String(id || '').trim();
  if (!key) return null;
  const fields = [];
  const values = [];
  const set = (col, val) => { fields.push(`${col} = ?`); values.push(val); };
  if (patch.status !== undefined) set('status', String(patch.status));
  if (patch.taskBlockId !== undefined) set('task_block_id', String(patch.taskBlockId || ''));
  if (patch.error !== undefined) set('error', String(patch.error || ''));
  if (patch.result !== undefined) set('result', String(patch.result || ''));
  if (patch.payload !== undefined) set('payload', JSON.stringify(patch.payload && typeof patch.payload === 'object' ? patch.payload : {}));
  if (patch.startedAt !== undefined) set('started_at', patch.startedAt == null ? null : Number(patch.startedAt));
  if (patch.endedAt !== undefined) set('ended_at', patch.endedAt == null ? null : Number(patch.endedAt));
  set('updated_at', now());
  values.push(key);
  getDb().prepare(`UPDATE main_chain_requests SET ${fields.join(', ')} WHERE id = ?`).run(...values);
  return getRequest(key);
}

module.exports = {
  createRequest,
  getRequest,
  listRequests,
  listProjectRequests,
  listRequestsBySource,
  latestRequestForSource,
  listOpenRequests,
  hasOpenRequest,
  updateRequest,
};
