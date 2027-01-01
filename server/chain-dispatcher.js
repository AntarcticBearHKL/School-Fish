'use strict';

// Capacity-aware goal dispatcher. Workspaces are execution environments with a
// per-workspace active chain limit. Whenever an open goal has no active chain
// and a workspace has a free chain slot, the dispatcher creates a fresh chain
// directly in that workspace (branch tmf/<requirementName>/<taskName>), claims
// the goal for it and starts the chain immediately. Chains become finished
// once their goal completes; finished chains stay visible for auditing and do
// not occupy a workspace slot.
const store = require('./store');
const worktrees = require('./worktrees');
const branchNames = require('./branch-names');
const events = require('./engine/events');

const FINISHED_STATUSES = new Set(['finished', 'merged', 'abandoned']);

function isMainChain(block) {
  return !!(block && block.kind === 'agent' && (block.inputMeta?.mainChain === true || block.inputMeta?.workspaceMain === true));
}

function chainStatusOf(block) {
  return String(block?.inputMeta?.chainStatus || '').trim();
}

function isFinishedChain(block) {
  return FINISHED_STATUSES.has(chainStatusOf(block));
}

function workspaceChains(conversationId) {
  return store.listBlocks(conversationId, { includeCompacted: true, compact: true })
    .filter(block => block && block.kind === 'agent' && !block.parentBlockId && !isMainChain(block));
}

function chainHasActiveTasks(conversationId, chainId, blocks) {
  const rows = blocks || store.listBlocks(conversationId, { compact: true });
  const byId = new Map(rows.map(block => [block.id, block]));
  for (const block of rows) {
    if (!block || (block.kind !== 'task' && block.kind !== 'group')) continue;
    if (['done', 'error', 'cancelled'].includes(block.status)) continue;
    let cur = block;
    const seen = new Set();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      if (cur.id === chainId) return true;
      cur = cur.parentBlockId ? byId.get(cur.parentBlockId) : null;
    }
  }
  return false;
}

function updateChainMeta(block, patch, options = {}) {
  if (!block) return null;
  const meta = { ...(block.inputMeta || {}), ...patch };
  const updated = store.updateBlock(block.id, { inputMeta: meta });
  if (updated) {
    if (options.publish !== false) {
      try { events.publish({ type: 'block', block: updated }); } catch (_) {}
    }
    if (options.projects !== false) {
      try { events.scheduleProjects(); } catch (_) {}
    }
  }
  return updated;
}

function markGoalChainFinished(goalId, chainId) {
  const id = String(chainId || '').trim();
  if (!id) return null;
  const block = store.getBlock(id, { compact: true });
  if (!block || isMainChain(block)) return block;
  if (isFinishedChain(block)) return block;
  return updateChainMeta(block, {
    chainStatus: 'finished',
    finishedAt: Date.now(),
    ...(goalId ? { finishedGoalId: String(goalId) } : {}),
  });
}

// Called when a task Block reaches a terminal state: if it belongs to a work
// chain whose active goal is finished and no other task under that chain is
// still active, mark the chain root finished (worktree remains for the later
// requirement Pull Request merge).
// A chain that released its goal (or lost its lease) is abandoned: keep its
// block/chat history, but free the workspace slot and remove its worktree so
// another fresh chain can take over the reopened goal.
function abandonChain(chainId) {
  const id = String(chainId || '').trim();
  if (!id) return null;
  const block = store.getBlock(id, { compact: true });
  if (!block || isMainChain(block)) return block;
  if (['merged', 'abandoned'].includes(chainStatusOf(block))) return block;
  const meta = { ...(block.inputMeta || {}) };
  try {
    const convRow = store.getConversationRow(block.conversationId);
    const project = convRow ? store.getProject(convRow.project_id) : null;
    if (project && meta.worktreeId) {
      worktrees.removeWorktreeById(project, store.listProjects(), meta.worktreeId, meta.worktreeBranch || '', block.conversationId);
    }
  } catch (_) {}
  return updateChainMeta(block, {
    chainStatus: 'abandoned',
    finishedAt: Date.now(),
    worktreeCleaned: true,
  });
}

function chainRootForTask(taskBlock) {
  if (!taskBlock?.id) return null;
  try {
    const chain = store.getChain(taskBlock.id, { compact: true }) || [];
    return chain.find(block => block && block.kind === 'agent' && !isMainChain(block)) || null;
  } catch (_) {
    return null;
  }
}

function finishChainForTask(taskBlock) {
  if (!taskBlock || taskBlock.kind !== 'task') return null;
  if (taskBlock.inputMeta?.mainChainJob) return null;
  // inputMeta.chainRootId is the legacy worktree id, never the chain block id;
  // resolve the owning worker-chain Agent root from the block hierarchy.
  const root = chainRootForTask(taskBlock);
  if (!root) return null;
  if (isFinishedChain(root)) return root;
  const convId = root.conversationId;
  const blocks = store.listBlocks(convId, { compact: true });
  if (chainHasActiveTasks(convId, root.id, blocks)) return root;
  const activeGoal = root.inputMeta?.activeGoalId ? store.getGoal(root.inputMeta.activeGoalId) : null;
  if (activeGoal && !['done', 'cancelled'].includes(activeGoal.status)) return root;
  return updateChainMeta(root, {
    chainStatus: 'finished',
    finishedAt: Date.now(),
    ...(activeGoal ? { finishedGoalId: activeGoal.id } : {}),
  });
}

// Bring chain lifecycle metadata in line with actual goal/task state. Legacy
// roots without a chainStatus are treated as active only while they still have
// running work or a claimed goal; idle historical roots become finished.
function reconcileWorkspaceChains(project, conversation, goals) {
  const blocks = store.listBlocks(conversation.id, { includeCompacted: true, compact: true });
  const chains = blocks.filter(block => block && block.kind === 'agent' && !block.parentBlockId && !isMainChain(block));
  if (!chains.length) return 0;
  const claimedDoing = new Set(goals.filter(goal => goal.status === 'doing').map(goal => goal.claimedByChainId).filter(Boolean));
  let changed = 0;
  for (const chain of chains) {
    const meta = chain.inputMeta || {};
    const status = chainStatusOf(chain);
    if (status === 'merged' || status === 'abandoned') continue;
    const hasActive = chainHasActiveTasks(conversation.id, chain.id, blocks);
    const doing = claimedDoing.has(chain.id);
    if (!status) {
      if (!hasActive && !doing) {
        updateChainMeta(chain, { chainStatus: 'finished', finishedAt: meta.finishedAt || Date.now() }, { publish: true, projects: true });
        changed += 1;
      }
      continue;
    }
    if (status === 'active' && !hasActive && !doing) {
      const activeGoal = meta.activeGoalId ? goals.find(goal => goal.id === meta.activeGoalId) : null;
      if (activeGoal && ['done', 'cancelled', 'open'].includes(activeGoal.status)) {
        updateChainMeta(chain, { chainStatus: 'finished', finishedAt: meta.finishedAt || Date.now() }, { publish: true, projects: true });
        changed += 1;
      }
    }
  }
  return changed;
}

function dispatchOpenGoals(project) {
  if (!project || project.kind === 'rhsi') return 0;
  const goals = store.listGoals({ projectId: project.id, limit: 2000 });
  const conversations = store.listConversations(project.id);
  if (!conversations.length) return 0;
  for (const conv of conversations) reconcileWorkspaceChains(project, conv, goals);

  // Re-read chains after reconciliation.
  const workspaces = conversations.map(conv => {
    const chains = workspaceChains(conv.id);
    const active = chains.filter(chain => !isFinishedChain(chain)).length;
    const limit = Math.max(1, Number(conv.chainLimit) || 3);
    return { conv, active, limit, free: Math.max(0, limit - active) };
  });
  const openGoals = goals
    .filter(goal => goal.status === 'open')
    .filter(goal => {
      try { return store.goalDependenciesReady(goal); } catch (_) { return false; }
    })
    .sort((a, b) => (Number(b.priority) || 0) - (Number(a.priority) || 0)
      || (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0));
  if (!openGoals.length) return 0;

  const submit = require('./engine/submit');
  const goalLoop = require('./goal-loop');
  let dispatched = 0;
  for (const listedGoal of openGoals) {
    // Re-read the goal: an earlier iteration in this tick may have claimed a
    // sibling with the same testBundle and locked it to another workspace.
    const goal = store.getGoal(listedGoal.id);
    if (!goal || goal.status !== 'open') continue;
    try { if (!store.goalDependenciesReady(goal)) continue; } catch (_) { continue; }
    const lockedWorkspace = String(goal.testBundleWorkspaceId || '').trim();
    const eligible = workspaces.filter(ws => (
      ws.free > 0 && (!lockedWorkspace || lockedWorkspace === ws.conv.id)
    ));
    if (!eligible.length) continue;
    eligible.sort((a, b) => a.active - b.active || (Number(a.conv.createdAt) || 0) - (Number(b.conv.createdAt) || 0));
    const target = eligible[0];
    const raw = goal.rawRequirementId ? store.getRawRequirement(goal.rawRequirementId) : null;
    const requirementName = String(raw?.name || goal.rawRequirementId || 'requirement').trim() || 'requirement';
    const taskName = String(goal.name || goal.id || 'task').trim() || 'task';
    let chainBlock = null;
    try {
      chainBlock = submit.createAgentBlock(target.conv.id, 'orch', {
        requirementName,
        taskName,
        requirementId: goal.rawRequirementId || '',
        goalId: goal.id,
        chainStatus: 'active',
      });
    } catch (error) {
      console.error(`chain create failed for ${project.id}/${goal.id}:`, error?.message || error);
      continue;
    }
    if (!chainBlock) continue;
    try {
      store.claimGoal(goal.id, {
        chainId: chainBlock.id,
        conversationId: target.conv.id,
        blockId: chainBlock.id,
      });
    } catch (error) {
      console.error(`goal claim failed for ${goal.id}:`, error?.message || error);
      // Clean up the just-created chain so it does not leak an empty worktree.
      try {
        const fresh = store.getBlock(chainBlock.id, { compact: true });
        const meta = fresh?.inputMeta || {};
        const projectList = store.listProjects();
        if (meta.worktreeId) {
          worktrees.removeWorktreeById(project, projectList, meta.worktreeId, meta.worktreeBranch || '', target.conv.id);
        }
        updateChainMeta(fresh || chainBlock, { chainStatus: 'abandoned', worktreeCleaned: true }, { publish: true, projects: true });
      } catch (_) {}
      continue;
    }
    const freshGoal = store.getGoal(goal.id);
    try { goalLoop.wakeAssignedChain(project, chainBlock.id, freshGoal || goal); } catch (error) {
      console.error(`assigned chain wake failed for ${chainBlock.id}:`, error?.message || error);
    }
    try { events.publish({ type: 'block', block: store.getBlock(chainBlock.id, { compact: true }) || chainBlock }); } catch (_) {}
    target.active += 1;
    target.free -= 1;
    dispatched += 1;
  }
  if (dispatched) {
    try { events.scheduleProjects(); } catch (_) {}
  }
  return dispatched;
}

function tick() {
  let total = 0;
  for (const project of store.listProjects()) {
    if (project.kind === 'rhsi') continue;
    try { total += dispatchOpenGoals(project); } catch (error) {
      console.error(`goal dispatcher failed for ${project.id}:`, error?.message || error);
    }
  }
  return total;
}

module.exports = {
  tick,
  dispatchOpenGoals,
  markGoalChainFinished,
  abandonChain,
  finishChainForTask,
  reconcileWorkspaceChains,
  chainHasActiveTasks,
  workspaceChains,
  isFinishedChain,
  branchForGoal(requirementName, taskName) {
    return branchNames.requirementTaskBranch(requirementName, taskName);
  },
};
