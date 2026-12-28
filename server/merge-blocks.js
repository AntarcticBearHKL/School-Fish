'use strict';

// Automatic entry / exit Merge add-on blocks attached to every Worker task
// block. They are persisted as real blocks (kind='merge') with the same
// columns/events as other blocks, linked to their owner task through
// inputMeta.ownerBlockId and sharing the owner's worktree. They are never part
// of the task tree / lifecycle and are not exposed in conversation.blocks.
const store = require('./store');
const events = require('./engine/events');
const worktrees = require('./worktrees');

const MAX_LOG = 80;

function publishBlock(block) {
  if (block) events.publish({ type: 'block', block });
}

function logEntry(text, tone = 'info') {
  return { at: Date.now(), text: String(text || ''), tone };
}

function normalizeLog(value) {
  return Array.isArray(value) ? value.filter(item => item && typeof item === 'object').slice(-MAX_LOG) : [];
}

function isMergeableTask(block) {
  if (!block || block.kind !== 'task') return false;
  const meta = block.inputMeta || {};
  if (meta.worktreeAction) return false; // system conflict-resolution tasks
  return true;
}

function targetMetaForTask(task) {
  const meta = task?.inputMeta || {};
  const conv = task?.conversationId ? store.getConversationRow(task.conversationId) : null;
  const project = conv ? store.getProject(conv.project_id) : null;
  // Canvas worktree is the merge target for every task in the canvas; the
  // project's publish/main branch is only touched by explicit publishing.
  const canvas = project ? worktrees.canvasWorktreeForBlock(task, project, store.listProjects()) : null;
  if (canvas) {
    return { targetWorktreeId: canvas.worktreeId, targetBranch: canvas.branch, targetIsMain: false };
  }
  const targetWorktreeId = String(meta.mergeTargetWorktreeId || '').trim();
  const targetBranch = String(meta.mergeTargetBranch || '').trim() || String(project?.mainBranch || '').trim() || 'main';
  return { targetWorktreeId, targetBranch, targetIsMain: !targetWorktreeId };
}

function baseMeta(task, role, options = {}) {
  const meta = task.inputMeta || {};
  const historical = options.historical === true;
  const log = historical
    ? [logEntry('历史节点回填：旧任务按原流程完成，未经过 MergeManager', 'warn')]
    : (role === 'enter'
      ? [logEntry('自动附加：节点创建时生成进入 Merge 块')]
      : [logEntry('自动附加：节点创建时生成离开 Merge 块')]);
  return {
    agentId: 'merge',
    agentName: 'Merge',
    mergeRole: role,
    ownerBlockId: task.id,
    worktreeId: meta.worktreeId || '',
    worktreeBranch: meta.worktreeBranch || '',
    ...targetMetaForTask(task),
    mergeState: historical ? 'skipped' : 'pending',
    flow: 'direct',
    jobId: '',
    mainCommit: '',
    error: '',
    attempts: 0,
    log,
  };
}

function createRoleBlock(task, role, options = {}) {
  const created = store.createBlock({
    conversationId: task.conversationId,
    parentBlockId: null,
    kind: 'merge',
    input: '',
    skills: [],
    tools: [],
    sender: { kind: 'system', name: 'Merge' },
    status: options.historical ? 'done' : 'queued',
    inputMeta: baseMeta(task, role, options),
  });
  return created;
}

function syncMetaFromOwner(block, task) {
  const taskMeta = task?.inputMeta || {};
  const meta = block.inputMeta || {};
  const next = { ...meta };
  let changed = false;
  if (taskMeta.worktreeId && next.worktreeId !== taskMeta.worktreeId) { next.worktreeId = taskMeta.worktreeId; changed = true; }
  if (taskMeta.worktreeBranch && next.worktreeBranch !== taskMeta.worktreeBranch) { next.worktreeBranch = taskMeta.worktreeBranch; changed = true; }
  const target = targetMetaForTask(task);
  if (next.targetBranch !== target.targetBranch) { next.targetBranch = target.targetBranch; changed = true; }
  if (next.targetWorktreeId !== target.targetWorktreeId) { next.targetWorktreeId = target.targetWorktreeId; changed = true; }
  if (next.targetIsMain !== target.targetIsMain) { next.targetIsMain = target.targetIsMain; changed = true; }
  if (!changed) return block;
  return store.updateBlock(block.id, { inputMeta: next });
}

function forOwnerTask(taskId, conversationId) {
  const task = store.getBlock(taskId);
  const convId = conversationId || task?.conversationId;
  if (!convId) return { enter: null, leave: null };
  const rows = store.listMergeBlocks(convId).filter(block => String(block.inputMeta?.ownerBlockId || '') === String(taskId));
  const enter = rows.find(block => block.inputMeta?.mergeRole === 'enter') || null;
  const leave = rows.find(block => block.inputMeta?.mergeRole === 'leave') || null;
  return { enter, leave };
}

function ensureForTask(task, options = {}) {
  if (!isMergeableTask(task)) return { enter: null, leave: null };
  const existing = forOwnerTask(task.id, task.conversationId);
  const result = { enter: existing.enter, leave: existing.leave };
  const backfillOptions = {
    ...options,
    historical: options.backfill === true && ['done', 'error', 'cancelled'].includes(task.status),
  };
  let createdAny = false;
  for (const role of ['enter', 'leave']) {
    if (result[role]) {
      const synced = syncMetaFromOwner(result[role], task);
      if (synced !== result[role]) { result[role] = synced; publishBlock(synced); }
      continue;
    }
    const created = createRoleBlock(task, role, backfillOptions);
    result[role] = created;
    createdAny = true;
    if (options.publish !== false) publishBlock(created);
  }
  return result;
}

function updateMergeBlock(blockId, patch = {}) {
  const block = store.getBlock(blockId);
  if (!block || block.kind !== 'merge') return null;
  const current = block.inputMeta || {};
  const nextMeta = { ...current, ...(patch.meta || {}) };
  const log = normalizeLog(nextMeta.log);
  if (patch.log) {
    const items = Array.isArray(patch.log) ? patch.log : [patch.log];
    for (const item of items) {
      if (!item) continue;
      log.push(typeof item === 'string' ? logEntry(item) : logEntry(item.text, item.tone));
    }
  }
  nextMeta.log = log.slice(-MAX_LOG);
  const fields = { inputMeta: nextMeta };
  if (patch.status !== undefined) fields.status = patch.status;
  if (patch.error !== undefined) fields.error = patch.error;
  if (patch.result !== undefined) fields.result = patch.result;
  if (patch.process !== undefined) fields.process = patch.process;
  if (patch.status === 'running' && !block.startedAt) fields.startedAt = Date.now();
  if (['done', 'error', 'cancelled'].includes(patch.status) && !block.endedAt) fields.endedAt = Date.now();
  const updated = store.updateBlock(blockId, fields);
  publishBlock(updated);
  return updated;
}

// Backfill: every existing Worker task (and newly migrated ones) gets both
// lips automatically, keeping their owner's worktree/branch metadata in sync.
function ensureAll() {
  let created = 0;
  const projects = store.listProjects();
  for (const project of projects) {
    const conversations = store.listConversations(project.id);
    for (const conv of conversations) {
      const tasks = store.listBlocks(conv.id).filter(isMergeableTask);
      for (const task of tasks) {
        const before = forOwnerTask(task.id, conv.id);
        const res = ensureForTask(task, { publish: false, backfill: true });
        if (!before.enter && res.enter) created += 1;
        if (!before.leave && res.leave) created += 1;
      }
      const visibleIds = new Set(store.listBlocks(conv.id).map(block => block.id));
      for (const block of store.listMergeBlocks(conv.id)) {
        const ownerId = String(block.inputMeta?.ownerBlockId || '');
        if (!visibleIds.has(ownerId)) {
          try { store.deleteBlocks([block.id]); } catch (_) {}
        }
      }
    }
  }
  return created;
}

module.exports = {
  isMergeableTask,
  logEntry,
  forOwnerTask,
  ensureForTask,
  updateMergeBlock,
  ensureAll,
  publishBlock,
};
