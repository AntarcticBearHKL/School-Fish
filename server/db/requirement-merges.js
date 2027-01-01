'use strict';

// Requirement-level Pull Request records (the local equivalent of a PR) and
// their per-workspace contributions. A requirement merge is queued when every
// goal of the requirement is done. One requirement merge runs at a time per
// project:
//   1. workspace_merge: every contributing workspace Main Chain syncs its
//      workspace branch into each finished chain worktree, merges the chain
//      branch back into the workspace branch, then the chain worktree is
//      deleted (chat/block records stay).
//   2. main_merge: one Main Chain job merges every workspace branch into main.
//   3. workspace_sync: every workspace Main Chain syncs main back into its
//      workspace branch.
const { getDb, now, newId, parseArray } = require('./connection');
const branchNames = require('../branch-names');

function mergeFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    projectId: row.project_id || '',
    requirementId: row.requirement_id || '',
    requirementName: row.requirement_name || '',
    requirementTitle: row.requirement_title || '',
    status: row.status || 'pending',
    stage: row.stage || (row.status === 'pending' ? 'queued' : (row.status === 'done' ? 'done' : (row.status === 'error' ? 'error' : 'workspace_merge'))),
    error: row.error || '',
    mainRequestId: row.main_request_id || '',
    startedAt: row.started_at ? Number(row.started_at) : null,
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
    completedAt: row.completed_at ? Number(row.completed_at) : null,
  };
}

function workspaceFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    mergeId: row.merge_id || '',
    projectId: row.project_id || '',
    requirementId: row.requirement_id || '',
    workspaceId: row.workspace_id || '',
    workspaceTitle: row.workspace_title || '',
    status: row.status || 'pending',
    branches: parseArray(row.branches, []),
    chainIds: parseArray(row.chain_ids, []),
    requestId: row.request_id || '',
    taskBlockId: row.task_block_id || '',
    error: row.error || '',
    syncRequestId: row.sync_request_id || '',
    syncTaskBlockId: row.sync_task_block_id || '',
    syncStatus: row.sync_status || '',
    syncError: row.sync_error || '',
    claimedAt: row.claimed_at ? Number(row.claimed_at) : null,
    startedAt: row.started_at ? Number(row.started_at) : null,
    completedAt: row.completed_at ? Number(row.completed_at) : null,
    syncedAt: row.synced_at ? Number(row.synced_at) : null,
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
  };
}

const MERGE_SELECT = `SELECT m.*, substr(COALESCE(r.input, ''), 1, 300) AS requirement_title,
  COALESCE(r.name, '') AS requirement_name
  FROM requirement_merges m LEFT JOIN raw_requirements r ON r.id = m.requirement_id`;

function getRequirementMergeRow(requirementId) {
  return mergeFromRow(getDb().prepare(`${MERGE_SELECT} WHERE m.requirement_id = ?`).get(String(requirementId || '')));
}

function getRequirementMergeById(id) {
  const row = getDb().prepare(`${MERGE_SELECT} WHERE m.id = ?`).get(String(id || ''));
  const merge = mergeFromRow(row);
  if (merge) merge.workspaces = listWorkspacesForMerge(merge.id);
  return merge;
}

function listWorkspacesForMerge(mergeId) {
  return getDb().prepare(`SELECT w.*, c.title AS workspace_title
    FROM requirement_merge_workspaces w
    LEFT JOIN conversations c ON c.id = w.workspace_id
    WHERE w.merge_id = ?
    ORDER BY w.created_at ASC, w.rowid ASC`).all(String(mergeId || '')).map(workspaceFromRow);
}

function getRequirementMerge(requirementId) {
  const merge = getRequirementMergeRow(requirementId);
  if (!merge) return null;
  merge.workspaces = listWorkspacesForMerge(merge.id);
  return merge;
}

function listRequirementMergesForProject(projectId, options = {}) {
  const pid = String(projectId || '').trim();
  if (!pid) return [];
  const limit = Math.max(1, Math.min(100, Number(options.limit) || 30));
  const rows = getDb().prepare(`${MERGE_SELECT}
    WHERE m.project_id = ?
    ORDER BY CASE WHEN m.status = 'in_progress' THEN 0 WHEN m.status = 'pending' THEN 1 ELSE 2 END,
             CASE WHEN m.status = 'pending' THEN m.created_at ELSE 0 END ASC,
             CASE WHEN m.status = 'in_progress' THEN COALESCE(m.started_at, m.updated_at) ELSE m.updated_at END DESC,
             m.rowid DESC
    LIMIT ?`).all(pid, limit);
  return rows.map(row => {
    const merge = mergeFromRow(row);
    merge.workspaces = listWorkspacesForMerge(merge.id);
    return merge;
  });
}

function getActiveRequirementMerge(projectId) {
  const pid = String(projectId || '').trim();
  if (!pid) return null;
  const row = getDb().prepare(`${MERGE_SELECT}
    WHERE m.project_id = ? AND m.status = 'in_progress'
    ORDER BY COALESCE(m.started_at, m.created_at) ASC, m.rowid ASC LIMIT 1`).get(pid);
  const merge = mergeFromRow(row);
  if (merge) merge.workspaces = listWorkspacesForMerge(merge.id);
  return merge;
}

function takeNextRequirementMerge(projectId) {
  const pid = String(projectId || '').trim();
  if (!pid) return null;
  const row = getDb().prepare(`${MERGE_SELECT}
    WHERE m.project_id = ? AND m.status = 'pending'
    ORDER BY m.created_at ASC, m.rowid ASC LIMIT 1`).get(pid);
  if (!row) return null;
  const ts = now();
  const result = getDb().prepare(`UPDATE requirement_merges
    SET status = 'in_progress', stage = 'workspace_merge', error = '', started_at = COALESCE(started_at, ?), updated_at = ?
    WHERE id = ? AND status = 'pending'`).run(ts, ts, row.id);
  if (!Number(result.changes)) return null;
  return getRequirementMergeById(row.id);
}

function setRequirementMergeStage(id, stage, patch = {}) {
  const key = String(id || '').trim();
  if (!key) return null;
  const fields = ['stage = ?', 'updated_at = ?'];
  const values = [String(stage || ''), now()];
  if (patch.status !== undefined) { fields.push('status = ?'); values.push(String(patch.status)); }
  if (patch.error !== undefined) { fields.push('error = ?'); values.push(String(patch.error || '')); }
  if (patch.mainRequestId !== undefined) { fields.push('main_request_id = ?'); values.push(String(patch.mainRequestId || '')); }
  if (patch.startedAt !== undefined) { fields.push('started_at = ?'); values.push(patch.startedAt == null ? null : Number(patch.startedAt)); }
  if (patch.completedAt !== undefined) { fields.push('completed_at = ?'); values.push(patch.completedAt == null ? null : Number(patch.completedAt)); }
  values.push(key);
  getDb().prepare(`UPDATE requirement_merges SET ${fields.join(', ')} WHERE id = ?`).run(...values);
  return getRequirementMergeById(key);
}

function markRawDoneFromMerge(merge) {
  const db = getDb();
  const raw = db.prepare('SELECT * FROM raw_requirements WHERE id = ?').get(String(merge?.requirementId || ''));
  if (!raw) return null;
  if (raw.status === 'cancelled') return raw;
  if (raw.status === 'done') return raw;
  const ts = now();
  const note = String(raw.completion_note || '').trim() || 'All goals complete and requirement merged into main';
  db.prepare(`UPDATE raw_requirements SET status = 'done', completion_note = ?, completed_at = ?, updated_at = ? WHERE id = ?`)
    .run(note, ts, ts, raw.id);
  return db.prepare('SELECT * FROM raw_requirements WHERE id = ?').get(raw.id);
}

function completeRequirementMerge(id) {
  const key = String(id || '').trim();
  if (!key) return null;
  const ts = now();
  getDb().prepare(`UPDATE requirement_merges SET status = 'done', stage = 'done', error = '', completed_at = ?, updated_at = ?
    WHERE id = ?`).run(ts, ts, key);
  const row = getDb().prepare('SELECT * FROM requirement_merges WHERE id = ?').get(key);
  if (row) markRawDoneFromMerge({ requirementId: row.requirement_id });
  return getRequirementMergeById(key);
}

function failRequirementMerge(id, error) {
  const key = String(id || '').trim();
  if (!key) return null;
  getDb().prepare(`UPDATE requirement_merges SET status = 'error', stage = 'error', error = ?, updated_at = ? WHERE id = ?`)
    .run(String(error || 'Requirement merge failed'), now(), key);
  return getRequirementMergeById(key);
}

// Create the Pull Request record once every goal of the requirement is done.
// Idempotent: returns the existing merge (with workspace contributions).
function ensureRequirementMerge(requirementId) {
  const db = getDb();
  const rid = String(requirementId || '').trim();
  if (!rid) return null;
  const raw = db.prepare('SELECT * FROM raw_requirements WHERE id = ?').get(rid);
  if (!raw) return null;
  const existing = getRequirementMerge(rid);
  if (existing) return existing;
  const goalRows = db.prepare('SELECT * FROM goals WHERE raw_requirement_id = ? ORDER BY created_at ASC, rowid ASC').all(rid);
  if (!goalRows.length) return null;
  if (!goalRows.every(row => String(row.status || '') === 'done')) return null;
  const ts = now();
  const requirementName = String(raw.name || '').trim() || rid;

  const contributions = new Map();
  for (const row of goalRows) {
    const chainId = String(row.claimed_by_chain_id || '').trim();
    const chainBlock = chainId ? db.prepare('SELECT * FROM blocks WHERE id = ?').get(chainId) : null;
    let chainMeta = {};
    if (chainBlock) {
      try { chainMeta = JSON.parse(chainBlock.input_meta || '{}'); } catch (_) { chainMeta = {}; }
    }
    const workspaceId = String(
      (chainBlock ? chainBlock.conversation_id : '')
      || row.claimed_by_conversation_id
      || row.conversation_id
      || ''
    ).trim();
    if (!workspaceId) continue;
    const taskName = String(row.name || row.id || 'task').trim() || 'task';
    const branch = String(chainMeta.worktreeBranch || branchNames.requirementTaskBranch(requirementName, taskName)).trim();
    if (!branch) continue;
    let entry = contributions.get(workspaceId);
    if (!entry) {
      entry = { branches: new Set(), chainIds: new Set() };
      contributions.set(workspaceId, entry);
    }
    entry.branches.add(branch);
    if (chainId) entry.chainIds.add(chainId);
  }

  const mergeId = newId('rmg');
  db.prepare(`INSERT INTO requirement_merges
    (id, project_id, requirement_id, status, stage, error, main_request_id, started_at, created_at, updated_at, completed_at)
    VALUES (?, ?, ?, 'pending', 'queued', '', '', NULL, ?, ?, NULL)`).run(mergeId, raw.project_id, rid, ts, ts);

  if (!contributions.size) {
    db.prepare("UPDATE requirement_merges SET status = 'done', stage = 'done', completed_at = ?, updated_at = ? WHERE id = ?").run(ts, ts, mergeId);
    markRawDoneFromMerge({ requirementId: rid });
    return getRequirementMerge(rid);
  }

  const insertWs = db.prepare(`INSERT INTO requirement_merge_workspaces
    (id, merge_id, project_id, requirement_id, workspace_id, status, branches, chain_ids, request_id, task_block_id, error,
     sync_request_id, sync_task_block_id, sync_status, sync_error, claimed_at, started_at, completed_at, synced_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, '', '', '', '', '', '', '', NULL, NULL, NULL, NULL, ?, ?)`);
  for (const [workspaceId, entry] of contributions.entries()) {
    insertWs.run(
      newId('rmw'), mergeId, raw.project_id, rid, workspaceId,
      JSON.stringify([...entry.branches].filter(Boolean).sort()),
      JSON.stringify([...entry.chainIds].filter(Boolean)),
      ts, ts
    );
  }
  return getRequirementMerge(rid);
}

function updateRequirementMergeWorkspace(id, patch = {}) {
  const key = String(id || '').trim();
  if (!key) return null;
  const fields = [];
  const values = [];
  const set = (col, val) => { fields.push(`${col} = ?`); values.push(val); };
  if (patch.status !== undefined) set('status', String(patch.status));
  if (patch.branches !== undefined) set('branches', JSON.stringify(Array.isArray(patch.branches) ? patch.branches : []));
  if (patch.chainIds !== undefined) set('chain_ids', JSON.stringify(Array.isArray(patch.chainIds) ? patch.chainIds : []));
  if (patch.requestId !== undefined) set('request_id', String(patch.requestId || ''));
  if (patch.taskBlockId !== undefined) set('task_block_id', String(patch.taskBlockId || ''));
  if (patch.error !== undefined) set('error', String(patch.error || ''));
  if (patch.syncRequestId !== undefined) set('sync_request_id', String(patch.syncRequestId || ''));
  if (patch.syncTaskBlockId !== undefined) set('sync_task_block_id', String(patch.syncTaskBlockId || ''));
  if (patch.syncStatus !== undefined) set('sync_status', String(patch.syncStatus || ''));
  if (patch.syncError !== undefined) set('sync_error', String(patch.syncError || ''));
  if (patch.claimedAt !== undefined) set('claimed_at', patch.claimedAt == null ? null : Number(patch.claimedAt));
  if (patch.startedAt !== undefined) set('started_at', patch.startedAt == null ? null : Number(patch.startedAt));
  if (patch.completedAt !== undefined) set('completed_at', patch.completedAt == null ? null : Number(patch.completedAt));
  if (patch.syncedAt !== undefined) set('synced_at', patch.syncedAt == null ? null : Number(patch.syncedAt));
  set('updated_at', now());
  values.push(key);
  getDb().prepare(`UPDATE requirement_merge_workspaces SET ${fields.join(', ')} WHERE id = ?`).run(...values);
  return workspaceFromRow(getDb().prepare(`SELECT w.*, c.title AS workspace_title
    FROM requirement_merge_workspaces w LEFT JOIN conversations c ON c.id = w.workspace_id
    WHERE w.id = ?`).get(key));
}

function completeRequirementMergeWorkspace(id, input = {}) {
  const db = getDb();
  const current = db.prepare('SELECT * FROM requirement_merge_workspaces WHERE id = ?').get(String(id || '').trim());
  if (!current) return null;
  const status = ['done', 'skipped', 'error'].includes(String(input.status || '')) ? String(input.status) : 'done';
  const ts = now();
  db.prepare(`UPDATE requirement_merge_workspaces
    SET status = ?, error = ?, completed_at = ?, updated_at = ? WHERE id = ?`).run(
    status, String(input.error || ''), status === 'error' ? null : ts, ts, current.id
  );
  return {
    merge: getRequirementMerge(current.requirement_id),
    contribution: workspaceFromRow(db.prepare(`SELECT w.*, c.title AS workspace_title
      FROM requirement_merge_workspaces w LEFT JOIN conversations c ON c.id = w.workspace_id
      WHERE w.id = ?`).get(current.id)),
    requirementDone: false,
  };
}

function isRequirementMergeComplete(requirementId) {
  const row = getDb().prepare('SELECT status FROM requirement_merges WHERE requirement_id = ?').get(String(requirementId || ''));
  return String(row?.status || '') === 'done';
}

module.exports = {
  getRequirementMerge,
  getRequirementMergeById,
  listRequirementMergesForProject,
  getActiveRequirementMerge,
  takeNextRequirementMerge,
  setRequirementMergeStage,
  completeRequirementMerge,
  failRequirementMerge,
  ensureRequirementMerge,
  updateRequirementMergeWorkspace,
  completeRequirementMergeWorkspace,
  isRequirementMergeComplete,
};
