'use strict';

// Requirement-level main merge targets. When every goal of a requirement is
// done, one requirement merge record is created with one contribution row for
// each workspace that worked on the requirement. Contributions are claimed one
// at a time under a project-wide lock (heartbeat + one active contribution),
// merged into main by the owning workspace Main Chain, and only after every
// contribution is done/skipped is the requirement itself marked done.
const { getDb, now, newId, parseArray } = require('./connection');
const branchNames = require('../branch-names');

const ACTIVE_WS_STATUSES = ['claimed', 'running'];
const TERMINAL_CONTRIBUTION = ['done', 'skipped', 'error'];

function mergeFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    projectId: row.project_id || '',
    requirementId: row.requirement_id || '',
    requirementTitle: row.requirement_title || '',
    status: row.status || 'pending',
    error: row.error || '',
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
    requestId: row.request_id || '',
    taskBlockId: row.task_block_id || '',
    error: row.error || '',
    claimedAt: row.claimed_at ? Number(row.claimed_at) : null,
    startedAt: row.started_at ? Number(row.started_at) : null,
    completedAt: row.completed_at ? Number(row.completed_at) : null,
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
  };
}

function getRequirementMergeRow(requirementId) {
  return mergeFromRow(getDb().prepare(`SELECT m.*, substr(COALESCE(r.input, ''), 1, 300) AS requirement_title
    FROM requirement_merges m LEFT JOIN raw_requirements r ON r.id = m.requirement_id
    WHERE m.requirement_id = ?`).get(String(requirementId || '')));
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
  const rows = getDb().prepare(`SELECT m.*, substr(COALESCE(r.input, ''), 1, 300) AS requirement_title
    FROM requirement_merges m LEFT JOIN raw_requirements r ON r.id = m.requirement_id
    WHERE m.project_id = ?
    ORDER BY CASE WHEN m.status IN ('pending','in_progress') THEN 0 ELSE 1 END,
             CASE WHEN m.status IN ('pending','in_progress') THEN m.created_at ELSE m.updated_at END DESC,
             m.rowid DESC
    LIMIT ?`).all(pid, limit);
  return rows.map(row => {
    const merge = mergeFromRow(row);
    merge.workspaces = listWorkspacesForMerge(merge.id);
    return merge;
  });
}

function branchesForGoal(goal) {
  if (!goal) return '';
  const requirementId = String(goal.rawRequirementId || '').trim();
  if (!requirementId) return branchNames.requirementBranch('requirement');
  let raw = null;
  try { raw = getDb().prepare('SELECT name FROM raw_requirements WHERE id = ?').get(requirementId); } catch (_) { raw = null; }
  return branchNames.requirementBranch(String(raw?.name || '').trim() || requirementId);
}

function isNonCodeGoal(goal) {
  // Design artifacts live in TMF data storage; Analyze Requirement is pure
  // planning. Neither contributes a git branch to the requirement merge.
  return !!(goal?.design || String(goal?.title || '') === 'Analyze Requirement');
}

function deriveWorkspaceBranches(requirementId, goals) {
  const map = new Map();
  for (const goal of goals) {
    if (isNonCodeGoal(goal)) continue;
    const ws = String(goal.testBundleWorkspaceId || goal.claimedByConversationId || goal.conversationId || '').trim();
    if (!ws) continue;
    if (!map.has(ws)) map.set(ws, new Set());
    map.get(ws).add(branchesForGoal(goal));
  }
  return map;
}

function goalFromRowMinimal(row) {
  return {
    id: row.id,
    title: row.title || '',
    rawRequirementId: row.raw_requirement_id || '',
    testBundle: row.test_bundle_id || '',
    testBundleWorkspaceId: row.test_bundle_workspace_id || '',
    claimedByConversationId: row.claimed_by_conversation_id || '',
    conversationId: row.conversation_id || '',
    status: row.status || 'open',
    design: !!row.design,
  };
}

function markRawDoneFromMerge(merge) {
  const db = getDb();
  const raw = db.prepare('SELECT * FROM raw_requirements WHERE id = ?').get(merge.requirementId);
  if (!raw) return null;
  if (raw.status === 'cancelled') return raw;
  if (raw.status === 'done') return raw;
  const ts = now();
  const note = String(raw.completion_note || '').trim() || 'All goals complete and requirement merged into main';
  db.prepare(`UPDATE raw_requirements SET status = 'done', completion_note = ?, completed_at = ?, updated_at = ? WHERE id = ?`)
    .run(note, ts, ts, raw.id);
  return db.prepare('SELECT * FROM raw_requirements WHERE id = ?').get(raw.id);
}

// Create the requirement merge target once all goals of the requirement are
// done. Idempotent: returns the existing merge (with workspaces) afterwards.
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
  const goals = goalRows.map(goalFromRowMinimal);
  const workspaceBranches = deriveWorkspaceBranches(rid, goals);
  const noCodeGoals = goals.length > 0 && goals.every(isNonCodeGoal);
  if (!noCodeGoals && !workspaceBranches.size && raw.conversation_id) {
    workspaceBranches.set(String(raw.conversation_id), new Set([branchNames.requirementBranch(String(raw.name || '').trim() || rid)]));
  }
  const ts = now();
  const mergeId = newId('rmg');
  db.prepare(`INSERT INTO requirement_merges
    (id, project_id, requirement_id, status, error, created_at, updated_at, completed_at)
    VALUES (?, ?, ?, 'pending', '', ?, ?, NULL)`).run(mergeId, raw.project_id, rid, ts, ts);
  const insertWs = db.prepare(`INSERT INTO requirement_merge_workspaces
    (id, merge_id, project_id, requirement_id, workspace_id, status, branches, request_id, task_block_id, error,
     claimed_at, started_at, completed_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 'pending', ?, '', '', '', NULL, NULL, NULL, ?, ?)`);
  for (const [workspaceId, set] of workspaceBranches.entries()) {
    const branches = [...set].filter(Boolean).sort();
    insertWs.run(newId('rmw'), mergeId, raw.project_id, rid, workspaceId, JSON.stringify(branches), ts, ts);
  }
  if (!workspaceBranches.size) {
    db.prepare("UPDATE requirement_merges SET status = 'done', completed_at = ?, updated_at = ? WHERE id = ?").run(ts, ts, mergeId);
    markRawDoneFromMerge({ requirementId: rid });
  }
  return getRequirementMerge(rid);
}

function claimRequirementMergeForWorkspace(workspaceId, projectId) {
  const db = getDb();
  const wid = String(workspaceId || '').trim();
  const pid = String(projectId || '').trim();
  if (!wid || !pid) return null;
  const active = db.prepare(`SELECT 1 AS x FROM requirement_merge_workspaces
    WHERE project_id = ? AND status IN ('claimed', 'running') LIMIT 1`).get(pid);
  if (active) return null;
  const row = db.prepare(`SELECT w.*, m.status AS merge_status
    FROM requirement_merge_workspaces w
    JOIN requirement_merges m ON m.id = w.merge_id
    WHERE w.workspace_id = ? AND w.project_id = ? AND w.status = 'pending'
      AND m.status IN ('pending', 'in_progress')
    ORDER BY m.created_at ASC, w.rowid ASC LIMIT 1`).get(wid, pid);
  if (!row) return null;
  const ts = now();
  const result = db.prepare(`UPDATE requirement_merge_workspaces
    SET status = 'claimed', claimed_at = ?, updated_at = ?
    WHERE id = ? AND status = 'pending'`).run(ts, ts, row.id);
  if (!Number(result.changes)) return null;
  db.prepare(`UPDATE requirement_merges SET status = 'in_progress', error = '', updated_at = ? WHERE id = ?`).run(ts, row.merge_id);
  const contribution = workspaceFromRow(db.prepare(`SELECT w.*, c.title AS workspace_title
    FROM requirement_merge_workspaces w LEFT JOIN conversations c ON c.id = w.workspace_id
    WHERE w.id = ?`).get(row.id));
  return { merge: getRequirementMergeRow(contribution.requirementId), contribution };
}

function updateRequirementMergeWorkspace(id, patch = {}) {
  const key = String(id || '').trim();
  if (!key) return null;
  const fields = [];
  const values = [];
  const set = (col, val) => { fields.push(`${col} = ?`); values.push(val); };
  if (patch.status !== undefined) set('status', String(patch.status));
  if (patch.branches !== undefined) set('branches', JSON.stringify(Array.isArray(patch.branches) ? patch.branches : []));
  if (patch.requestId !== undefined) set('request_id', String(patch.requestId || ''));
  if (patch.taskBlockId !== undefined) set('task_block_id', String(patch.taskBlockId || ''));
  if (patch.error !== undefined) set('error', String(patch.error || ''));
  if (patch.claimedAt !== undefined) set('claimed_at', patch.claimedAt == null ? null : Number(patch.claimedAt));
  if (patch.startedAt !== undefined) set('started_at', patch.startedAt == null ? null : Number(patch.startedAt));
  if (patch.completedAt !== undefined) set('completed_at', patch.completedAt == null ? null : Number(patch.completedAt));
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
  const mergeRow = db.prepare('SELECT * FROM requirement_merges WHERE id = ?').get(current.merge_id);
  if (!mergeRow) return null;
  if (status === 'error') {
    db.prepare(`UPDATE requirement_merges SET status = 'error', error = ?, updated_at = ? WHERE id = ?`).run(
      String(input.error || 'Workspace merge failed'), ts, mergeRow.id
    );
    return { merge: getRequirementMerge(current.requirement_id), requirementDone: false };
  }
  const remaining = db.prepare(`SELECT status FROM requirement_merge_workspaces WHERE merge_id = ?`).all(mergeRow.id);
  const failed = remaining.find(row => row.status === 'error');
  if (failed) {
    db.prepare(`UPDATE requirement_merges SET status = 'error', error = ?, updated_at = ? WHERE id = ?`).run(
      String(input.error || 'A workspace contribution failed'), ts, mergeRow.id
    );
    return { merge: getRequirementMerge(current.requirement_id), requirementDone: false };
  }
  const unfinished = remaining.filter(row => !['done', 'skipped'].includes(String(row.status || '')));
  if (unfinished.length) {
    db.prepare(`UPDATE requirement_merges SET status = 'in_progress', error = '', updated_at = ? WHERE id = ?`).run(ts, mergeRow.id);
    return { merge: getRequirementMerge(current.requirement_id), requirementDone: false };
  }
  db.prepare(`UPDATE requirement_merges SET status = 'done', error = '', completed_at = ?, updated_at = ? WHERE id = ?`).run(ts, ts, mergeRow.id);
  const freshMerge = mergeFromRow(db.prepare('SELECT * FROM requirement_merges WHERE id = ?').get(mergeRow.id));
  markRawDoneFromMerge(freshMerge);
  return { merge: getRequirementMerge(current.requirement_id), requirementDone: true };
}

function isRequirementMergeComplete(requirementId) {
  const row = getDb().prepare('SELECT status FROM requirement_merges WHERE requirement_id = ?').get(String(requirementId || ''));
  return String(row?.status || '') === 'done';
}

module.exports = {
  getRequirementMerge,
  listRequirementMergesForProject,
  ensureRequirementMerge,
  claimRequirementMergeForWorkspace,
  updateRequirementMergeWorkspace,
  completeRequirementMergeWorkspace,
  isRequirementMergeComplete,
};
