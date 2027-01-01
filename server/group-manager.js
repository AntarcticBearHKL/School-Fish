'use strict';

// Parallel task groups ("folder" nodes):
//   A Worker task calls dispatch_tasks -> a new kind='group' Block is inserted
//   as its child in the chain. The group contains N normal task Blocks (one
//   per dispatched subtask). Every subtask forks its own worktree from the
//   orchestrator's branch and finishes there; the next Orchestrator node owns
//   merging all child branches itself (LLM tool calls, no fixed merge command).
//   When every subtask is done, all their results are packed into one text
//   Block result; the next normal task node is created automatically as the
//   group's child with that packed text as its input (context = orchestrator
//   transcript + packed results + normal model loop).
const store = require('./store');
const events = require('./engine/events');
const worktrees = require('./worktrees');
const gitOps = require('./git-ops');
const agents = require('./agents');

const pendingSync = new Set();
const completing = new Set();
let initialized = false;

function publishBlock(block) {
  if (block) events.publish({ type: 'block', block });
}

function clipText(value, max) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function firstLine(value, max = 60) {
  const line = String(value || '').split(/\r?\n/).map(part => part.trim()).find(Boolean) || '';
  return clipText(line, max);
}

function normalizeTasks(args) {
  const raw = Array.isArray(args?.tasks) ? args.tasks : (typeof args?.tasks === 'string' ? [args.tasks] : []);
  if (!raw.length) throw Object.assign(new Error('tasks must be a non-empty array of subtasks'), { status: 400 });
  return raw.map((item, index) => {
    const source = typeof item === 'string' ? { input: item } : (item && typeof item === 'object' ? item : {});
    const input = String(source.input ?? source.prompt ?? source.task ?? '').trim();
    if (!input) throw Object.assign(new Error(`tasks[${index}].input is required`), { status: 400 });
    const title = clipText(source.title, 80) || firstLine(input, 40) || `Subtask ${index + 1}`;
    const rawGoalIds = Array.isArray(source.goalIds) ? source.goalIds
      : source.goalIds ? [source.goalIds]
        : Array.isArray(source.goalId) ? source.goalId
          : source.goalId ? [source.goalId] : [];
    const goalIds = [...new Set(rawGoalIds.map(value => String(value ?? '').trim()).filter(Boolean))];
    const rawDeps = Array.isArray(source.dependsOn) ? source.dependsOn
      : Array.isArray(source.depends_on) ? source.depends_on
      : source.dependsOn != null ? [source.dependsOn] : [];
    const dependsOn = rawDeps.map(value => String(value ?? '').trim()).filter(Boolean);
    return { title, input, goalIds, dependsOn };
  });
}

// Resolve dependsOn references (1-based indexes or titles) to sibling indexes.
function resolveTaskDependencies(items) {
  const titleIndex = new Map();
  items.forEach((item, index) => {
    const key = String(item.title || '').trim().toLowerCase();
    if (key && !titleIndex.has(key)) titleIndex.set(key, index);
  });
  return items.map((item, index) => {
    const set = new Set();
    for (const raw of item.dependsOn || []) {
      const value = String(raw ?? '').trim();
      if (!value) continue;
      let target = -1;
      if (/^\d+$/.test(value)) target = Number(value) - 1;
      else target = titleIndex.has(value.toLowerCase()) ? titleIndex.get(value.toLowerCase()) : -1;
      if (!Number.isInteger(target) || target < 0 || target >= items.length) {
        throw Object.assign(new Error(`tasks[${index}].dependsOn references a task that does not exist: ${value}`), { status: 400 });
      }
      if (target === index) throw Object.assign(new Error(`tasks[${index}].dependsOn cannot reference itself`), { status: 400 });
      set.add(target);
    }
    return [...set];
  });
}

function groupMetaOf(group) {
  return group?.inputMeta?.group || {};
}

function childIdsOf(group) {
  const ids = Array.isArray(groupMetaOf(group).childIds) ? groupMetaOf(group).childIds : [];
  return ids.map(String).filter(Boolean);
}

function collectFailedTasks(task, out, seen) {
  if (!task || seen.has(task.id)) return;
  seen.add(task.id);
  if (branchState(task) !== 'failed') return;
  if (task.status === 'error' || (task.status === 'cancelled' && !isPaused(task))) {
    out.push(task.id);
    return;
  }
  const groupId = String(task.inputMeta?.dispatchGroupId || '').trim();
  if (!groupId) { out.push(task.id); return; }
  const group = store.getBlock(groupId);
  if (!group) return;
  const before = out.length;
  for (const child of groupChildren(group)) collectFailedTasks(child, out, seen);
  if (out.length > before) return;
  const gm = groupMetaOf(group);
  let next = gm.nextBlockId ? store.getBlock(gm.nextBlockId) : null;
  if (!next) next = findExistingNext(groupId, group.conversationId);
  if (next) collectFailedTasks(next, out, seen);
}

// Leaf tasks that must be restarted to recover a failed parallel group,
// including failures inside a thread's nested parallel group / next node.
function failedTaskIdsForGroup(group) {
  const out = [];
  const seen = new Set();
  for (const child of groupChildren(group)) collectFailedTasks(child, out, seen);
  return [...new Set(out)];
}

function groupChildren(group) {
  return childIdsOf(group).map(id => store.getBlock(id, { compact: true })).filter(Boolean);
}

function isPaused(block) {
  const meta = block?.inputMeta || {};
  return meta.pausedAt != null || meta.pauseRequestedAt != null;
}

function isTerminal(block) {
  if (!block) return false;
  if (block.status === 'done' || block.status === 'error') return true;
  return block.status === 'cancelled' && !isPaused(block);
}

function isTerminatedGroup(group) {
  return !!(group?.inputMeta?.terminated || group?.inputMeta?.terminateRequestedAt);
}

// Effective state of a chain branch: a thread that dispatched a nested group
// is not finished until that nested group's next node has also finished (and
// merged its worktree back into the thread's target branch).
function branchState(task, seen = new Set()) {
  if (!task) return 'failed';
  if (task.status === 'error') return 'failed';
  if (task.status === 'cancelled') return isPaused(task) ? 'paused' : 'failed';
  if (task.status !== 'done') return task.status === 'queued' ? 'queued' : 'running';
  const groupId = String(task.inputMeta?.dispatchGroupId || '').trim();
  if (!groupId || seen.has(task.id)) return 'done';
  const nextSeen = new Set(seen);
  nextSeen.add(task.id);
  const group = store.getBlock(groupId, { compact: true });
  if (!group || group.kind !== 'group') return 'done';
  const kids = groupChildren(group);
  if (!kids.length) return group.status === 'error' ? 'failed' : 'running';
  const states = kids.map(kid => branchState(kid, new Set(nextSeen)));
  if (states.some(state => state === 'failed')) return 'failed';
  if (states.some(state => state !== 'done')) return 'running';
  const gm = groupMetaOf(group);
  let next = gm.nextBlockId ? store.getBlock(gm.nextBlockId, { compact: true }) : null;
  if (!next) next = findExistingNext(groupId, group.conversationId);
  if (!next) return group.status === 'error' ? 'failed' : 'running';
  return branchState(next, nextSeen);
}

function branchResult(task) {
  let current = task;
  const seen = new Set();
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    const groupId = String(current.inputMeta?.dispatchGroupId || '').trim();
    if (!groupId) return String(current.result || '').trim();
    const group = store.getBlock(groupId);
    const gm = group ? groupMetaOf(group) : {};
    let next = gm.nextBlockId ? store.getBlock(gm.nextBlockId) : null;
    if (!next && group) next = findExistingNext(groupId, group.conversationId);
    if (!next) return String(current.result || '').trim();
    current = next;
  }
  return String(task?.result || '').trim();
}

function countChildren(children) {
  const counts = { total: children.length, done: 0, running: 0, queued: 0, failed: 0, paused: 0 };
  for (const child of children) {
    if (!child) continue;
    const state = branchState(child);
    if (state === 'done') counts.done += 1;
    else if (state === 'queued') counts.queued += 1;
    else if (state === 'running') counts.running += 1;
    else if (state === 'failed') counts.failed += 1;
    else if (state === 'paused') counts.paused += 1;
  }
  return counts;
}

function findExistingNext(groupId, conversationId) {
  const blocks = store.listBlocks(conversationId, { compact: true });
  return blocks.find(block => block.kind === 'task' && String(block.inputMeta?.groupResultOf || '') === String(groupId)) || null;
}

// Each parallel subtask becomes its own input line/entry for the next node:
// one entry = that subtask's original input + its status/branch/merge + final
// result. The next node receives all entries as separate user inputs (one per
// parallel input) instead of a single merged blob.
function buildGroupInputs(group, children) {
  const meta = group.inputMeta || {};
  return children.map((child, index) => {
    const cm = child.inputMeta || {};
    const title = cm.title || firstLine(child.input, 40) || `Subtask ${index + 1}`;
    const branch = cm.worktreeBranch || (cm.worktreeId ? worktrees.branchNameFor(cm.worktreeId) : '');
    const state = branchState(child);
    const statusLabel = state === 'done' ? 'Done' : state === 'failed' ? (child.status === 'cancelled' ? 'Cancelled' : 'Failed') : state === 'paused' ? 'Paused' : 'In Progress';
    const taskInput = String(child.input || '').trim();
    const result = branchResult(child);
    const error = String(child.error || '').trim();
    let header = `Input ${index + 1} · [${statusLabel}] ${title} (${child.id})${branch ? ` · ${branch}` : ''}`;
    if (cm.mergedMain) header += ` · merged into ${meta.worktreeBranch || 'parent branch'} @ ${String(cm.mergedMain).slice(0, 7)}`;
    const lines = [header, `Task: ${taskInput || '(no input)'}`];
    if (result) lines.push('Result:', result);
    else if (error) lines.push(`Error: ${error}`);
    else lines.push('Result: (no text result)');
    return {
      index: index + 1,
      blockId: child.id,
      title,
      input: taskInput,
      status: child.status,
      branch,
      mergedMain: String(cm.mergedMain || ''),
      result,
      error,
      text: lines.join('\n'),
    };
  });
}

function buildGroupResultText(group, children) {
  const states = children.map(child => branchState(child));
  const done = states.filter(state => state === 'done').length;
  const failed = states.filter(state => state === 'failed').length;
  const inputs = buildGroupInputs(group, children);
  const lines = [`[Parallel Task Results] Total ${children.length}: ${done} done / ${failed} failed`];
  for (const item of inputs) {
    lines.push(item.text);
    lines.push('');
  }
  lines.push('Use all the parallel task results above to continue the remaining work; verify, fix, or integrate as needed, then provide the final Markdown report.');
  return lines.join('\n');
}

function dispatchTasks(parentBlockId, args = {}) {
  const parent = store.getBlock(parentBlockId);
  if (!parent || parent.kind !== 'task') throw Object.assign(new Error('current node is not a task block'), { status: 400 });
  if (parent.inputMeta?.workspaceMain || parent.inputMeta?.mainChainJob) {
    throw Object.assign(new Error('Main Chain only initializes, merges and publishes workspaces; create a work chain for implementation tasks'), { status: 400 });
  }
  if (parent.inputMeta?.worktreeAction) throw Object.assign(new Error('system conflict-resolution blocks cannot dispatch subtasks'), { status: 400 });
  const parentMeta = parent.inputMeta || {};

  // Idempotent for a dispatch that already created its group (e.g. crash
  // recovery right after the tool executed).
  if (parentMeta.dispatchGroupId) {
    const existing = store.getBlock(parentMeta.dispatchGroupId);
    if (existing && existing.kind === 'group') {
      const gm = groupMetaOf(existing);
      return {
        ok: true,
        groupId: existing.id,
        count: gm.total || childIdsOf(existing).length,
        total: gm.total || childIdsOf(existing).length,
        message: `Parallel task node already exists (${existing.id}) with ${gm.total || childIdsOf(existing).length} subtasks. The bundled results will be handed to the next node for processing.`,
      };
    }
  }

  const items = normalizeTasks(args);
  const dependencyIndexes = resolveTaskDependencies(items);
  // Lazy require avoids a module cycle (worktree-pipeline requires dispatch helpers).
  const pipeline = require('./worktree-pipeline');
  const ctx = pipeline.contextForTask(parent);
  if (!ctx?.project) throw Object.assign(new Error('project not found for current node'), { status: 400 });
  // Safety net: when the orchestrator omits goalIds entirely but this chain
  // owns exactly one claimed goal, link the dispatched subtasks to it so the
  // goal board always shows the execution tasks of its goal.
  if (items.length && items.every(item => !item.goalIds.length)) {
    try {
      const chain = store.getChain(parent.id, { compact: true }) || [];
      const root = chain.find(block => block && block.kind === 'agent' && !block.inputMeta?.mainChain && !block.inputMeta?.workspaceMain);
      if (root) {
        const claimed = store.listGoals({ projectId: ctx.project.id, statuses: ['doing'], limit: 2000 })
          .filter(goal => goal.claimedByChainId === root.id);
        if (claimed.length === 1) {
          for (const item of items) item.goalIds = [claimed[0].id];
        }
      }
    } catch (_) {}
  }
  // Goal links are project-shared: a chain may link any real goal of the
  // current project (normally the goal(s) it claimed on the shared board).
  // Other chains' open goals are not this chain's responsibility.
  const goalById = new Map(store.listGoals({ projectId: ctx.project.id, limit: 2000 }).map(goal => [goal.id, goal]));
  for (let i = 0; i < items.length; i += 1) {
    for (const goalId of items[i].goalIds) {
      const goal = goalById.get(goalId);
      if (!goal || goal.projectId !== ctx.project.id) {
        throw Object.assign(new Error(`tasks[${i}].goalIds references a goal that does not exist or does not belong to the current project: ${goalId}`), { status: 400 });
      }
      if (goal.testBundleWorkspaceId && goal.testBundleWorkspaceId !== parent.conversationId) {
        throw Object.assign(new Error(`Goal ${goalId} is in test bundle "${goal.testBundle}", which is locked to workspace ${goal.testBundleWorkspaceId}; only chains in that workspace may work on it`), { status: 400 });
      }
    }
  }
  if (!ctx.path || !ctx.worktreeId) throw Object.assign(new Error('current node has no worktree to fork subtasks from'), { status: 400 });
  // A fusion Orchestrator must merge every branch of its previous parallel
  // round itself before it is allowed to dispatch the next round.
  const previousGroupId = String(parentMeta.groupResultOf || '').trim();
  if (previousGroupId) {
    const head = gitOps.revParse(ctx.path, 'HEAD');
    if (head) {
      const missing = [];
      const previousThreads = store.listBlocks(parent.conversationId, { compact: true })
        .filter(item => item && item.kind === 'task' && String(item.inputMeta?.threadGroupId || '') === previousGroupId);
      for (const child of previousThreads) {
        const cm = child.inputMeta || {};
        if (cm.mergedMain) continue;
        const branch = cm.worktreeBranch || (cm.worktreeId ? worktrees.branchNameFor(cm.worktreeId) : '');
        if (!branch) continue;
        const tip = gitOps.revParse(ctx.path, `refs/heads/${branch}`) || '';
        if (tip && gitOps.isAncestor(ctx.path, tip, head)) continue;
        missing.push(branch);
      }
      if (missing.length) {
        throw Object.assign(new Error(`Parallel sub-branches have not all been merged yet: ${missing.join(', ')}. First run git merge for all sub-branches on the current branch and resolve conflicts before dispatching the next round of tasks.`), { status: 409 });
      }
    }
  }
  const parentBranch = ctx.branch || worktrees.branchNameFor(ctx.worktreeId);

  // Freeze everything the parent has done so far into one snapshot commit so
  // every forked subtask starts from exactly the same code state.
  const snapshot = gitOps.commitAll(ctx.path, `TMF: snapshot before dispatch (${parent.id})`);
  if (snapshot.error) throw Object.assign(new Error(`snapshot commit failed: ${snapshot.error}`), { status: 500 });
  const baseCommit = gitOps.revParse(ctx.path, 'HEAD') || snapshot.hash || '';

  // Allocate every subtask worktree from the orchestrator's branch before
  // creating blocks, so a git failure never leaves a half-created group.
  const planned = items.map(() => null);
  for (let i = 0; i < items.length; i += 1) {
    planned[i] = worktrees.resolveChildWorktree(ctx.project, ctx.projects, {
      parentMeta: {
        worktreeId: ctx.worktreeId,
        worktreeBranch: parentBranch,
        workspaceId: ctx.conv?.id || parent.conversationId || '',
        chainRootId: ctx.chainRootId || ctx.worktreeId || '',
      },
      fork: true,
    });
  }

  const ts = Date.now();
  const agentFields = parentMeta.agentId ? { agentId: parentMeta.agentId, agentName: parentMeta.agentName || parentMeta.agentId } : {};
  const groupBlock = store.createBlock({
    conversationId: parent.conversationId,
    parentBlockId: parent.id,
    kind: 'group',
    input: `Parallel Tasks · ${items.length} Subtasks`,
    skills: [],
    tools: Array.isArray(parent.tools) ? parent.tools : [],
    sender: { kind: 'agent', name: 'Parallel Tasks' },
    status: 'running',
    startedAt: ts,
    inputMeta: {
      title: 'Parallel Tasks',
      ...agentFields,
      worktreeId: ctx.worktreeId,
      worktreeBranch: parentBranch,
      workspaceId: ctx.conv?.id || parent.conversationId || '',
      chainRootId: ctx.chainRootId || ctx.worktreeId || '',
      ...worktrees.mergeTargetMeta(parentMeta),
      group: {
        orchestratorBlockId: parent.id,
        childIds: [],
        titles: items.map(item => item.title),
        total: items.length,
        done: 0,
        running: 0,
        queued: items.length,
        failed: 0,
        paused: 0,
        baseCommit,
        createdAt: ts,
        nextBlockId: '',
      },
    },
  });

  // Dispatched tasks are always executed by this project's own Worker Agent.
  const workerConfig = agents.resolveProjectAgent(ctx.project.id, 'worker');
  const created = [];
  const childIds = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const child = store.createBlock({
      conversationId: parent.conversationId,
      parentBlockId: groupBlock.id,
      kind: 'task',
      input: item.input,
      skills: [],
      tools: workerConfig.tools,
      sender: { kind: 'agent', name: 'Parallel Subtask' },
      status: 'queued',
      inputMeta: {
        title: item.title,
        // Dispatched execution nodes are always Worker Agents; the group keeps
        // the orchestrator's agentId so the auto-created result node reports
        // back as the Orchestrator.
        agentId: 'worker',
        agentKey: workerConfig.agentId,
        agentName: workerConfig.name || 'Worker',
        worktreeId: planned[i].worktreeId,
        worktreeBranch: planned[i].worktreeBranch,
        workspaceId: planned[i].workspaceId || ctx.conv?.id || parent.conversationId || '',
        chainRootId: planned[i].chainRootId || ctx.chainRootId || ctx.worktreeId || '',
        threadGroupId: groupBlock.id,
        threadIndex: i,
        orchestratorBlockId: parent.id,
        mergeTargetWorktreeId: ctx.worktreeId,
        mergeTargetBranch: parentBranch,
        ...(item.goalIds.length ? { goalIds: item.goalIds } : {}),
      },
    });
    childIds.push(child.id);
    created.push({ index: i + 1, blockId: child.id, title: item.title, worktreeId: planned[i].worktreeId, branch: planned[i].worktreeBranch });
  }

  // Link dispatched tasks to goal-board goals and resolve sibling ordering
  // dependencies (dependsOnTaskIds) after every child block id exists.
  for (let i = 0; i < childIds.length; i += 1) {
    const item = items[i];
    const depBlockIds = dependencyIndexes[i].map(index => childIds[index]).filter(Boolean);
    const child = store.getBlock(childIds[i]);
    if (child) {
      const meta = { ...(child.inputMeta || {}) };
      if (depBlockIds.length) meta.dependsOnTaskIds = depBlockIds;
      if (item.goalIds.length) meta.goalIds = item.goalIds;
      store.updateBlock(child.id, { inputMeta: meta });
    }
    for (const goalId of item.goalIds) {
      const goal = store.getGoal(goalId);
      if (!goal || goal.projectId !== ctx.project.id) continue;
      store.linkGoalTask({
        goalId,
        blockId: childIds[i],
        conversationId: parent.conversationId,
        projectId: ctx.project.id,
        title: item.title,
        orderIndex: i,
      });
    }
  }
  try { events.publish({ type: 'goals', projectId: ctx.project.id, conversationId: parent.conversationId }); } catch (_) {}

  const freshGroup = store.getBlock(groupBlock.id);
  const groupMeta = { ...(freshGroup.inputMeta?.group || {}), childIds, total: childIds.length, queued: childIds.length };
  const updatedGroup = store.updateBlock(groupBlock.id, {
    inputMeta: { ...(freshGroup.inputMeta || {}), group: groupMeta },
  });
  publishBlock(updatedGroup);
  for (const item of created) publishBlock(store.getBlock(item.blockId));
  events.scheduleProjects();

  // Start every thread right away; they are independent of the orchestrator
  // node's done state (the orchestrator freezes right after this tool round).
  setImmediate(() => {
    const lifecycle = require('./engine/lifecycle');
    for (const childId of childIds) {
      try { lifecycle.startIfReady(childId); } catch (error) { console.error('parallel thread start failed:', error); }
    }
  });

  return {
    ok: true,
    groupId: groupBlock.id,
    count: created.length,
    total: childIds.length,
    message: `Created parallel task node ${groupBlock.id} with ${created.length} subtasks. They fork from the current branch; once all complete, the results will be bundled and handed to the next Orchestrator, which will merge all sub-branches.`,
    tasks: created,
  };
}

// After the fusion Orchestrator finishes, observe which child branches are now
// ancestors of its branch HEAD: mark those threads merged (so the UI ledger
// shows ✓ and their worktrees can be cleaned) and flag remaining conflicts.
function reconcileGroupBranches(groupId, fusionBlock = null) {
  const group = store.getBlock(groupId);
  if (!group || group.kind !== 'group') return [];
  const gm = groupMetaOf(group);
  const next = fusionBlock
    || (gm.nextBlockId ? store.getBlock(gm.nextBlockId) : null)
    || findExistingNext(groupId, group.conversationId);
  const targetBlock = next || group;
  let ctx = null;
  try { ctx = require('./worktree-pipeline').contextForTask(targetBlock); } catch (_) { ctx = null; }
  if (!ctx?.path) return [];
  const head = gitOps.revParse(ctx.path, 'HEAD');
  if (!head) return [];
  const terminalNext = !next || ['done', 'error', 'cancelled'].includes(next.status);
  const conflictNow = terminalNext && !!(gitOps.mergeHead(ctx.path) || gitOps.unmergedFiles(ctx.path).length);
  const merged = [];
  const children = groupChildren(group);
  for (const child of children) {
    const cm = child.inputMeta || {};
    if (cm.mergedMain) continue;
    const branch = cm.worktreeBranch || (cm.worktreeId ? worktrees.branchNameFor(cm.worktreeId) : '');
    if (!branch) continue;
    const tip = gitOps.revParse(ctx.path, `refs/heads/${branch}`) || '';
    if (tip && gitOps.isAncestor(ctx.path, tip, head)) {
      const meta = { ...cm, mergedMain: head, mergedBranch: ctx.branch || '', pipelinePhase: 'merged' };
      delete meta.mergeConflict;
      const updated = store.updateBlock(child.id, { inputMeta: meta });
      publishBlock(updated);
      merged.push(child.id);
    } else if (terminalNext) {
      const hasConflict = !!conflictNow;
      if (!!cm.mergeConflict !== hasConflict) {
        const meta = { ...cm };
        if (hasConflict) meta.mergeConflict = true;
        else delete meta.mergeConflict;
        publishBlock(store.updateBlock(child.id, { inputMeta: meta }));
      }
    }
  }
  try { cleanupMergedChildWorktrees(store.getBlock(groupId), groupChildren(store.getBlock(groupId))); } catch (_) {}
  return merged;
}

// Once every parallel branch has merged back into the orchestrator branch,
// delete the merged subtask worktree folders/branches. A nested thread's
// worktree is only released when its whole branch (including nested next
// node) is done and merged; the orchestrator's own worktree is never touched.
function cleanupMergedChildWorktrees(group, children) {
  if (!group || !Array.isArray(children) || !children.length) return [];
  const meta = group.inputMeta || {};
  const gm = groupMetaOf(group);
  const parent = gm.orchestratorBlockId ? store.getBlock(gm.orchestratorBlockId) : null;
  const groupWorktreeId = String(meta.worktreeId || parent?.inputMeta?.worktreeId || '').trim();
  if (!groupWorktreeId) return [];
  const convRow = store.getConversationRow(group.conversationId);
  const project = convRow ? store.getProject(convRow.project_id) : null;
  if (!project) return [];
  const projects = store.listProjects();
  const blocks = store.listBlocks(group.conversationId, { includeCompacted: true, compact: true });
  const removed = [];
  for (const child of children) {
    if (!child || branchState(child) !== 'done') continue;
    const cm = child.inputMeta || {};
    // Never drop an unmerged child branch: delegated branches wait until the
    // fusion Orchestrator has actually merged them (mergedMain written above).
    if (!cm.mergedMain) continue;
    const wtId = String(cm.worktreeId || '').trim();
    if (!wtId || wtId === groupWorktreeId || cm.worktreeCleaned === true) continue;
    const activeRefs = blocks.filter(block => {
      if (!block || block.id === child.id || block.inputMeta?.worktreeCleaned === true) return false;
      if (['done', 'error', 'cancelled'].includes(block.status)) return false;
      const bm = block.inputMeta || {};
      return [bm.worktreeId, bm.mergeTargetWorktreeId, bm.targetWorktreeId].some(value => String(value || '').trim() === wtId);
    });
    if (activeRefs.length) continue;
    let ok = false;
    try {
      ok = worktrees.removeWorktreeById(project, projects, wtId, cm.worktreeBranch || '', cm.workspaceId || group.conversationId || '');
    } catch (error) {
      console.error(`parallel worktree cleanup failed for ${wtId}:`, error?.message || error);
    }
    if (!ok) continue;
    for (const block of blocks) {
      const bm = block.inputMeta || {};
      if (String(bm.worktreeId || '').trim() !== wtId || bm.worktreeCleaned === true) continue;
      const updated = store.updateBlock(block.id, { inputMeta: { ...bm, worktreeCleaned: true } });
      if (updated) publishBlock(updated);
    }
    removed.push(wtId);
  }
  if (removed.length) {
    try { require('./sandbox').pruneOrphanAcls().catch(() => {}); } catch (_) {}
  }
  return removed;
}

/* ---------------- group status / completion ---------------- */

function scheduleGroupSync(groupId) {
  if (!groupId) return;
  pendingSync.add(groupId);
  setImmediate(() => {
    const id = groupId;
    if (!pendingSync.has(id)) return;
    pendingSync.delete(id);
    try { syncGroup(id); } catch (error) { console.error('parallel group sync failed:', error); }
  });
}

function scheduleComplete(groupId) {
  if (!groupId) return;
  setImmediate(() => {
    completeGroup(groupId).catch(error => console.error('parallel group completion failed:', error));
  });
}

function syncGroup(groupId) {
  const group = store.getBlock(groupId);
  if (!group || group.kind !== 'group') return null;
  const meta = group.inputMeta || {};
  const current = groupMetaOf(group);
  const children = groupChildren(group);
  const counts = countChildren(children);
  const nextStatus = (counts.total > 0 && counts.done === counts.total)
    ? 'done'
    : (counts.failed > 0 ? 'error' : 'running');
  const nextMeta = {
    ...meta,
    group: {
      ...current,
      childIds: children.map(child => child.id),
      total: counts.total,
      done: counts.done,
      running: counts.running,
      queued: counts.queued,
      failed: counts.failed,
      paused: counts.paused,
    },
  };
  const nextError = nextStatus === 'error' ? `${counts.failed} parallel tasks failed` : null;
  let nextEndedAt = group.endedAt;
  if (nextStatus === 'running') nextEndedAt = null;
  else if (!nextEndedAt) nextEndedAt = Date.now();

  // A finished group with its next node already created is final; only keep
  // counters fresh if an ignored late retry changes something.
  const nextExists = current.nextBlockId ? store.getBlock(current.nextBlockId) : null;
  if (nextExists && group.status === 'done' && nextStatus === 'done') {
    const changed = current.total !== counts.total || current.done !== counts.done || current.running !== counts.running
      || current.queued !== counts.queued || current.failed !== counts.failed || current.paused !== counts.paused;
    if (!changed) return group;
    const updated = store.updateBlock(groupId, { inputMeta: nextMeta });
    publishBlock(updated);
    return updated;
  }

  const statusChanged = group.status !== nextStatus;
  const metaChanged = JSON.stringify(meta.group || {}) !== JSON.stringify(nextMeta.group);
  let updated = group;
  if (statusChanged || metaChanged || (group.error || null) !== nextError || (group.endedAt || null) !== (nextEndedAt || null)) {
    updated = store.updateBlock(groupId, {
      status: nextStatus,
      error: nextError,
      endedAt: nextEndedAt,
      inputMeta: nextMeta,
    });
    publishBlock(updated);
    if (statusChanged) {
      try { require('./engine/lifecycle').updateConversationLifecycle(group.conversationId); } catch (_) {}
    }
  }
  if (nextStatus === 'done' && !isTerminatedGroup(group) && !isTerminatedGroup(updated)
    && !(current.nextBlockId && store.getBlock(current.nextBlockId))) {
    scheduleComplete(groupId);
  }
  return updated;
}

async function completeGroup(groupId) {
  if (completing.has(groupId)) return null;
  completing.add(groupId);
  try {
    const group = store.getBlock(groupId);
    if (!group || group.kind !== 'group') return null;
    if (isTerminatedGroup(group)) return null;
    const meta = group.inputMeta || {};
    const gm = groupMetaOf(group);
    if (gm.nextBlockId && store.getBlock(gm.nextBlockId)) return null;
    const children = groupChildren(group);
    if (!children.length || children.some(child => branchState(child) !== 'done')) return null;
    cleanupMergedChildWorktrees(group, children);

    const ts = Date.now();
    const inputs = buildGroupInputs(group, children);
    const text = buildGroupResultText(group, children);
    const joinedInput = inputs.map(item => item.text).join('\n\n');
    const counts = countChildren(children);
    let next = findExistingNext(groupId, group.conversationId);
    if (!next) {
      next = store.createBlock({
        conversationId: group.conversationId,
        parentBlockId: group.id,
        kind: 'task',
        input: joinedInput,
        skills: [],
        tools: Array.isArray(group.tools) ? group.tools : [],
        sender: { kind: 'agent', name: 'Parallel Tasks' },
        status: 'queued',
        inputMeta: {
          title: 'Process Parallel Results',
          ...(meta.agentId ? { agentId: meta.agentId, agentName: meta.agentName || meta.agentId } : {}),
          worktreeId: meta.worktreeId || '',
          worktreeBranch: meta.worktreeBranch || '',
          workspaceId: meta.workspaceId || group.conversationId || '',
          chainRootId: meta.chainRootId || meta.worktreeId || '',
          ...worktrees.mergeTargetMeta(meta),
          groupResultOf: groupId,
          groupInputs: inputs,
        },
      });
    }

    const nextMeta = {
      ...meta,
      group: {
        ...gm,
        ...counts,
        packagedAt: ts,
        nextBlockId: next.id,
      },
    };
    const updatedGroup = store.updateBlock(groupId, {
      status: 'done',
      error: null,
      result: text,
      endedAt: ts,
      inputMeta: nextMeta,
    });
    publishBlock(updatedGroup);
    publishBlock(next);
    events.scheduleProjects();
    try { require('./engine/lifecycle').updateConversationLifecycle(group.conversationId); } catch (_) {}
    // Start the normal next node now that its parent group is done.
    setImmediate(() => {
      try { require('./engine/lifecycle').startIfReady(next.id); } catch (error) { console.error('parallel next node start failed:', error); }
    });
    return next;
  } finally {
    completing.delete(groupId);
  }
}

function ensureOrchestratorDone(group) {
  const gm = groupMetaOf(group);
  const orchId = String(gm.orchestratorBlockId || '');
  const orch = orchId ? store.getBlock(orchId, { compact: true }) : null;
  if (!orch || orch.kind !== 'task' || orch.status === 'done') return;
  const blockRunner = require('./engine/block-runner');
  const lifecycle = require('./engine/lifecycle');
  const meta = { ...(orch.inputMeta || {}), dispatchGroupId: group.id, pipelinePhase: 'dispatched' };
  delete meta.mergedMain;
  delete meta.verifyAttempts;
  delete meta.pausedAt;
  delete meta.pauseRequestedAt;
  delete meta.restartPending;
  const titles = Array.isArray(gm.titles) ? gm.titles : [];
  const total = Number(gm.total) || titles.length;
  const lines = [`Dispatched ${total} parallel tasks. Parallel task node: ${group.id}.`];
  if (titles.length) lines.push(titles.map((title, index) => `${index + 1}. ${title}`).join('\n'));
  lines.push('Subtasks are running in parallel; once all complete, the results will be bundled and handed to the next Orchestrator for merging and handling.');
  const summary = lines.join('\n');
  store.updateBlock(orch.id, { inputMeta: meta, result: summary });
  const finalBlock = blockRunner.markBlockTerminal(orch.id, 'done', { result: summary, endedAt: Date.now() });
  try { lifecycle.notifyTerminal(finalBlock); } catch (_) {}
}

function recover() {
  let groups = [];
  try { groups = store.listGroupBlocks(); } catch (_) { groups = []; }
  for (const group of groups) {
    try { ensureOrchestratorDone(group); } catch (error) { console.error('orchestrator recovery failed:', error); }
    try { syncGroup(group.id); } catch (error) { console.error('parallel group recovery failed:', error); }
    try {
      const fresh = store.getBlock(group.id);
      const gm = groupMetaOf(fresh);
      const next = (gm.nextBlockId ? store.getBlock(gm.nextBlockId) : null) || findExistingNext(group.id, fresh.conversationId);
      const terminalNext = !!(next && ['done', 'error', 'cancelled'].includes(next.status));
      // Historical finished groups were already reconciled when they ended;
      // only repair groups that are still active or lack a terminal next node.
      const needsRepair = fresh.status !== 'done' || !terminalNext;
      if (needsRepair && terminalNext) reconcileGroupBranches(group.id, next);
      const after = store.getBlock(group.id);
      const children = groupChildren(after);
      const needsCleanup = children.some(child => {
        const cm = child.inputMeta || {};
        return cm.mergedMain && cm.worktreeCleaned !== true;
      });
      if (needsRepair && needsCleanup && !isTerminatedGroup(after) && children.length && children.every(child => branchState(child) === 'done')) {
        cleanupMergedChildWorktrees(after, children);
      }
    } catch (error) { console.error('parallel worktree cleanup recovery failed:', error); }
  }
}

function init() {
  if (initialized) return;
  initialized = true;
  events.subscribe(event => {
    if (event?.type === 'blocks.deleted' || event?.type === 'blocks.archived') {
      for (const group of store.listGroupBlocks()) scheduleGroupSync(group.id);
      return;
    }
    if (event?.type !== 'block') return;
    const block = event.block;
    if (!block || (block.kind !== 'task' && block.kind !== 'group')) return;
    // A fusion Orchestrator finished: observe which parallel child branches it
    // merged into its branch and update the UI ledger / worktree cleanup.
    if (block.kind === 'task' && ['done', 'error', 'cancelled'].includes(block.status)) {
      let fusionGroupId = String(block.inputMeta?.groupResultOf || '').trim();
      if (!fusionGroupId && !block.inputMeta?.threadGroupId && block.parentBlockId) {
        const parent = store.getBlock(block.parentBlockId);
        if (parent && parent.kind === 'group') fusionGroupId = parent.id;
      }
      if (fusionGroupId) {
        setImmediate(() => {
          try { reconcileGroupBranches(fusionGroupId, block); } catch (error) { console.error('parallel merge reconcile failed:', error); }
        });
      }
    }
    const groupIds = new Set();
    if (block.kind === 'group') groupIds.add(block.id);
    if (block.kind === 'task' && block.inputMeta?.threadGroupId) groupIds.add(block.inputMeta.threadGroupId);
    // Any change in a nested subtask / delegated next node must wake every
    // ancestor parallel group so it waits for nested branches before merging.
    let current = block;
    const seen = new Set();
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      const parentId = current.parentBlockId;
      if (!parentId) break;
      const parent = store.getBlock(parentId);
      if (!parent) break;
      if (parent.kind === 'group') groupIds.add(parent.id);
      current = parent;
    }
    for (const groupId of groupIds) scheduleGroupSync(groupId);
  });
  // Group recovery runs git reconciliation / cleanup across every historical
  // parallel group; keep it off the startup critical path so the HTTP server
  // (and the Electron window) becomes available immediately.
  setImmediate(() => {
    try { recover(); } catch (error) { console.error('parallel group recovery failed:', error?.message || error); }
  });
}

module.exports = {
  init,
  dispatchTasks,
  syncGroup,
  scheduleGroupSync,
  groupChildren,
  childIdsOf,
  failedTaskIdsForGroup,
  reconcileGroupBranches,
  cleanupMergedChildWorktrees,
  isPaused,
  isTerminal,
};
