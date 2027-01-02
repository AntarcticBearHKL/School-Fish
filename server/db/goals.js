'use strict';

// Immediate goal layer: raw user requirements -> decoupled goals on the goal
// board -> parallel tasks linked to goals. The goal loop keeps running while
// pending raw requirements or unfinished goals exist.
const { getDb, now, newId, parseArray, clip } = require('./connection');
const mainChainRequests = require('./main-chain-requests');
const requirementMerges = require('./requirement-merges');
const names = require('../names');

const RAW_STATUSES = ['pending', 'planned', 'doing', 'done', 'cancelled'];
const GOAL_STATUSES = ['open', 'doing', 'done', 'blocked', 'cancelled'];
const OPEN_GOAL_STATUSES = ['open', 'doing', 'blocked'];

function normalizeTestBundle(value) {
  return clip(String(value || '').replace(/\s+/g, ' ').trim(), 120);
}

function maybeUnlockTestBundle(bundle) {
  if (!bundle || !bundle.testBundle) return;
  const db = getDb();
  const active = db.prepare(`SELECT 1 AS x FROM goals
    WHERE project_id = ? AND raw_requirement_id = ? AND test_bundle_id = ?
      AND status IN ('doing', 'done') LIMIT 1`).get(
    String(bundle.projectId || ''), String(bundle.rawRequirementId || ''), String(bundle.testBundle || '')
  );
  if (active) return;
  db.prepare(`UPDATE goals SET test_bundle_workspace_id = ''
    WHERE project_id = ? AND raw_requirement_id = ? AND test_bundle_id = ?`).run(
    String(bundle.projectId || ''), String(bundle.rawRequirementId || ''), String(bundle.testBundle || '')
  );
}

function rawFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name || '',
    projectId: row.project_id || '',
    conversationId: row.conversation_id || '',
    sourceBlockId: row.source_block_id || '',
    input: row.input || '',
    status: row.status || 'pending',
    completionNote: row.completion_note || '',
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
    processedAt: row.processed_at ? Number(row.processed_at) : null,
    completedAt: row.completed_at ? Number(row.completed_at) : null,
  };
}

function goalFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name || '',
    projectId: row.project_id || '',
    conversationId: row.conversation_id || '',
    rawRequirementId: row.raw_requirement_id || '',
    parentGoalId: row.parent_goal_id || '',
    title: row.title || '',
    description: row.description || '',
    status: row.status || 'open',
    priority: Number(row.priority) || 0,
    progress: Math.max(0, Math.min(100, Number(row.progress) || 0)),
    progressNote: row.progress_note || '',
    dependsOn: parseArray(row.depends_on, []).map(String).filter(Boolean),
    sourceBlockId: row.source_block_id || '',
    testBundle: row.test_bundle_id || '',
    testBundleWorkspaceId: row.test_bundle_workspace_id || '',
    design: !!row.design,
    claimedByChainId: row.claimed_by_chain_id || '',
    claimedByConversationId: row.claimed_by_conversation_id || '',
    claimedByBlockId: row.claimed_by_block_id || '',
    claimedAt: row.claimed_at ? Number(row.claimed_at) : null,
    leaseExpiresAt: row.lease_expires_at ? Number(row.lease_expires_at) : null,
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
    completedAt: row.completed_at ? Number(row.completed_at) : null,
  };
}

/* ---------------- raw requirements ---------------- */

function createRawRequirement(input = {}) {
  const projectId = String(input.projectId || '').trim();
  const conversationId = String(input.conversationId || '').trim();
  const text = String(input.input || '').trim();
  if (!projectId) throw Object.assign(new Error('projectId is required'), { status: 400 });
  if (!text) throw Object.assign(new Error('input is required'), { status: 400 });
  const id = newId('raw');
  const ts = now();
  const explicitName = String(input.name || '').trim();
  const name = explicitName && /^[a-z0-9-]+$/i.test(explicitName) && !names.projectNameTaken(projectId, explicitName)
    ? explicitName
    : names.uniqueRequirementName(projectId);
  getDb().prepare(`INSERT INTO raw_requirements
      (id, name, project_id, conversation_id, source_block_id, input, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`).run(
    id, name, projectId, conversationId, String(input.sourceBlockId || ''), clip(text, 20000), ts, ts
  );
  // Every requirement immediately gets one open "Analyze Requirement" goal under it so
  // any chain can claim it and decompose the requirement into more goals.
  createGoal({
    projectId,
    conversationId,
    rawRequirementId: id,
    title: 'Analyze Requirement',
    description: 'Read this raw requirement, split it into the smallest independently testable functional goals, mark which goals must be tested together with testBundle, and add them with add_goals. If the requirement needs UI or frontend design, call design_create with a self-contained HTML design and then call design_review to let the user review it in the blocking design browser tab; apply the returned feedback with design_update and call design_review again until the user closes the tab. Then add the implementation goals and complete this goal with complete_goal.',
    sourceBlockId: String(input.sourceBlockId || ''),
  });
  return getRawRequirement(id);
}

function getRawRequirement(id) {
  return rawFromRow(getDb().prepare('SELECT * FROM raw_requirements WHERE id = ?').get(String(id || '')));
}

function listRawRequirements(options = {}) {
  const db = getDb();
  const projectId = String(options.projectId || '').trim();
  const conversationId = String(options.conversationId || '').trim();
  const statuses = Array.isArray(options.statuses) ? options.statuses.filter(status => RAW_STATUSES.includes(status)) : [];
  const limit = Math.max(1, Math.min(500, Number(options.limit) || 100));
  const where = [];
  const params = [];
  if (projectId) { where.push('project_id = ?'); params.push(projectId); }
  if (conversationId) { where.push('conversation_id = ?'); params.push(conversationId); }
  if (statuses.length) { where.push(`status IN (${statuses.map(() => '?').join(',')})`); params.push(...statuses); }
  const sql = `SELECT * FROM raw_requirements${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at ASC, rowid ASC LIMIT ?`;
  return db.prepare(sql).all(...params, limit).map(rawFromRow);
}

function updateRawRequirement(id, patch = {}, options = {}) {
  const current = getRawRequirement(id);
  if (!current) return null;
  let status = patch.status && RAW_STATUSES.includes(patch.status) ? patch.status : current.status;
  if (status === 'done' && current.status !== 'done' && options.allowDone !== true) {
    const goalRows = getDb().prepare('SELECT status FROM goals WHERE raw_requirement_id = ?').all(current.id);
    const allGoalsDone = goalRows.length > 0 && goalRows.every(row => String(row.status || '') === 'done');
    let mergeRow = null;
    try {
      mergeRow = getDb().prepare('SELECT status FROM requirement_merges WHERE requirement_id = ?').get(current.id) || null;
      if (allGoalsDone && !mergeRow) {
        const ensured = require('./requirement-merges').ensureRequirementMerge(current.id);
        mergeRow = ensured ? { status: ensured.status } : null;
      }
    } catch (_) { mergeRow = mergeRow || null; }
    const allowed = allGoalsDone && mergeRow && mergeRow.status === 'done';
    if (!allowed) status = current.status === 'cancelled' ? 'cancelled' : 'doing';
  }
  const ts = now();
  const processedAt = status !== 'pending'
    ? (patch.processedAt ?? current.processedAt ?? ts)
    : (patch.processedAt !== undefined ? patch.processedAt : current.processedAt);
  const completionNote = patch.completionNote !== undefined
    ? clip(String(patch.completionNote || '').trim(), 4000)
    : current.completionNote;
  const terminal = status === 'done' || status === 'cancelled';
  const completedAt = terminal
    ? (patch.completedAt ?? ((current.status === status && current.completedAt) ? current.completedAt : ts))
    : null;
  getDb().prepare('UPDATE raw_requirements SET status = ?, completion_note = ?, source_block_id = ?, processed_at = ?, completed_at = ?, updated_at = ? WHERE id = ?').run(
    status,
    completionNote,
    patch.sourceBlockId !== undefined ? String(patch.sourceBlockId || '') : current.sourceBlockId,
    processedAt,
    completedAt,
    ts,
    current.id
  );
  return getRawRequirement(current.id);
}

function markRawRequirementPlanned(id, sourceBlockId = '') {
  const current = getRawRequirement(id);
  if (!current) return null;
  if (current.status !== 'pending') return current;
  return updateRawRequirement(id, { status: 'planned', sourceBlockId: sourceBlockId || current.sourceBlockId });
}

// A requirement is done only after all its goals are done AND its requirement
// merge target has merged every assigned workspace's requirement branches into
// main. Adding a new goal to a done requirement reopens it until done again.
function syncRequirementStatus(rawRequirementId) {
  const raw = getRawRequirement(rawRequirementId);
  if (!raw) return null;
  const rows = getDb().prepare('SELECT status FROM goals WHERE raw_requirement_id = ?').all(raw.id);
  if (!rows.length) return raw;
  const allDone = rows.every(row => String(row.status || '') === 'done');
  if (allDone) {
    if (raw.status === 'done') return raw;
    let merge = null;
    try { merge = require('./requirement-merges').ensureRequirementMerge(raw.id); } catch (error) {
      console.error(`requirement merge target creation failed for ${raw.id}:`, error?.message || error);
    }
    if (merge && merge.status === 'done') {
      return updateRawRequirement(raw.id, {
        status: 'done',
        completionNote: raw.completionNote || `All ${rows.length} goals under this requirement are complete`,
      }, { allowDone: true });
    }
    if (raw.status === 'cancelled') return raw;
    if (raw.status !== 'doing') return updateRawRequirement(raw.id, { status: 'doing' });
    return raw;
  }
  if (raw.status === 'cancelled') return raw;
  // A goal was reopened (or not all goals are done): any existing main merge
  // target is stale and must be discarded so the Main Chain cannot merge an
  // incomplete requirement into main.
  try { getDb().prepare('DELETE FROM requirement_merges WHERE requirement_id = ?').run(raw.id); } catch (_) {}
  if (raw.status !== 'doing') {
    return updateRawRequirement(raw.id, { status: 'doing' });
  }
  return raw;
}

/* ---------------- goals ---------------- */

function createGoal(input = {}) {
  const projectId = String(input.projectId || '').trim();
  const conversationId = String(input.conversationId || '').trim();
  const title = clip(String(input.title || '').replace(/\s+/g, ' ').trim(), 200);
  if (!projectId) throw Object.assign(new Error('projectId is required'), { status: 400 });
  if (!title) throw Object.assign(new Error('goal title is required'), { status: 400 });
  const description = clip(String(input.description || '').trim(), 4000);
  const rawRequirementId = String(input.rawRequirementId || '').trim();
  const raw = rawRequirementId ? getRawRequirement(rawRequirementId) : null;
  if (raw && raw.projectId !== projectId) throw Object.assign(new Error('raw requirement not found in project'), { status: 404 });
  const dependsOn = Array.isArray(input.dependsOn)
    ? [...new Set(input.dependsOn.map(item => String(item || '').trim()).filter(Boolean))]
    : [];
  const status = GOAL_STATUSES.includes(String(input.status || '')) ? String(input.status) : 'open';
  const progress = status === 'done' ? 100 : Math.max(0, Math.min(100, Number(input.progress) || 0));
  const progressNote = clip(String(input.progressNote || '').trim(), 2000);
  const testBundle = normalizeTestBundle(input.testBundle !== undefined ? input.testBundle : input.testBundleId);
  const id = newId('goal');
  const ts = now();
  const explicitName = String(input.name || '').trim();
  const name = explicitName && /^[a-z0-9-]+$/i.test(explicitName) && !names.projectNameTaken(projectId, explicitName)
    ? explicitName
    : names.uniqueGoalName(projectId);
  getDb().prepare(`INSERT INTO goals
      (id, name, project_id, conversation_id, raw_requirement_id, parent_goal_id, title, description, status, priority, progress, progress_note, depends_on, source_block_id, test_bundle_id, test_bundle_workspace_id, design, created_at, updated_at, completed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    id, name, projectId, conversationId, raw ? raw.id : '', String(input.parentGoalId || ''), title, description,
    status, Number(input.priority) || 0, progress, progressNote, JSON.stringify(dependsOn), String(input.sourceBlockId || ''),
    testBundle, '', 0, ts, ts, status === 'done' ? ts : null
  );
  if (rawRequirementId) {
    // Adding a goal to a requirement invalidates any prior main merge target;
    // a new merge target is created only after the new goal (and all others)
    // are complete.
    try { getDb().prepare('DELETE FROM requirement_merges WHERE requirement_id = ?').run(rawRequirementId); } catch (_) {}
    try { syncRequirementStatus(rawRequirementId); } catch (_) {}
  }
  return getGoal(id);
}

function getGoal(id) {
  return goalFromRow(getDb().prepare('SELECT * FROM goals WHERE id = ?').get(String(id || '')));
}

function updateGoal(id, patch = {}) {
  const current = getGoal(id);
  if (!current) return null;
  let status = patch.status && GOAL_STATUSES.includes(String(patch.status)) ? String(patch.status) : current.status;
  let progress = patch.progress !== undefined ? Math.max(0, Math.min(100, Number(patch.progress) || 0)) : current.progress;
  if (status === 'done') progress = 100;
  else if (patch.progress !== undefined && progress >= 100 && !patch.status) status = 'done';
  const progressNote = patch.progressNote !== undefined ? clip(String(patch.progressNote || '').trim(), 2000) : current.progressNote;
  const title = patch.title !== undefined ? (clip(String(patch.title || '').replace(/\s+/g, ' ').trim(), 200) || current.title) : current.title;
  const description = patch.description !== undefined ? clip(String(patch.description || '').trim(), 4000) : current.description;
  const dependsOn = patch.dependsOn !== undefined
    ? [...new Set((Array.isArray(patch.dependsOn) ? patch.dependsOn : []).map(item => String(item || '').trim()).filter(Boolean))]
    : current.dependsOn;
  const priority = patch.priority !== undefined ? Number(patch.priority) || 0 : current.priority;
  const ts = now();
  const completedAt = status === 'done' ? (current.completedAt || ts) : null;
  const clearClaim = status === 'open';
  const nextRawRequirementId = patch.rawRequirementId !== undefined
    ? String(patch.rawRequirementId || '')
    : current.rawRequirementId;
  const nextTestBundle = patch.testBundle !== undefined ? normalizeTestBundle(patch.testBundle) : current.testBundle;
  let nextBundleWorkspaceId = current.testBundleWorkspaceId;
  const bundleChanged = nextTestBundle !== current.testBundle || nextRawRequirementId !== current.rawRequirementId;
  if (bundleChanged) {
    nextBundleWorkspaceId = '';
    if (nextTestBundle) {
      const lockRow = getDb().prepare(`SELECT test_bundle_workspace_id FROM goals
        WHERE project_id = ? AND raw_requirement_id = ? AND test_bundle_id = ? AND id != ? AND test_bundle_workspace_id != ''
        LIMIT 1`).get(current.projectId, nextRawRequirementId, nextTestBundle, current.id);
      nextBundleWorkspaceId = lockRow?.test_bundle_workspace_id || '';
      if (!nextBundleWorkspaceId && (status === 'doing' || status === 'done')) {
        nextBundleWorkspaceId = current.claimedByConversationId || '';
      }
    }
  }
  getDb().prepare(`UPDATE goals SET
      title = ?, description = ?, status = ?, priority = ?, progress = ?, progress_note = ?, depends_on = ?, parent_goal_id = ?, raw_requirement_id = ?, test_bundle_id = ?, test_bundle_workspace_id = ?, completed_at = ?, updated_at = ?${clearClaim ? ", claimed_by_chain_id = '', claimed_by_conversation_id = '', claimed_by_block_id = '', claimed_at = NULL, lease_expires_at = NULL" : ''}
    WHERE id = ?`).run(
    title, description, status, priority, progress, progressNote, JSON.stringify(dependsOn),
    patch.parentGoalId !== undefined ? String(patch.parentGoalId || '') : current.parentGoalId,
    nextRawRequirementId, nextTestBundle, nextBundleWorkspaceId,
    completedAt, ts, current.id
  );
  const updated = getGoal(current.id);
  if (updated?.rawRequirementId) {
    try { syncRequirementStatus(updated.rawRequirementId); } catch (_) {}
  }
  if (bundleChanged && current.testBundle) {
    maybeUnlockTestBundle({
      projectId: current.projectId,
      rawRequirementId: current.rawRequirementId,
      testBundle: current.testBundle,
    });
  }
  if (clearClaim && updated?.testBundle) maybeUnlockTestBundle(updated);
  if (nextRawRequirementId !== current.rawRequirementId && current.rawRequirementId) {
    try { syncRequirementStatus(current.rawRequirementId); } catch (_) {}
  }
  return getGoal(current.id);
}

/* ---------------- claim / release / complete ---------------- */

const DEFAULT_CLAIM_LEASE_MS = 30 * 60 * 1000;

function unresolvedDependencies(goal) {
  const deps = Array.isArray(goal?.dependsOn) ? goal.dependsOn.filter(Boolean) : [];
  if (!deps.length) return [];
  const rows = getDb().prepare(`SELECT id, title, status FROM goals WHERE id IN (${deps.map(() => '?').join(',')})`).all(...deps);
  const byId = new Map(rows.map(row => [row.id, row]));
  const missing = [];
  for (const id of deps) {
    const dep = byId.get(id);
    if (!dep || dep.status !== 'done') {
      missing.push({ id, title: dep?.title || 'Unknown goal', status: dep?.status || 'missing' });
    }
  }
  return missing;
}

function goalDependenciesReady(goalOrId) {
  const goal = typeof goalOrId === 'string' ? getGoal(goalOrId) : goalOrId;
  if (!goal) return false;
  if (goal.status === 'done') return true;
  return unresolvedDependencies(goal).length === 0;
}

function claimGoal(goalId, input = {}) {
  const current = getGoal(goalId);
  if (!current) throw Object.assign(new Error('goal not found'), { status: 404 });
  const chainId = String(input.chainId || '').trim();
  const conversationId = String(input.conversationId || '').trim();
  const blockId = String(input.blockId || '').trim();
  if (!chainId) throw new Error('chainId is required to claim a goal');
  if (current.status === 'done') throw new Error('Goal is already done and cannot be claimed');
  if (current.status === 'cancelled' || current.status === 'blocked') {
    throw new Error(`Goal is in status ${current.status} and cannot be claimed`);
  }
  const missingDeps = unresolvedDependencies(current);
  if (missingDeps.length) {
    const detail = missingDeps.map(dep => `${dep.title} (${dep.id}, ${dep.status})`).join(', ');
    throw new Error(`Goal is blocked by unfinished dependencies: ${detail}`);
  }
  if (current.status === 'doing' && current.claimedByChainId && current.claimedByChainId !== chainId) {
    throw new Error(`Goal is already claimed by another chain (${current.claimedByChainId})`);
  }
  if (current.testBundle) {
    const lockedWorkspaceId = current.testBundleWorkspaceId;
    if (lockedWorkspaceId && lockedWorkspaceId !== conversationId) {
      const lockedRow = lockedWorkspaceId
        ? getDb().prepare('SELECT title FROM conversations WHERE id = ?').get(lockedWorkspaceId)
        : null;
      const lockedName = lockedRow?.title || lockedWorkspaceId;
      throw new Error(`Goal is in test bundle "${current.testBundle}", which is locked to ${lockedName}; only chains in that workspace may claim it`);
    }
    if (!lockedWorkspaceId && conversationId) {
      getDb().prepare(`UPDATE goals SET test_bundle_workspace_id = ?
        WHERE project_id = ? AND raw_requirement_id = ? AND test_bundle_id = ?`).run(
        conversationId, current.projectId, current.rawRequirementId, current.testBundle
      );
    }
  }
  const ts = now();
  const leaseMs = Math.max(60000, Number(input.leaseMs) || DEFAULT_CLAIM_LEASE_MS);
  getDb().prepare(`UPDATE goals SET
      status = 'doing',
      claimed_by_chain_id = ?,
      claimed_by_conversation_id = ?,
      claimed_by_block_id = ?,
      claimed_at = COALESCE(claimed_at, ?),
      lease_expires_at = ?,
      updated_at = ?
    WHERE id = ? AND status IN ('open', 'doing')`).run(
    chainId,
    conversationId || current.claimedByConversationId || current.conversationId || '',
    blockId || current.claimedByBlockId || '',
    ts,
    ts + leaseMs,
    ts,
    current.id
  );
  return getGoal(current.id);
}

function releaseGoal(goalId, input = {}) {
  const current = getGoal(goalId);
  if (!current) throw Object.assign(new Error('goal not found'), { status: 404 });
  if (current.status === 'done') throw new Error('Goal is already done and cannot be released');
  const chainId = String(input.chainId || '').trim();
  if (current.status === 'doing' && current.claimedByChainId && chainId && current.claimedByChainId !== chainId) {
    throw new Error(`Goal does not belong to the current chain (claimed by chain: ${current.claimedByChainId})`);
  }
  const ts = now();
  getDb().prepare(`UPDATE goals SET
      status = 'open', claimed_by_chain_id = '', claimed_by_conversation_id = '', claimed_by_block_id = '',
      claimed_at = NULL, lease_expires_at = NULL, updated_at = ?
    WHERE id = ?`).run(ts, current.id);
  const released = getGoal(current.id);
  if (released?.testBundle) maybeUnlockTestBundle(released);
  return getGoal(current.id);
}

function completeGoal(goalId, input = {}) {
  const current = getGoal(goalId);
  if (!current) throw Object.assign(new Error('goal not found'), { status: 404 });
  if (current.status === 'done') return current;
  const chainId = String(input.chainId || '').trim();
  if (current.status === 'doing' && current.claimedByChainId && chainId && current.claimedByChainId !== chainId) {
    throw new Error(`Goal is claimed by another chain (${current.claimedByChainId}) and cannot be completed by the current chain`);
  }
  const ts = now();
  const progressNote = input.note !== undefined
    ? clip(String(input.note || '').trim(), 2000)
    : current.progressNote;
  const conversationId = String(input.conversationId || '').trim();
  const blockId = String(input.blockId || '').trim();
  getDb().prepare(`UPDATE goals SET
      status = 'done', progress = 100, progress_note = ?, completed_at = ?, updated_at = ?,
      claimed_by_chain_id = CASE WHEN claimed_by_chain_id = '' THEN ? ELSE claimed_by_chain_id END,
      claimed_by_conversation_id = CASE WHEN claimed_by_conversation_id = '' THEN ? ELSE claimed_by_conversation_id END,
      claimed_by_block_id = CASE WHEN claimed_by_block_id = '' THEN ? ELSE claimed_by_block_id END,
      claimed_at = COALESCE(claimed_at, ?),
      lease_expires_at = NULL
    WHERE id = ?`).run(
    progressNote, ts, ts, chainId, conversationId, blockId, ts, current.id
  );
  if (current.rawRequirementId) {
    try { syncRequirementStatus(current.rawRequirementId); } catch (_) {}
  }
  return getGoal(current.id);
}

function releaseExpiredGoalClaims(nowTs = now()) {
  const db = getDb();
  const rows = db.prepare(`SELECT * FROM goals g WHERE status = 'doing'
    AND lease_expires_at IS NOT NULL AND lease_expires_at > 0 AND lease_expires_at < ?`)
    .all(Number(nowTs) || now());
  if (!rows.length) return [];
  const ts = now();
  const released = [];
  for (const row of rows) {
    db.prepare(`UPDATE goals SET status = 'open', claimed_by_chain_id = '', claimed_by_conversation_id = '',
        claimed_by_block_id = '', claimed_at = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ?`).run(ts, row.id);
    const goal = getGoal(row.id);
    if (goal) {
      if (goal.testBundle) maybeUnlockTestBundle(goal);
      const fresh = getGoal(row.id);
      if (fresh) released.push(fresh);
    }
  }
  return released;
}

function extendChainGoalLeases(chainId, leaseMs = DEFAULT_CLAIM_LEASE_MS, nowTs = now()) {
  const cid = String(chainId || '').trim();
  if (!cid) return 0;
  const ts = Number(nowTs) || now();
  const result = getDb().prepare("UPDATE goals SET lease_expires_at = ?, updated_at = ? WHERE status = 'doing' AND claimed_by_chain_id = ?")
    .run(ts + Math.max(60000, Number(leaseMs) || DEFAULT_CLAIM_LEASE_MS), ts, cid);
  return Number(result.changes) || 0;
}

function listProjectChains(projectId) {
  const rows = getDb().prepare(`
    SELECT b.id AS chain_id, b.conversation_id, b.input_meta AS agent_meta,
           c.project_id, c.title AS conversation_title, c.created_at AS conversation_created_at
    FROM blocks b JOIN conversations c ON c.id = b.conversation_id
    WHERE c.project_id = ? AND b.kind = 'agent' AND (b.parent_block_id IS NULL OR b.parent_block_id = '')
    ORDER BY c.created_at ASC, b.seq ASC
  `).all(String(projectId || ''));
  const chains = [];
  for (const row of rows) {
    let meta = {};
    try {
      const parsed = JSON.parse(row.agent_meta || '{}');
      if (parsed && typeof parsed === 'object') meta = parsed;
    } catch (_) { meta = {}; }
    if (meta.mainChain === true || meta.workspaceMain === true) continue;
    chains.push({
      chainId: row.chain_id,
      conversationId: row.conversation_id,
      projectId: row.project_id,
      conversationTitle: row.conversation_title || '',
      agentId: String(meta.agentId || ''),
      agentName: String(meta.agentName || meta.agentId || 'Agent'),
      chainName: String(meta.chainName || ''),
      worktreeId: String(meta.worktreeId || ''),
      worktreeBranch: String(meta.worktreeBranch || ''),
      chainStatus: String(meta.chainStatus || 'active'),
    });
  }
  return chains;
}

function projectOpenWork(projectId) {
  const pid = String(projectId || '').trim();
  if (!pid) return { openGoals: 0, doingGoals: 0, blockedGoals: 0, openRequirements: 0, hasWork: false };
  const db = getDb();
  const openGoals = Number(db.prepare("SELECT COUNT(*) AS n FROM goals WHERE project_id = ? AND status = 'open'").get(pid).n) || 0;
  const doingGoals = Number(db.prepare("SELECT COUNT(*) AS n FROM goals WHERE project_id = ? AND status = 'doing'").get(pid).n) || 0;
  const blockedGoals = Number(db.prepare("SELECT COUNT(*) AS n FROM goals WHERE project_id = ? AND status = 'blocked'").get(pid).n) || 0;
  const openRequirements = Number(db.prepare("SELECT COUNT(*) AS n FROM raw_requirements WHERE project_id = ? AND status NOT IN ('done','cancelled')").get(pid).n) || 0;
  return { openGoals, doingGoals, blockedGoals, openRequirements, hasWork: openGoals > 0 || doingGoals > 0 || openRequirements > 0 };
}

function listGoals(options = {}) {
  const db = getDb();
  const projectId = String(options.projectId || '').trim();
  const conversationId = String(options.conversationId || '').trim();
  const statuses = Array.isArray(options.statuses) ? options.statuses.filter(status => GOAL_STATUSES.includes(status)) : [];
  const limit = Math.max(1, Math.min(1000, Number(options.limit) || 300));
  const where = [];
  const params = [];
  if (projectId) { where.push('project_id = ?'); params.push(projectId); }
  if (conversationId) { where.push('conversation_id = ?'); params.push(conversationId); }
  if (statuses.length) { where.push(`status IN (${statuses.map(() => '?').join(',')})`); params.push(...statuses); }
  const sql = `SELECT * FROM goals${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at ASC, rowid ASC LIMIT ?`;
  return db.prepare(sql).all(...params, limit).map(goalFromRow);
}

/* ---------------- goal <-> task links ---------------- */

function linkGoalTask(input = {}) {
  const goalId = String(input.goalId || '').trim();
  const blockId = String(input.blockId || '').trim();
  if (!goalId || !blockId) return null;
  const goal = getGoal(goalId);
  if (!goal) return null;
  const ts = now();
  getDb().prepare(`INSERT INTO goal_tasks (goal_id, block_id, conversation_id, project_id, title, order_index, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(goal_id, block_id) DO UPDATE SET title=excluded.title, order_index=excluded.order_index, updated_at=excluded.updated_at`).run(
    goalId, blockId, String(input.conversationId || goal.conversationId || ''),
    String(input.projectId || goal.projectId || ''), clip(String(input.title || ''), 160),
    Number(input.orderIndex) || 0, ts, ts
  );
  if (goal.status === 'open') updateGoal(goalId, { status: 'doing' });
  return { goalId, blockId };
}

function listGoalTasks(goalId) {
  const rows = getDb().prepare(`SELECT gt.*, b.status AS block_status, b.summary AS block_summary, b.error AS block_error
    FROM goal_tasks gt LEFT JOIN blocks b ON b.id = gt.block_id
    WHERE gt.goal_id = ? ORDER BY gt.order_index ASC, gt.id ASC`).all(String(goalId || ''));
  return rows.map(row => ({
    id: row.id,
    goalId: row.goal_id,
    blockId: row.block_id,
    conversationId: row.conversation_id || '',
    projectId: row.project_id || '',
    title: row.title || '',
    orderIndex: Number(row.order_index) || 0,
    blockStatus: row.block_status || 'deleted',
    blockSummary: row.block_summary || '',
    blockError: row.block_error || null,
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
  }));
}

function decorateGoal(goal, extra = {}) {
  if (!goal) return null;
  return { ...goal, tasks: listGoalTasks(goal.id), ...extra };
}

// Board UI decoration: batch-load lightweight task rows for the whole project
// in one query. The Goal Board only needs each task's status/title, never the
// potentially huge block summary or error text.
function lightweightGoalTasksForProject(projectId) {
  const pid = String(projectId || '').trim();
  const byGoal = new Map();
  if (!pid) return byGoal;
  const rows = getDb().prepare(`
    SELECT gt.goal_id, gt.id, gt.block_id, gt.title, gt.order_index, gt.created_at, gt.updated_at,
           b.status AS block_status
    FROM goal_tasks gt
    LEFT JOIN blocks b ON b.id = gt.block_id
    WHERE gt.project_id = ?
    ORDER BY gt.order_index ASC, gt.id ASC
  `).all(pid);
  for (const row of rows) {
    const goalId = String(row.goal_id || '');
    if (!goalId) continue;
    let list = byGoal.get(goalId);
    if (!list) {
      list = [];
      byGoal.set(goalId, list);
    }
    list.push({
      id: row.id,
      goalId,
      blockId: row.block_id || '',
      title: row.title || '',
      orderIndex: Number(row.order_index) || 0,
      blockStatus: row.block_status || 'deleted',
      createdAt: Number(row.created_at) || 0,
      updatedAt: Number(row.updated_at) || 0,
    });
  }
  return byGoal;
}

function decorateBoardGoals(projectId, goals) {
  const tasksByGoal = lightweightGoalTasksForProject(projectId);
  return (Array.isArray(goals) ? goals : []).map(goal => ({
    ...goal,
    tasks: tasksByGoal.get(goal.id) || [],
  }));
}

/* ---------------- requirement reports ---------------- */

function reportFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    projectId: row.project_id || '',
    conversationId: row.conversation_id || '',
    requirementId: row.requirement_id || '',
    blockId: row.block_id || '',
    title: row.title || '',
    content: row.content || '',
    createdAt: Number(row.created_at) || 0,
  };
}

function createRequirementReport(input = {}) {
  const projectId = String(input.projectId || '').trim();
  const title = clip(String(input.title || '').replace(/\s+/g, ' ').trim(), 240);
  const content = clip(String(input.content || '').trim(), 100000);
  if (!projectId) throw Object.assign(new Error('projectId is required'), { status: 400 });
  if (!title) throw Object.assign(new Error('report title is required'), { status: 400 });
  if (!content) throw Object.assign(new Error('report content is required'), { status: 400 });
  const id = newId('rep');
  const ts = now();
  getDb().prepare(`INSERT INTO requirement_reports
      (id, project_id, conversation_id, requirement_id, block_id, title, content, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
    id, projectId, String(input.conversationId || ''), String(input.requirementId || ''),
    String(input.blockId || ''), title, content, ts
  );
  return getRequirementReport(id);
}

function getRequirementReport(id) {
  return reportFromRow(getDb().prepare('SELECT * FROM requirement_reports WHERE id = ?').get(String(id || '')));
}

function listRequirementReports(options = {}) {
  const db = getDb();
  const projectId = String(options.projectId || '').trim();
  const conversationId = String(options.conversationId || '').trim();
  const requirementId = String(options.requirementId || '').trim();
  const limit = Math.max(1, Math.min(500, Number(options.limit) || 100));
  const where = [];
  const params = [];
  if (projectId) { where.push('project_id = ?'); params.push(projectId); }
  if (conversationId) { where.push('conversation_id = ?'); params.push(conversationId); }
  if (requirementId) { where.push('requirement_id = ?'); params.push(requirementId); }
  const sql = `SELECT * FROM requirement_reports${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, rowid DESC LIMIT ?`;
  return db.prepare(sql).all(...params, limit).map(reportFromRow);
}

function decorateRawRequirement(raw, goals, reports) {
  if (!raw) return null;
  const linkedGoals = goals.filter(goal => goal.rawRequirementId === raw.id);
  const doneGoalCount = linkedGoals.filter(goal => goal.status === 'done').length;
  const cancelledGoalCount = linkedGoals.filter(goal => goal.status === 'cancelled').length;
  const progress = raw.status === 'done'
    ? 100
    : (linkedGoals.length
      ? Math.round(linkedGoals.reduce((sum, goal) => sum + (goal.status === 'done' ? 100 : Number(goal.progress) || 0), 0) / linkedGoals.length)
      : 0);
  return {
    ...raw,
    goalCount: linkedGoals.length,
    doneGoalCount,
    cancelledGoalCount,
    progress,
    goals: linkedGoals.map(goal => ({
      id: goal.id, title: goal.title, status: goal.status, progress: goal.progress, progressNote: goal.progressNote,
      testBundle: goal.testBundle, testBundleWorkspaceId: goal.testBundleWorkspaceId,
      design: !!goal.design, dependsOn: goal.dependsOn,
    })),
    reports: reports.filter(report => report.requirementId === raw.id),
  };
}

function boardForConversation(conversationId, projectId = '') {
  const cid = String(conversationId || '').trim();
  const pid = String(projectId || '').trim();
  const rawBase = listRawRequirements({ projectId: pid || undefined, conversationId: cid, limit: 200 });
  const goals = listGoals({ projectId: pid || undefined, conversationId: cid, limit: 300 }).map(goal => decorateGoal(goal));
  const reports = listRequirementReports({ projectId: pid || undefined, conversationId: cid, limit: 200 });
  const rawRequirements = rawBase.map(raw => decorateRawRequirement(raw, goals, reports));
  return { conversationId: cid, projectId: pid, rawRequirements, goals, reports };
}

function isArchivedRaw(raw) {
  const status = String(raw?.status || '');
  return status === 'done' || status === 'cancelled';
}

function rawCompletionTime(raw) {
  return Number(raw?.completedAt || raw?.updatedAt || raw?.processedAt || raw?.createdAt || 0);
}

function splitRawRequirements(allRaws) {
  const active = [];
  const archived = [];
  for (const raw of Array.isArray(allRaws) ? allRaws : []) {
    if (isArchivedRaw(raw)) archived.push(raw);
    else active.push(raw);
  }
  archived.sort((a, b) => (
    rawCompletionTime(b) - rawCompletionTime(a)
    || (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0)
    || String(b.id || '').localeCompare(String(a.id || ''))
  ));
  return { active, archived };
}

function conversationsForBoard(items, rawList = [], goalList = [], reportList = []) {
  const convIds = new Set();
  for (const item of [...items, ...rawList, ...goalList, ...reportList]) {
    if (!item) continue;
    if (item.conversationId) convIds.add(item.conversationId);
    if (item.claimedByConversationId) convIds.add(item.claimedByConversationId);
    if (item.workspaceId) convIds.add(item.workspaceId);
  }
  const conversations = {};
  const db = getDb();
  for (const id of convIds) {
    const row = db.prepare('SELECT id, title, status FROM conversations WHERE id = ?').get(id);
    if (row) conversations[id] = { id: row.id, title: row.title || '', status: row.status || '' };
  }
  return conversations;
}

function clampArchivedLimit(value, fallback = 12) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(100, Math.floor(n)));
}

function boardForProject(projectId, options = {}) {
  const pid = String(projectId || '').trim();
  const archivedLimit = clampArchivedLimit(options.archivedLimit, 12);
  const archivedOffset = Math.max(0, Number(options.archivedOffset) || 0);
  const allRaws = listRawRequirements({ projectId: pid, limit: 5000 });
  const { active, archived } = splitRawRequirements(allRaws);
  const allGoals = listGoals({ projectId: pid, limit: 2000 }).map(goal => decorateGoal(goal));
  const reports = listRequirementReports({ projectId: pid, limit: 1000 });

  const activeIds = new Set(active.map(raw => raw.id));
  const activeGoals = allGoals.filter(goal => (
    activeIds.has(goal.rawRequirementId)
    || (!goal.rawRequirementId && goal.status !== 'done' && goal.status !== 'cancelled')
  ));
  // Flat goals list: only unfinished goals across the whole project.
  const unfinishedGoals = allGoals.filter(goal => goal.status !== 'done' && goal.status !== 'cancelled');

  const archivedTotal = archived.length;
  const archivedSlice = archived.slice(archivedOffset, archivedOffset + archivedLimit);
  const rawRequirements = active.map(raw => decorateRawRequirement(raw, allGoals, reports));
  const archivedRequirements = archivedSlice.map(raw => decorateRawRequirement(raw, allGoals, reports));
  const conversations = conversationsForBoard(active, archivedRequirements, [...unfinishedGoals, ...activeGoals], reports);

  return {
    projectId: pid,
    rawRequirements,
    activeGoals,
    goals: unfinishedGoals,
    archivedRequirements,
    archivedTotal,
    archivedOffset,
    archivedLimit,
    archivedHasMore: archivedOffset + archivedSlice.length < archivedTotal,
    reports,
    conversations,
  };
}

function sortRequirementsNewestFirst(rawList) {
  return (Array.isArray(rawList) ? rawList : []).slice().sort((a, b) => (
    (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0)
    || String(b.id || '').localeCompare(String(a.id || ''))
  ));
}

function requirementTitleOf(raw) {
  return String(raw?.input || '').replace(/\s+/g, ' ').trim().slice(0, 60);
}

function attachLinkedGoals(raw, allGoals, reports) {
  return {
    ...decorateRawRequirement(raw, allGoals, reports),
    linkedGoals: allGoals.filter(goal => goal.rawRequirementId === raw.id),
  };
}

// Unified Goal Board payload used by the UI: requirements (active and completed
// together) are sorted newest first and paged; merge requests are exposed in
// their own section. The LLM-facing boardForProject keeps its full active list.
function goalViewBoardForProject(projectId, options = {}) {
  const pid = String(projectId || '').trim();
  const limit = Math.max(1, Math.min(100, Number(options.requirementsLimit ?? options.limit) || 12));
  const offset = Math.max(0, Number(options.requirementsOffset ?? options.offset) || 0);
  const allRaws = sortRequirementsNewestFirst(listRawRequirements({ projectId: pid, limit: 5000 }));
  const total = allRaws.length;
  const slice = allRaws.slice(offset, offset + limit);
  const allGoals = decorateBoardGoals(pid, listGoals({ projectId: pid, limit: 2000 }));
  const reports = listRequirementReports({ projectId: pid, limit: 1000 });
  const requirements = slice.map(raw => attachLinkedGoals(raw, allGoals, reports));
  const loadedIds = new Set(requirements.map(raw => raw.id));
  const activeIds = new Set(requirements.filter(raw => !isArchivedRaw(raw)).map(raw => raw.id));
  const activeGoals = allGoals.filter(goal => (
    activeIds.has(goal.rawRequirementId)
    || (!goal.rawRequirementId && goal.status !== 'done' && goal.status !== 'cancelled')
  ));
  const unfinishedGoals = allGoals.filter(goal => goal.status !== 'done' && goal.status !== 'cancelled');
  const mergeRequests = mainChainRequests.listProjectRequests(pid, { limit: 30 });
  const visibleReports = reports.filter(report => !report.requirementId || loadedIds.has(report.requirementId));
  const conversations = conversationsForBoard(requirements, [], allGoals, visibleReports);
  const requirementRefs = allRaws.map((raw, index) => ({
    id: raw.id,
    index: index + 1,
    title: requirementTitleOf(raw),
    createdAt: raw.createdAt,
  }));
  return {
    projectId: pid,
    requirements,
    requirementsTotal: total,
    requirementsOffset: offset,
    requirementsLimit: limit,
    requirementsHasMore: offset + slice.length < total,
    requirementRefs,
    activeGoals,
    goals: unfinishedGoals,
    reports: visibleReports,
    conversations,
    mergeRequests,
    requirementMerges: requirementMerges.listRequirementMergesForProject(pid, { limit: 30 }),
  };
}

function goalRequirementsForProject(projectId, options = {}) {
  const pid = String(projectId || '').trim();
  const limit = Math.max(1, Math.min(100, Number(options.limit) || 12));
  const offset = Math.max(0, Number(options.offset) || 0);
  const allRaws = sortRequirementsNewestFirst(listRawRequirements({ projectId: pid, limit: 5000 }));
  const total = allRaws.length;
  const slice = allRaws.slice(offset, offset + limit);
  const sliceIds = new Set(slice.map(raw => raw.id));
  const pageGoals = decorateBoardGoals(pid, listGoals({ projectId: pid, limit: 2000 })
    .filter(goal => sliceIds.has(goal.rawRequirementId)));
  const reports = listRequirementReports({ projectId: pid, limit: 1000 })
    .filter(report => sliceIds.has(report.requirementId));
  const requirements = slice.map(raw => attachLinkedGoals(raw, pageGoals, reports));
  const conversations = conversationsForBoard(requirements, [], pageGoals, reports);
  return {
    projectId: pid,
    requirements,
    requirementsTotal: total,
    requirementsOffset: offset,
    requirementsLimit: limit,
    requirementsHasMore: offset + slice.length < total,
    conversations,
  };
}

function archivedRequirementsForProject(projectId, options = {}) {
  const pid = String(projectId || '').trim();
  const limit = Math.max(1, clampArchivedLimit(options.limit ?? options.archivedLimit, 10));
  const offset = Math.max(0, Number(options.offset ?? options.archivedOffset) || 0);
  const allRaws = listRawRequirements({ projectId: pid, limit: 5000 });
  const { archived } = splitRawRequirements(allRaws);
  const total = archived.length;
  const slice = archived.slice(offset, offset + limit);
  const allGoals = listGoals({ projectId: pid, limit: 2000 });
  const reports = listRequirementReports({ projectId: pid, limit: 1000 });
  const archivedRequirements = slice.map(raw => decorateRawRequirement(raw, allGoals, reports));
  const conversations = conversationsForBoard([], archivedRequirements, [], reports);
  return {
    projectId: pid,
    archivedRequirements,
    archivedTotal: total,
    archivedOffset: offset,
    archivedLimit: limit,
    archivedHasMore: offset + slice.length < total,
    conversations,
  };
}

function conversationOpenWork(conversationId) {
  const cid = String(conversationId || '').trim();
  if (!cid) return { pendingRequirements: 0, openRequirements: 0, openGoals: 0, hasWork: false };
  const db = getDb();
  const pendingRequirements = Number(db.prepare("SELECT COUNT(*) AS n FROM raw_requirements WHERE conversation_id = ? AND status = 'pending'").get(cid).n) || 0;
  // A decomposed requirement stays open until the Orchestrator assesses it and
  // either sends a completion report (done) or adds more goals.
  const openRequirements = Number(db.prepare("SELECT COUNT(*) AS n FROM raw_requirements WHERE conversation_id = ? AND status NOT IN ('done','cancelled')").get(cid).n) || 0;
  const openGoals = Number(db.prepare("SELECT COUNT(*) AS n FROM goals WHERE conversation_id = ? AND status IN ('open','doing','blocked')").get(cid).n) || 0;
  return { pendingRequirements, openRequirements, openGoals, hasWork: openRequirements > 0 || openGoals > 0 };
}

function listConversationsWithOpenWork() {
  return getDb().prepare(`SELECT DISTINCT conversation_id FROM (
      SELECT conversation_id FROM raw_requirements WHERE status NOT IN ('done','cancelled')
      UNION
      SELECT conversation_id FROM goals WHERE status IN ('open','doing','blocked')
    ) WHERE conversation_id != ''`).all().map(row => row.conversation_id);
}

module.exports = {
  RAW_STATUSES,
  GOAL_STATUSES,
  OPEN_GOAL_STATUSES,
  DEFAULT_CLAIM_LEASE_MS,
  normalizeTestBundle,
  createRawRequirement,
  getRawRequirement,
  listRawRequirements,
  updateRawRequirement,
  markRawRequirementPlanned,
  syncRequirementStatus,
  unresolvedDependencies,
  goalDependenciesReady,
  createGoal,
  getGoal,
  updateGoal,
  listGoals,
  claimGoal,
  releaseGoal,
  completeGoal,
  releaseExpiredGoalClaims,
  extendChainGoalLeases,
  listProjectChains,
  projectOpenWork,
  linkGoalTask,
  listGoalTasks,
  decorateGoal,
  reportFromRow,
  createRequirementReport,
  getRequirementReport,
  listRequirementReports,
  boardForConversation,
  boardForProject,
  goalViewBoardForProject,
  goalRequirementsForProject,
  archivedRequirementsForProject,
  conversationOpenWork,
  listConversationsWithOpenWork,
};
