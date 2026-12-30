'use strict';

// Immediate goal layer: raw user requirements -> decoupled goals on the goal
// board -> parallel tasks linked to goals. The goal loop keeps running while
// pending raw requirements or unfinished goals exist.
const { getDb, now, newId, parseArray, clip } = require('./connection');

const RAW_STATUSES = ['pending', 'planned', 'done', 'cancelled'];
const GOAL_STATUSES = ['open', 'doing', 'done', 'blocked', 'cancelled'];
const OPEN_GOAL_STATUSES = ['open', 'doing', 'blocked'];

function rawFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    projectId: row.project_id || '',
    conversationId: row.conversation_id || '',
    sourceBlockId: row.source_block_id || '',
    input: row.input || '',
    status: row.status || 'pending',
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
    processedAt: row.processed_at ? Number(row.processed_at) : null,
  };
}

function goalFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    projectId: row.project_id || '',
    conversationId: row.conversation_id || '',
    rawRequirementId: row.raw_requirement_id || '',
    parentGoalId: row.parent_goal_id || '',
    title: row.title || '',
    description: row.description || '',
    status: row.status || 'open',
    priority: Number(row.priority) || 0,
    dependsOn: parseArray(row.depends_on, []).map(String).filter(Boolean),
    sourceBlockId: row.source_block_id || '',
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
  getDb().prepare(`INSERT INTO raw_requirements
      (id, project_id, conversation_id, source_block_id, input, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`).run(
    id, projectId, conversationId, String(input.sourceBlockId || ''), clip(text, 20000), ts, ts
  );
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

function updateRawRequirement(id, patch = {}) {
  const current = getRawRequirement(id);
  if (!current) return null;
  const status = patch.status && RAW_STATUSES.includes(patch.status) ? patch.status : current.status;
  const ts = now();
  const processedAt = status === 'planned' || status === 'done'
    ? (patch.processedAt ?? current.processedAt ?? ts)
    : (patch.processedAt !== undefined ? patch.processedAt : current.processedAt);
  getDb().prepare('UPDATE raw_requirements SET status = ?, source_block_id = ?, processed_at = ?, updated_at = ? WHERE id = ?').run(
    status,
    patch.sourceBlockId !== undefined ? String(patch.sourceBlockId || '') : current.sourceBlockId,
    processedAt,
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
  const id = newId('goal');
  const ts = now();
  getDb().prepare(`INSERT INTO goals
      (id, project_id, conversation_id, raw_requirement_id, parent_goal_id, title, description, status, priority, depends_on, source_block_id, created_at, updated_at, completed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    id, projectId, conversationId, raw ? raw.id : '', String(input.parentGoalId || ''), title, description,
    status, Number(input.priority) || 0, JSON.stringify(dependsOn), String(input.sourceBlockId || ''),
    ts, ts, status === 'done' ? ts : null
  );
  if (raw && raw.status === 'pending') markRawRequirementPlanned(raw.id, String(input.sourceBlockId || ''));
  return getGoal(id);
}

function getGoal(id) {
  return goalFromRow(getDb().prepare('SELECT * FROM goals WHERE id = ?').get(String(id || '')));
}

function updateGoal(id, patch = {}) {
  const current = getGoal(id);
  if (!current) return null;
  const status = patch.status && GOAL_STATUSES.includes(String(patch.status)) ? String(patch.status) : current.status;
  const title = patch.title !== undefined ? (clip(String(patch.title || '').replace(/\s+/g, ' ').trim(), 200) || current.title) : current.title;
  const description = patch.description !== undefined ? clip(String(patch.description || '').trim(), 4000) : current.description;
  const dependsOn = patch.dependsOn !== undefined
    ? [...new Set((Array.isArray(patch.dependsOn) ? patch.dependsOn : []).map(item => String(item || '').trim()).filter(Boolean))]
    : current.dependsOn;
  const priority = patch.priority !== undefined ? Number(patch.priority) || 0 : current.priority;
  const ts = now();
  const completedAt = status === 'done' ? (current.completedAt || ts) : null;
  getDb().prepare(`UPDATE goals SET
      title = ?, description = ?, status = ?, priority = ?, depends_on = ?, parent_goal_id = ?, raw_requirement_id = ?, completed_at = ?, updated_at = ?
    WHERE id = ?`).run(
    title, description, status, priority, JSON.stringify(dependsOn),
    patch.parentGoalId !== undefined ? String(patch.parentGoalId || '') : current.parentGoalId,
    patch.rawRequirementId !== undefined ? String(patch.rawRequirementId || '') : current.rawRequirementId,
    completedAt, ts, current.id
  );
  return getGoal(current.id);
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
  const sql = `SELECT * FROM goals${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY priority DESC, created_at ASC, rowid ASC LIMIT ?`;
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

function boardForConversation(conversationId, projectId = '') {
  const cid = String(conversationId || '').trim();
  const pid = String(projectId || '').trim();
  const rawRequirements = listRawRequirements({ projectId: pid || undefined, conversationId: cid, limit: 200 });
  const goals = listGoals({ projectId: pid || undefined, conversationId: cid, limit: 300 }).map(goal => decorateGoal(goal));
  return { conversationId: cid, projectId: pid, rawRequirements, goals };
}

function boardForProject(projectId) {
  const pid = String(projectId || '').trim();
  const rawRequirements = listRawRequirements({ projectId: pid, limit: 300 });
  const goals = listGoals({ projectId: pid, limit: 500 }).map(goal => decorateGoal(goal));
  const convIds = new Set([...rawRequirements, ...goals].map(item => item.conversationId).filter(Boolean));
  const conversations = {};
  const db = getDb();
  for (const id of convIds) {
    const row = db.prepare('SELECT id, title, status FROM conversations WHERE id = ?').get(id);
    if (row) conversations[id] = { id: row.id, title: row.title || '', status: row.status || '' };
  }
  return { projectId: pid, rawRequirements, goals, conversations };
}

function conversationOpenWork(conversationId) {
  const cid = String(conversationId || '').trim();
  if (!cid) return { pendingRequirements: 0, openGoals: 0, hasWork: false };
  const db = getDb();
  const pendingRequirements = Number(db.prepare("SELECT COUNT(*) AS n FROM raw_requirements WHERE conversation_id = ? AND status = 'pending'").get(cid).n) || 0;
  const openGoals = Number(db.prepare("SELECT COUNT(*) AS n FROM goals WHERE conversation_id = ? AND status IN ('open','doing','blocked')").get(cid).n) || 0;
  return { pendingRequirements, openGoals, hasWork: pendingRequirements > 0 || openGoals > 0 };
}

function listConversationsWithOpenWork() {
  return getDb().prepare(`SELECT DISTINCT conversation_id FROM (
      SELECT conversation_id FROM raw_requirements WHERE status = 'pending'
      UNION
      SELECT conversation_id FROM goals WHERE status IN ('open','doing','blocked')
    ) WHERE conversation_id != ''`).all().map(row => row.conversation_id);
}

module.exports = {
  RAW_STATUSES,
  GOAL_STATUSES,
  OPEN_GOAL_STATUSES,
  createRawRequirement,
  getRawRequirement,
  listRawRequirements,
  updateRawRequirement,
  markRawRequirementPlanned,
  createGoal,
  getGoal,
  updateGoal,
  listGoals,
  linkGoalTask,
  listGoalTasks,
  decorateGoal,
  boardForConversation,
  boardForProject,
  conversationOpenWork,
  listConversationsWithOpenWork,
};
