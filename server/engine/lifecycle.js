'use strict';

// Push-based Block lifecycle. A Block starts as soon as it is submitted when
// its parent dependency is ready. When a Block reaches a terminal state it
// directly wakes its ready queued dependents and refreshes the task status.
// Worker task Blocks first pass through the worktree pipeline's entry Merge
// lip (main -> worktree sync) before the model starts.
const store = require('../store');
const events = require('./events');
const blockRunner = require('./block-runner');
const { pauseReason, isPauseSignal, terminateReason, isTerminateSignal } = require('./abort');
const summaryJobs = require('./summary');
const workIndex = require('../work-index');
const board = require('../board');
const processGuard = require('../tools/process-guard');
const toolRunner = require('./tool-runner');

const TERMINAL = new Set(['done', 'error', 'cancelled']);
const APPROVAL_AUTO_DENY_MS = 30000;
const approvalTimers = new Map(); // blockId -> timeout for permission approvals
const timeoutReminders = new Map(); // blockId -> timer for repeated timeout-approval reminders
const active = new Map();
const deleting = new Set();
let booted = false;

function publishProjects() {
  events.scheduleProjects();
}

function parentReady(block) {
  if (!block.parentBlockId) return true;
  const parent = store.getBlock(block.parentBlockId);
  return !!parent && parent.status === 'done';
}

// A queued requirement is a task appended to a chain. It waits until every
// block belonging to the previous requirement's dynamically expanded workflow
// (Orchestrator -> parallel group -> result -> next dispatch -> ...) is done.
// Future queued requirements attached below that workflow are skipped.
function requirementWorkflowDone(conversationId, rootId) {
  const root = String(rootId || '').trim();
  if (!root) return true;
  const blocks = store.listBlocks(conversationId, { compact: true });
  const byId = new Map(blocks.map(block => [block.id, block]));
  if (!byId.has(root)) return true;
  const children = new Map();
  for (const block of blocks) {
    if (!block.parentBlockId || !byId.has(block.parentBlockId)) continue;
    if (!children.has(block.parentBlockId)) children.set(block.parentBlockId, []);
    children.get(block.parentBlockId).push(block);
  }
  const stack = [root];
  const seen = new Set();
  while (stack.length) {
    const id = stack.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    const node = byId.get(id);
    if (!node) continue;
    if (id !== root && String(node.inputMeta?.queueAfterRequirementId || '').trim()) continue;
    if ((node.kind === 'task' || node.kind === 'group') && node.status !== 'done') return false;
    for (const child of children.get(id) || []) stack.push(child.id);
  }
  return true;
}

function requirementTerminalLeafId(conversationId, rootId) {
  const blocks = store.listBlocks(conversationId, { compact: true });
  const byId = new Map(blocks.map(block => [block.id, block]));
  if (!byId.has(rootId)) return '';
  const children = new Map();
  for (const block of blocks) {
    if (!block.parentBlockId || !byId.has(block.parentBlockId)) continue;
    if (!children.has(block.parentBlockId)) children.set(block.parentBlockId, []);
    children.get(block.parentBlockId).push(block);
  }
  let current = byId.get(rootId);
  const seen = new Set();
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    const next = (children.get(current.id) || [])
      .filter(block => (block.kind === 'task' || block.kind === 'group')
        && !block.inputMeta?.threadGroupId
        && !String(block.inputMeta?.queueAfterRequirementId || '').trim())
      .sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0));
    if (!next.length) break;
    current = next[next.length - 1];
  }
  return current?.id || rootId;
}

function queuedRequirementReady(block) {
  const previousId = String(block?.inputMeta?.queueAfterRequirementId || '').trim();
  if (!previousId) return true;
  return requirementWorkflowDone(block.conversationId, previousId);
}

function relocateQueuedRequirement(block) {
  const previousId = String(block?.inputMeta?.queueAfterRequirementId || '').trim();
  if (!previousId) return;
  const leafId = requirementTerminalLeafId(block.conversationId, previousId);
  if (!leafId || leafId === block.parentBlockId) return;
  const leaf = store.getBlock(leafId);
  if (!leaf || leaf.status !== 'done') return;
  const updated = store.updateBlock(block.id, { parentBlockId: leafId });
  if (updated) events.publish({ type: 'block', block: updated });
}

function wakeQueuedRequirements(conversationId) {
  if (!booted || !conversationId) return;
  const blocks = store.listBlocks(conversationId, { compact: true });
  for (const block of blocks) {
    if (block.kind !== 'task' || block.status !== 'queued') continue;
    if (!String(block.inputMeta?.queueAfterRequirementId || '').trim()) continue;
    startIfReady(block.id);
  }
}

function threadBranchState(block) {
  try { return require('../group-manager').branchState(block); } catch (_) { return block?.status || 'failed'; }
}

function dependenciesReady(block) {
  // Subtasks inside a parallel group node start independently of the group's
  // own status, but a task may declare sibling prerequisites (dependsOn).
  if (block?.inputMeta?.threadGroupId) {
    const deps = Array.isArray(block.inputMeta?.dependsOnTaskIds) ? block.inputMeta.dependsOnTaskIds : [];
    for (const depId of deps) {
      const dep = store.getBlock(depId, { compact: true });
      if (!dep || threadBranchState(dep) !== 'done') return false;
    }
    return true;
  }
  // An explicit restart ignores the parent-done dependency (the user chose
  // to restart this node even if its parent failed, was paused or cancelled).
  if (block?.inputMeta?.restartPending) return true;
  if (!parentReady(block)) return false;
  if (!queuedRequirementReady(block)) return false;
  return true;
}

// A task with sibling prerequisites starts from the prerequisite branches so
// sequential work builds on earlier results instead of the frozen dispatch
// snapshot. Conflicts/failures surface as a clear task error.
function prepareThreadDependencies(block) {
  const deps = Array.isArray(block?.inputMeta?.dependsOnTaskIds) ? block.inputMeta.dependsOnTaskIds : [];
  if (!deps.length) return '';
  let worktrees = null;
  let gitOps = null;
  try {
    worktrees = require('../worktrees');
    gitOps = require('../git-ops');
  } catch (_) { return ''; }
  const targetPath = worktrees.worktreePathForBlock(block);
  if (!targetPath) return '';
  for (const depId of deps) {
    const dep = store.getBlock(depId, { compact: true });
    if (!dep || threadBranchState(dep) !== 'done') continue;
    const depBranch = String(dep.inputMeta?.worktreeBranch || '');
    if (!depBranch) continue;
    const head = gitOps.revParse(targetPath, 'HEAD');
    const tip = gitOps.revParse(targetPath, `refs/heads/${depBranch}`);
    if (tip && head && gitOps.isAncestor(targetPath, tip, head)) continue;
    const merged = gitOps.mergeInto(targetPath, depBranch, { message: `YAH: merge prerequisite ${depId} into ${block.id}` });
    if (!merged.ok) {
      try { gitOps.abortMerge(targetPath); } catch (_) {}
      const reason = merged.error || (Array.isArray(merged.files) && merged.files.length ? `Conflicting files: ${merged.files.join(', ')}` : 'merge failed');
      return `Branch ${depBranch} of prerequisite task ${depId} cannot be merged into the current task: ${reason}`;
    }
  }
  return '';
}

/**
 * Re-derive the task lifecycle status from its Blocks:
 * doing while anything is queued/running/waiting, review when finished blocks
 * contain errors, done otherwise.
 */
function isPausedBlock(block) {
  const meta = block?.inputMeta || {};
  return meta.pausedAt != null || meta.pauseRequestedAt != null;
}

function updateConversationLifecycle(conversationId) {
  const conv = store.getConversationRow(conversationId);
  if (!conv) return null;
  const blocks = store.listBlocks(conversationId, { compact: true }).filter(block => block.kind === 'task' || block.kind === 'group');
  let status = 'done';
  // Paused tasks are stored as cancelled + paused metadata; they still keep
  // the conversation in progress until resumed and finished / cancelled.
  if (blocks.some(block => !TERMINAL.has(block.status) || isPausedBlock(block))) status = 'doing';
  else if (blocks.some(block => block.status === 'error')) status = 'review';
  if (conv.status !== status) {
    store.updateConversationStatus(conversationId, status);
    publishProjects();
  }
  return status;
}

function wakeThreadDependents(block) {
  if (!block?.conversationId) return;
  const waiting = store.listBlocks(block.conversationId, { compact: true })
    .filter(item => item && item.kind === 'task' && item.status === 'queued'
      && Array.isArray(item.inputMeta?.dependsOnTaskIds) && item.inputMeta.dependsOnTaskIds.length);
  for (const sibling of waiting) {
    const deps = sibling.inputMeta.dependsOnTaskIds;
    const states = deps.map(depId => {
      const dep = store.getBlock(depId, { compact: true });
      return dep ? threadBranchState(dep) : 'failed';
    });
    if (states.some(state => state === 'failed' || state === 'paused')) {
      const failed = store.updateBlock(sibling.id, {
        status: 'error',
        error: `Prerequisite tasks did not complete successfully (${deps.join(', ')}); dependent task cannot start`,
        endedAt: Date.now(),
      });
      if (failed) {
        blockRunner.publishBlock(failed);
        updateConversationLifecycle(failed.conversationId);
      }
      continue;
    }
    if (states.every(state => state === 'done')) startIfReady(sibling.id);
  }
}

function notifyTerminal(block) {
  if (!block || !TERMINAL.has(block.status)) return;
  updateConversationLifecycle(block.conversationId);
  wakeDependents(block);
  wakeThreadDependents(block);
  if (block.status === 'done') wakeQueuedRequirements(block.conversationId);
  if (block.inputMeta?.designId && block.inputMeta?.designRevision) {
    try {
      const design = store.getDesign(block.inputMeta.designId);
      if (design) require('../designs').publishDesign(design);
    } catch (error) {
      console.error('design revision terminal refresh failed:', error?.message || error);
    }
  }
  try { require('../goal-loop').onBlockTerminal(block); } catch (error) {
    console.error('goal loop terminal hook failed:', error?.message || error);
  }
  try { require('../main-chain').onTaskTerminal(block); } catch (error) {
    console.error('main chain terminal hook failed:', error?.message || error);
  }
}

function wakeDependents(block) {
  if (!booted || !block || block.status !== 'done') return;
  const children = store.listQueuedChildren(block.id);
  for (const child of children) {
    if (deleting.has(child.id)) continue;
    startIfReady(child.id);
  }
}

function startIfReady(blockId) {
  if (deleting.has(blockId) || active.has(blockId)) return null;
  const block = store.getBlock(blockId);
  if (!block || block.status !== 'queued' || block.kind !== 'task') return null;
  if (!dependenciesReady(block)) return null;
  if (String(block.inputMeta?.queueAfterRequirementId || '').trim()) relocateQueuedRequirement(block);
  const dependencyError = prepareThreadDependencies(block);
  if (dependencyError) {
    const failed = store.updateBlock(block.id, { status: 'error', error: dependencyError, endedAt: Date.now() });
    if (failed) {
      blockRunner.publishBlock(failed);
      updateConversationLifecycle(failed.conversationId);
    }
    return null;
  }
  return start(block.id);
}

function trackActive(blockId, run) {
  if (active.has(blockId)) return active.get(blockId).promise;
  const controller = new AbortController();
  const entry = { controller, promise: null };
  active.set(blockId, entry);
  entry.promise = Promise.resolve()
    .then(() => run(controller.signal))
    .catch(error => {
      if (isTerminateSignal(controller.signal)) return blockRunner.markBlockTerminated(blockId);
      return blockRunner.markBlockTerminal(blockId, controller.signal.aborted ? 'cancelled' : 'error', {
        error: controller.signal.aborted ? null : String(error?.message || error),
        keepDescendants: controller.signal.aborted && isPauseSignal(controller.signal),
      });
    })
    .then(block => {
      if (block && TERMINAL.has(block.status)) notifyTerminal(block);
      publishProjects();
      return block;
    })
    .finally(() => {
      active.delete(blockId);
    });
  return entry.promise;
}

function start(blockId) {
  if (active.has(blockId)) return active.get(blockId).promise;
  const target = store.getBlock(blockId);
  if (!target || target.kind !== 'task') return null;
  const controller = new AbortController();
  const entry = { controller, promise: null };
  active.set(blockId, entry);
  entry.promise = (async () => {
    if (controller.signal.aborted) {
      if (isTerminateSignal(controller.signal)) return blockRunner.markBlockTerminated(blockId);
      return blockRunner.markBlockTerminal(blockId, 'cancelled', {
        error: null,
        keepDescendants: isPauseSignal(controller.signal),
      });
    }
    // A user restart replays the node from its latest loop conversation
    // (rewinding the interrupted round) instead of starting from scratch.
    const current = store.getBlock(blockId);
    if (current?.inputMeta?.restartPending) {
      return blockRunner.executeResumed(blockId, { signal: controller.signal });
    }
    return blockRunner.executeFresh(blockId, { signal: controller.signal });
  })()
    .catch(error => {
      if (isTerminateSignal(controller.signal)) return blockRunner.markBlockTerminated(blockId);
      return blockRunner.markBlockTerminal(blockId, controller.signal.aborted ? 'cancelled' : 'error', {
        error: controller.signal.aborted ? null : String(error?.message || error),
        keepDescendants: isPauseSignal(controller.signal),
      });
    })
    .then(block => {
      if (block && TERMINAL.has(block.status)) notifyTerminal(block);
      publishProjects();
      return block;
    })
    .finally(() => {
      active.delete(blockId);
    });
  return entry.promise;
}

function resumeRunning(blockId) {
  if (active.has(blockId)) return active.get(blockId).promise;
  const block = store.getBlock(blockId);
  if (!block || block.kind !== 'task') return null;
  return trackActive(blockId, signal => blockRunner.executeResumed(blockId, { signal }));
}

function continueBlock(blockId, message) {
  if (active.has(blockId)) return active.get(blockId).promise;
  const block = store.getBlock(blockId);
  if (!block || block.kind !== 'task') return null;
  return trackActive(blockId, signal => blockRunner.executeContinuation(blockId, message, { signal }));
}

async function resumeBlock(blockId, pending, resolution) {
  if (active.has(blockId)) throw Object.assign(new Error('block is already running'), { status: 409 });
  return trackActive(blockId, signal => blockRunner.resumeWaiting(blockId, { pending, resolution, signal }));
}

// A timed-out tool keeps running while the timeout approval is shown. If it
// settles before the user answers, the real outcome takes priority over the
// review: automatically resume the waiting Block (equivalent to "Continue Waiting") and
// clear the pending prompt. The brief retry covers the tiny gap between the
// tool settling and the Block record being persisted as waiting.
function autoResumeTimedOutCall(blockId, pendingId, callId) {
  const blockKey = String(blockId || '').trim();
  const targetPendingId = String(pendingId || '').trim();
  const targetCallId = String(callId || '').trim();
  if (!blockKey || !targetPendingId) return;
  const deadline = Date.now() + 2000;
  const attempt = () => {
    const block = store.getBlock(blockKey);
    if (!block) return;
    const waitingTarget = block.status === 'waiting'
      && block.pending
      && block.pending.id === targetPendingId
      && block.pending.type === 'approval'
      && !!block.pending.payload?.timeout
      && String(block.pending.toolCallId || '') === targetCallId;
    if (!waitingTarget) {
      // Still finishing the tool round that persists the waiting state.
      if (block.status === 'running' && active.has(blockKey) && Date.now() < deadline) {
        const timer = setTimeout(attempt, 25);
        timer.unref?.();
      }
      return;
    }
    if (active.has(blockKey)) {
      if (Date.now() < deadline) {
        const timer = setTimeout(attempt, 25);
        timer.unref?.();
      }
      return;
    }
    clearApprovalTimer(blockKey);
    clearTimeoutReminder(blockKey);
    resumeBlock(blockKey, block.pending, { decision: 'allow', auto: true }).catch(error => {
      console.error('auto resume timed out tool failed:', error?.message || error);
    });
  };
  attempt();
}

function approvalCommandFor(tool, args) {
  if (tool === 'shell' && args && typeof args === 'object') {
    const list = Array.isArray(args.commands) ? args.commands : [args.command || ''];
    const commands = list.map(item => String(item ?? ''));
    const body = commands.length > 1
      ? commands.map((command, index) => `# commands[${index + 1}]\n${command}`).join('\n\n')
      : (commands[0] || '');
    const workdir = String(args.workdir || args.cwd || '').trim();
    return workdir ? `${body}\n# workdir: ${workdir}` : body;
  }
  try {
    return JSON.stringify(args ?? {}, null, 2);
  } catch (_) {
    return String(args ?? '');
  }
}

function recordApprovalNotification(block, pending, resolution) {
  if (!block || pending?.type !== 'approval') return null;
  try {
    const payload = pending.payload || {};
    const tool = String(payload.tool || 'tool');
    const args = payload.arguments && typeof payload.arguments === 'object' ? payload.arguments : {};
    const convRow = store.getConversationRow(block.conversationId);
    const project = convRow ? store.getProject(convRow.project_id) : null;
    const title = String(block.inputMeta?.title || block.input || '').split(/\r?\n/)[0].slice(0, 120) || block.id;
    const item = store.createNotification({
      type: 'approval',
      projectId: convRow?.project_id || '',
      projectName: project?.name || '',
      conversationId: block.conversationId || '',
      conversationTitle: convRow?.title || convRow?.requirement_input || '',
      blockId: block.id,
      title,
      tool,
      decision: resolution?.decision === 'allow' ? 'allow' : 'deny',
      timeout: !!payload.timeout,
      command: approvalCommandFor(tool, args),
      args,
      createdAt: Date.now(),
    });
    if (item) events.publish({ type: 'notification', notification: item });
    return item;
  } catch (error) {
    console.error('approval notification failed:', error?.message || error);
    return null;
  }
}

function clearApprovalTimer(blockId) {
  const timer = approvalTimers.get(blockId);
  if (timer) clearTimeout(timer);
  approvalTimers.delete(blockId);
}

function clearTimeoutReminder(blockId) {
  const timer = timeoutReminders.get(blockId);
  if (timer) clearTimeout(timer);
  timeoutReminders.delete(blockId);
}

// A timed-out tool keeps running while its timeout confirmation is shown. The
// prompt is not a blocking decision (process progress wins), so remind the user
// again every timeout period while the Block is still waiting for an answer.
function scheduleTimeoutReminder(block, pending) {
  const blockId = String(block?.id || '').trim();
  const timeout = pending?.payload?.timeout;
  if (!blockId || pending?.type !== 'approval' || !timeout) return;
  clearTimeoutReminder(blockId);
  const intervalMs = Math.max(5000, Math.min(600000, Number(timeout.ms) || 120000));
  const startedAt = Number(timeout.startedAt) || Number(pending.createdAt) || Date.now();
  const schedule = () => {
    const timer = setTimeout(() => {
      const fresh = store.getBlock(blockId);
      if (!fresh || fresh.status !== 'waiting' || fresh.pending?.id !== pending.id) {
        timeoutReminders.delete(blockId);
        return;
      }
      const tool = String(pending.payload?.tool || 'Tool');
      const convRow = store.getConversationRow(fresh.conversationId);
      const project = convRow ? store.getProject(convRow.project_id) : null;
      events.publish({
        type: 'approval-reminder',
        blockId,
        pendingId: pending.id,
        conversationId: fresh.conversationId || '',
        projectId: convRow?.project_id || '',
        projectName: project?.name || '',
        title: String(fresh.inputMeta?.title || fresh.input || '').split(/\r?\n/)[0].slice(0, 120) || blockId,
        tool,
        timeoutMs: Number(timeout.ms) || 0,
        elapsedMs: Math.max(0, Date.now() - startedAt),
        createdAt: Date.now(),
      });
      schedule();
    }, intervalMs);
    if (timer.unref) timer.unref();
    timeoutReminders.set(blockId, timer);
  };
  schedule();
}

// Permission approvals (not tool-timeout continuation prompts) are
// automatically denied when the user does not respond within 30 seconds.
function scheduleApprovalAutoDeny(block, pending) {
  if (!block?.id || !pending || pending.type !== 'approval') return;
  if (pending.payload?.timeout) return;
  clearApprovalTimer(block.id);
  const createdAt = Number(pending.createdAt) || Date.now();
  const elapsed = Math.max(0, Date.now() - createdAt);
  const delay = Math.max(0, APPROVAL_AUTO_DENY_MS - elapsed);
  const timer = setTimeout(() => {
    approvalTimers.delete(block.id);
    const fresh = store.getBlock(block.id);
    if (!fresh || fresh.status !== 'waiting' || fresh.pending?.id !== pending.id) return;
    resolveBlock(fresh.id, {
      pendingId: pending.id,
      decision: 'deny',
      auto: true,
    }).catch(error => console.error('auto-deny approval failed:', error?.message || error));
  }, delay);
  if (timer.unref) timer.unref();
  approvalTimers.set(block.id, timer);
}

async function resolveBlock(blockId, body = {}) {
  const block = store.getBlock(blockId);
  if (!block) throw Object.assign(new Error('block not found'), { status: 404 });
  if (block.status !== 'waiting' || !block.pending) {
    throw Object.assign(new Error('block is not waiting'), { status: 409 });
  }
  if (active.has(blockId)) throw Object.assign(new Error('block is already running'), { status: 409 });
  const pending = block.pending;
  const pendingId = String(body.pendingId || '').trim();
  if (pendingId && pendingId !== pending.id) {
    throw Object.assign(new Error('pending id mismatch'), { status: 409 });
  }
  clearApprovalTimer(blockId);
  clearTimeoutReminder(blockId);
  const resolution = {
    decision: body.decision,
    answer: body.answer,
    auto: body.auto === true,
    stale: body.stale === true,
  };
  recordApprovalNotification(block, pending, resolution);
  // Start resume in the background; HTTP/SSE clients observe progress via events.
  resumeBlock(blockId, pending, resolution).catch(error => console.error('resume failed', error));
  await new Promise(resolve => setImmediate(resolve));
  return store.getBlock(blockId);
}

async function cancelBlock(blockId) {
  const block = store.getBlock(blockId);
  if (!block) throw Object.assign(new Error('block not found'), { status: 404 });
  if (block.kind === 'group') {
    const group = require('../group-manager');
    for (const childId of group.childIdsOf(block)) {
      const child = store.getBlock(childId);
      if (!child || TERMINAL.has(child.status)) continue;
      try { await cancelBlock(childId); } catch (_) {}
    }
    try { group.syncGroup(blockId); } catch (_) {}
    return store.getBlock(blockId);
  }
  if (block.kind !== 'task' || TERMINAL.has(block.status)) return block;
  const entry = active.get(blockId);
  if (entry) {
    entry.controller.abort();
    await new Promise(resolve => setImmediate(resolve));
    return store.getBlock(blockId);
  }
  const updated = blockRunner.markBlockTerminal(blockId, 'cancelled', { error: null });
  notifyTerminal(updated);
  publishProjects();
  return updated;
}

// Collect every thread/nested group belonging to a parallel group so a group
// termination can cut off the whole parallel branch without touching the
// group's own downstream next node.
function collectGroupTerminationTargets(group, blocks) {
  const byId = new Map(blocks.map(block => [block.id, block]));
  const groups = new Set();
  const tasks = new Set();
  const addTask = task => {
    if (!task || task.kind !== 'task' || tasks.has(task.id)) return;
    tasks.add(task.id);
    const nestedId = String(task.inputMeta?.dispatchGroupId || '').trim();
    if (nestedId) addGroup(nestedId);
  };
  const addGroup = groupId => {
    if (!groupId || groups.has(groupId)) return;
    const row = byId.get(groupId);
    if (!row || row.kind !== 'group') return;
    groups.add(groupId);
    const gm = row.inputMeta?.group || {};
    const childIds = Array.isArray(gm.childIds) ? gm.childIds : [];
    for (const id of childIds) addTask(byId.get(id));
    for (const block of blocks) {
      if (block.kind !== 'task') continue;
      if (String(block.inputMeta?.threadGroupId || '') === groupId) addTask(block);
      if (String(block.inputMeta?.groupResultOf || '') === groupId) addTask(block);
    }
    const nextId = String(gm.nextBlockId || '').trim();
    if (nextId) addTask(byId.get(nextId));
  };
  addGroup(group?.id);
  return { groups, tasks };
}

async function terminateTask(blockId) {
  const block = store.getBlock(blockId);
  if (!block) throw Object.assign(new Error('block not found'), { status: 404 });
  clearApprovalTimer(blockId);
  const entry = active.get(blockId);
  if (entry) {
    const marked = store.getBlock(blockId);
    if (marked && !(marked.status === 'done' && marked.inputMeta?.terminated)) {
      store.updateBlock(blockId, { inputMeta: { ...(marked.inputMeta || {}), terminateRequestedAt: Date.now() } });
    }
    entry.controller.abort(terminateReason());
    await entry.promise.catch(() => {});
    const fresh = store.getBlock(blockId);
    if (fresh && fresh.status === 'done' && fresh.inputMeta?.terminated) {
      publishProjects();
      return fresh;
    }
    const fin = blockRunner.markBlockTerminated(blockId);
    if (fin) notifyTerminal(fin);
    publishProjects();
    return fin || fresh || block;
  }
  const fin = blockRunner.markBlockTerminated(blockId);
  if (fin) notifyTerminal(fin);
  publishProjects();
  return fin || block;
}

async function terminateGroup(blockId) {
  const group = store.getBlock(blockId);
  if (!group) throw Object.assign(new Error('block not found'), { status: 404 });
  clearApprovalTimer(blockId);
  // A completed group already packed its branch; terminating it only clears
  // the group node itself and leaves its downstream chain untouched.
  if (group.status === 'done') {
    const fin = blockRunner.markBlockTerminated(blockId);
    if (fin) notifyTerminal(fin);
    publishProjects();
    return fin || group;
  }
  const blocks = store.listBlocks(group.conversationId, { includeCompacted: true, compact: true });
  const { groups, tasks } = collectGroupTerminationTargets(group, blocks);
  const flaggedAt = Date.now();
  // Flag every affected group first so parallel completion/recovery cannot
  // pack results or auto-create the next node while the branch is cut off.
  for (const id of groups) {
    const row = store.getBlock(id);
    if (!row || row.kind !== 'group') continue;
    const flagged = store.updateBlock(id, { inputMeta: { ...(row.inputMeta || {}), terminateRequestedAt: flaggedAt } });
    if (flagged) blockRunner.publishBlock(flagged);
  }
  const activeTaskIds = [];
  const otherTaskIds = [];
  for (const id of tasks) {
    const row = store.getBlock(id);
    if (!row) continue;
    if (active.has(id)) activeTaskIds.push(id);
    else otherTaskIds.push(id);
  }
  for (const id of otherTaskIds) {
    clearApprovalTimer(id);
    blockRunner.markBlockTerminated(id);
  }
  await Promise.all(activeTaskIds.map(async id => {
    const entry = active.get(id);
    if (!entry) return;
    clearApprovalTimer(id);
    entry.controller.abort(terminateReason());
    await entry.promise.catch(() => {});
    const fresh = store.getBlock(id);
    if (fresh && !(fresh.status === 'done' && fresh.inputMeta?.terminated)) {
      const fin = blockRunner.markBlockTerminated(id);
      if (fin) notifyTerminal(fin);
    }
  }));
  // Finalize nested groups only after their threads are already terminated so
  // a late child sync cannot flip a terminated nested group back to running.
  for (const id of groups) {
    if (id === blockId) continue;
    clearApprovalTimer(id);
    blockRunner.markBlockTerminated(id);
  }
  const final = blockRunner.markBlockTerminated(blockId);
  if (final) notifyTerminal(final);
  publishProjects();
  return final || store.getBlock(blockId);
}

// Terminate a node from the toolbar: immediately cut off its generation /
// active run, empty its result and transcript, and mark it as completed
// (terminated) so the rest of the lifecycle can continue.
async function terminateBlock(blockId) {
  const block = store.getBlock(blockId);
  if (!block) throw Object.assign(new Error('block not found'), { status: 404 });
  if (block.kind === 'task') return terminateTask(blockId);
  if (block.kind === 'group') return terminateGroup(blockId);
  if (block.kind === 'agent' || block.kind === 'compact') {
    clearApprovalTimer(blockId);
    const fin = blockRunner.markBlockTerminated(blockId);
    if (fin) notifyTerminal(fin);
    publishProjects();
    return fin || block;
  }
  return block;
}

// Pause = stop the active run but keep everything needed to resume: the loop
// history stays on the Block, queued children are not cancelled, dispatch
// batches keep waiting (children keep running / keep their paused state), and
// a parked pull-then-push checkpoint is released. Stored as status='cancelled'
// plus inputMeta.pausedAt (the blocks table only allows the fixed statuses).
function markBlockPaused(blockId, current = null) {
  const block = current || store.getBlock(blockId);
  if (!block) return null;
  const meta = { ...(block.inputMeta || {}) };
  delete meta.pauseRequestedAt;
  delete meta.restartPending;
  meta.pausedAt = meta.pausedAt || Date.now();
  summaryJobs.invalidateSummary(blockId);
  const updated = store.updateBlock(blockId, {
    status: 'cancelled',
    pending: null,
    error: null,
    endedAt: block.endedAt || Date.now(),
    inputMeta: meta,
  });
  if (!updated) return null;
  toolRunner.cancelInflightForBlock(blockId);
  void processGuard.cleanupBlock(blockId);
  store.recomputeBlockStats(blockId);
  const finalBlock = store.getBlock(blockId);
  blockRunner.publishBlock(finalBlock);
  updateConversationLifecycle(finalBlock.conversationId);
  publishProjects();
  return finalBlock;
}

async function pauseBlock(blockId) {
  const block = store.getBlock(blockId);
  if (!block) throw Object.assign(new Error('block not found'), { status: 404 });
  if (block.kind !== 'task' && block.kind !== 'group') return block; // Agent roots / compacts have no loop to pause
  if (!['running', 'queued', 'waiting'].includes(block.status)) return block;
  if (block.kind === 'group') {
    // Pausing a parallel group pauses every active thread in it.
    const group = require('../group-manager');
    for (const childId of group.childIdsOf(block)) {
      const child = store.getBlock(childId);
      if (!child || !['running', 'queued', 'waiting'].includes(child.status) || child.inputMeta?.pausedAt) continue;
      try { await pauseBlock(childId); } catch (_) {}
    }
    try { group.syncGroup(blockId); } catch (_) {}
    return store.getBlock(blockId);
  }
  if (block.inputMeta?.pausedAt) return block;
  const entry = active.get(blockId);
  if (entry) {
    // Persist the pause intent before aborting so a child finishing at the
    // same moment never auto-resumes a parent that is on its way to paused.
    const marked = store.getBlock(blockId);
    const meta = { ...(marked?.inputMeta || {}), pauseRequestedAt: Date.now() };
    blockRunner.publishBlock(store.updateBlock(blockId, { inputMeta: meta }));
    entry.controller.abort(pauseReason());
    await entry.promise.catch(() => {});
  }
  const fresh = store.getBlock(blockId);
  if (!fresh) return null;
  if (fresh.status === 'done' || fresh.status === 'error') {
    if (fresh.inputMeta?.pauseRequestedAt || fresh.inputMeta?.pausedAt) {
      const meta = { ...(fresh.inputMeta || {}) };
      delete meta.pauseRequestedAt;
      delete meta.pausedAt;
      const cleaned = store.updateBlock(blockId, { inputMeta: meta });
      blockRunner.publishBlock(cleaned);
      return cleaned;
    }
    return fresh;
  }
  return markBlockPaused(blockId, fresh);
}

// Restart an errored / cancelled (including paused) task from its latest loop
// conversation: reset verification bookkeeping, queue it with a restart marker,
// then let buildRestartRuntime replay the last recorded model round (or continue
// after its completed tool round).
async function restartBlock(blockId) {
  const block = store.getBlock(blockId);
  if (!block) throw Object.assign(new Error('block not found'), { status: 404 });
  if (block.kind === 'group') {
    // Restarting a parallel group restarts every failed / cancelled / paused
    // thread inside it; once all are done again the group re-packages results.
    const group = require('../group-manager');
    const ids = new Set(group.childIdsOf(block));
    for (const id of group.failedTaskIdsForGroup?.(block) || []) ids.add(id);
    for (const childId of ids) {
      const child = store.getBlock(childId);
      if (!child || !['error', 'cancelled'].includes(child.status) || active.has(child.id)) continue;
      try { await restartBlock(childId); } catch (_) {}
    }
    try { group.syncGroup(blockId); } catch (_) {}
    await new Promise(resolve => setImmediate(resolve));
    return store.getBlock(blockId);
  }
  if (block.kind !== 'task') throw Object.assign(new Error('only task blocks can be restarted'), { status: 400 });
  if (active.has(blockId)) throw Object.assign(new Error('block is already running'), { status: 409 });
  if (!['error', 'cancelled'].includes(block.status)) {
    throw Object.assign(new Error('block is not in a restartable state'), { status: 409 });
  }
  const before = store.getBlock(blockId);
  const resetMeta = { ...(before.inputMeta || {}) };
  resetMeta.verifyAttempts = 0;
  resetMeta.pipelinePhase = 'working';
  delete resetMeta.parallelMergeAttempts;
  store.updateBlock(blockId, { inputMeta: resetMeta });
  const fresh = store.getBlock(blockId);
  const meta = { ...(fresh.inputMeta || {}), restartPending: true };
  delete meta.pausedAt;
  delete meta.pauseRequestedAt;
  summaryJobs.invalidateSummary(blockId);
  store.updateBlock(blockId, {
    status: 'queued',
    pending: null,
    error: null,
    endedAt: null,
    inputMeta: meta,
    summary: '',
    summaryStatus: 'pending',
    summaryTokens: 0,
    summaryTokensEstimated: 0,
    summaryGeneratedAt: null,
    summaryError: null,
    facts: [],
    keywords: [],
  });
  blockRunner.publishBlock(store.getBlock(blockId));
  publishProjects();
  start(blockId);
  await new Promise(resolve => setImmediate(resolve));
  return store.getBlock(blockId);
}

// Continue a finished fusion Orchestrator so the same node can dispatch the
// next parallel round. The node stays the same Block; its prior group was its
// parent, and a new group becomes its child (O -> W -> O -> W -> O).
async function redispatchBlock(blockId) {
  const block = store.getBlock(blockId);
  if (!block) throw Object.assign(new Error('block not found'), { status: 404 });
  if (block.kind !== 'task') throw Object.assign(new Error('only task blocks can redispatch'), { status: 400 });
  if (active.has(blockId)) throw Object.assign(new Error('block is already running'), { status: 409 });
  if (String(block.inputMeta?.agentId || '') !== 'orch') {
    throw Object.assign(new Error('only Orchestrator blocks can redispatch'), { status: 400 });
  }
  if (block.status !== 'done' || block.inputMeta?.terminated) {
    throw Object.assign(new Error('Only a completed Orchestrator can dispatch parallel tasks again'), { status: 409 });
  }
  const meta = { ...(block.inputMeta || {}) };
  const currentGroupId = String(meta.dispatchGroupId || '').trim();
  if (currentGroupId) throw Object.assign(new Error('This Orchestrator has already dispatched follow-up parallel tasks'), { status: 409 });
  const childGroup = store.listBlocks(block.conversationId, { compact: true })
    .find(item => item && item.kind === 'group' && item.parentBlockId === block.id);
  if (childGroup) throw Object.assign(new Error('This Orchestrator has already dispatched follow-up parallel tasks'), { status: 409 });
  delete meta.pausedAt;
  delete meta.pauseRequestedAt;
  delete meta.restartPending;
  delete meta.goalLoopGuard;
  meta.redispatchRequested = true;
  meta.pipelinePhase = 'working';
  summaryJobs.invalidateSummary(blockId);
  store.updateBlock(blockId, { inputMeta: meta, pending: null, error: null, endedAt: null });
  blockRunner.publishBlock(store.getBlock(blockId));
  publishProjects();
  const message = 'Based on the latest state of the current branch, call dispatch_tasks again to dispatch the next round of parallel tasks.';
  const run = continueBlock(blockId, message);
  if (run && typeof run.catch === 'function') run.catch(error => console.error('redispatch continuation failed:', error?.message || error));
  await new Promise(resolve => setImmediate(resolve));
  return store.getBlock(blockId);
}

// Delete a block together with every downstream block in its conversation
// (parent-chain descendants). Active work in that subtree is aborted first.
async function deleteBlock(blockId) {
  const cascade = store.collectBlockCascade(blockId);
  if (!cascade) throw Object.assign(new Error('block not found'), { status: 404 });
  const { block, ids } = cascade;
  if (block.kind === 'agent') throw Object.assign(new Error('agent node cannot be deleted'), { status: 400 });
  const convRow = store.getConversationRow(block.conversationId);
  const projectId = convRow?.project_id || null;
  // Deleting a background node stops its service instead of leaving an
  // orphan process behind; the dock's stop action removes its record too.
  try {
    const processTools = require('../tools/legacy/process');
    for (const id of ids) {
      const item = store.getBlock(id);
      if (item?.kind === 'background') processTools.stopBackgroundBlock(id);
    }
  } catch (_) {}
  for (const id of ids) deleting.add(id);
  try {
    const waitActive = async () => {
      const entries = [];
      for (const id of ids) {
        const entry = active.get(id);
        if (entry) entries.push(entry);
      }
      if (!entries.length) return;
      for (const entry of entries) entry.controller.abort();
      await Promise.allSettled(entries.map(entry => entry.promise));
    };
    await waitActive();
    await waitActive();
    for (const id of ids) toolRunner.cancelInflightForBlock(id);
    await Promise.allSettled(ids.map(id => processGuard.cleanupBlock(id)));

    for (const id of ids) summaryJobs.invalidateSummary(id);
    store.deleteBlocks(ids);
    try { workIndex.removeBlocks(ids); } catch (_) {}
    try { board.clearBlocks(ids); } catch (_) {}
    updateConversationLifecycle(block.conversationId);
    const conversation = store.getConversation(block.conversationId);
    events.publish({
      type: 'blocks.deleted',
      blockIds: ids,
      conversationId: block.conversationId,
      projectId,
      conversation,
    });
    publishProjects();
    return {
      blockIds: ids,
      conversationId: block.conversationId,
      projectId,
      conversation,
    };
  } finally {
    for (const id of ids) deleting.delete(id);
  }
}

function init() {
  if (booted) return;
  // Waiting blocks pause until the user resolves them; running blocks (and
  // Blocks previously interrupted by a restart) resume automatically by
  // rewinding their unfinished round and issuing a fresh LLM request.
  for (const block of store.listBlocksWithStatus('waiting')) {
    events.publish({ type: 'block', block });
    const pending = block.pending;
    if (pending?.type === 'approval' && pending.payload?.timeout) {
      // The timed-out command lived in the previous server process and is gone
      // after a restart. Resolve the stale confirmation as a timeout tool error
      // and let the model continue instead of leaving the Block waiting forever.
      setImmediate(() => {
        const fresh = store.getBlock(block.id);
        if (!fresh || fresh.status !== 'waiting' || fresh.pending?.id !== pending.id) return;
        resolveBlock(fresh.id, {
          pendingId: pending.id,
          decision: 'deny',
          auto: true,
          stale: true,
        }).catch(error => console.error('stale timeout resolve failed:', error?.message || error));
      });
    } else if (pending?.type === 'approval') {
      scheduleApprovalAutoDeny(block, pending);
    }
  }
  booted = true;
  events.scheduleProjects();
  // Legacy tasks left waiting on the removed MergeManager queue: their model
  // work is already done, so release them as completed. Parallel thread
  // branches are merged by the fusion Orchestrator from now on.
  const legacyWaitPhases = new Set(['pending-merge', 'merging', 'ready']);
  for (const block of store.listBlocksWithStatus('running')) {
    if (!legacyWaitPhases.has(String(block.inputMeta?.pipelinePhase || ''))) continue;
    const meta = { ...(block.inputMeta || {}) };
    delete meta.pauseRequestedAt;
    delete meta.pausedAt;
    delete meta.restartPending;
    meta.pipelinePhase = 'delegated';
    meta.delegatedMerge = true;
    store.updateBlock(block.id, { status: 'done', error: null, inputMeta: meta, endedAt: block.endedAt || Date.now() });
    const updated = store.getBlock(block.id);
    if (updated) {
      blockRunner.publishBlock(updated);
      notifyTerminal(updated);
    }
  }
  const resumable = [
    ...store.listBlocksWithStatus('running'),
    ...store.listBlocksWithStatus('error').filter(block => block.error === 'interrupted by restart'),
  ].filter(block => !legacyWaitPhases.has(String(block.inputMeta?.pipelinePhase || '')));
  for (const block of resumable) resumeRunning(block.id);
  for (const block of store.listBlocksWithStatus('queued')) startIfReady(block.id);
  // Rebuild the work index for existing terminal Blocks, refresh archive
  // tiers, and resume summary jobs in the background so startup is instant.
  setImmediate(() => {
    try { workIndex.backfill(); workIndex.updateTiers(); } catch (error) {
      console.error('work index init failed:', error?.message || error);
    }
    try { summaryJobs.recoverPending(); } catch (_) {}
  });
}

module.exports = {
  init,
  startIfReady,
  resumeRunning,
  continueBlock,
  isActive: blockId => active.has(blockId),
  notifyTerminal,
  publishProjects,
  updateConversationLifecycle,
  autoResumeTimedOutCall,
  resolveBlock,
  scheduleApprovalAutoDeny,
  scheduleTimeoutReminder,
  clearApprovalTimer,
  clearTimeoutReminder,
  cancelBlock,
  terminateBlock,
  pauseBlock,
  restartBlock,
  redispatchBlock,
  deleteBlock,
};
