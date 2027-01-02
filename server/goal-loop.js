'use strict';

// Fixed-algorithm goal controller (heartbeat, not a dispatcher).
//
// The project goal board is shared by every workspace/chain. This controller
// never assigns goals, ranks chains, or calls an LLM to distribute work. It
// simply runs a periodic fixed loop over all chains:
//   1. release expired goal claims back to the open pool;
//   2. check each chain's runtime status;
//   3. for an idle chain, wake it with a visible "check the board" task block
//      if there are open goals (or if it still owns an unfinished claimed goal);
//   4. skip busy chains and extend the lease of goals they currently own.
// The woken chain itself decides whether to claim/execute a goal, or to end
// the turn without claiming anything.
const store = require('./store');
const events = require('./engine/events');
const featurePrompts = require('./feature-prompts');

const HEARTBEAT_INTERVAL_MS = Math.max(3000, Number(process.env.TMF_GOAL_HEARTBEAT_MS) || 12000);
const WAKE_COOLDOWN_MS = Math.max(1000, Number(process.env.TMF_GOAL_WAKE_COOLDOWN_MS) || 45000);
const LEASE_MS = Math.max(60000, Number(process.env.TMF_GOAL_LEASE_MS) || 30 * 60 * 1000);
const MAX_IDLE_REMINDERS = 3;
// A chain whose latest block just ended is not idle yet: group completion
// creates the next fusion task asynchronously, so wait a short grace period
// before sending an idle reminder.
const REMINDER_GRACE_MS = Math.max(2000, Number(process.env.TMF_GOAL_REMINDER_GRACE_MS) || 12000);

let timer = null;
let soonTimer = null;
let ticking = false;
const lastWakeByChain = new Map();
const idleReminderCounts = new Map();

// Goals whose claim lease just expired and the chain that owned them. The
// owning chains are abandoned (history kept, worktree released) so the
// dispatcher can create a fresh chain for the reopened goal.
function expiredClaimChains(nowTs) {
  try {
    const { getDb } = require('./db/connection');
    return getDb().prepare(`SELECT id, claimed_by_chain_id FROM goals WHERE status = 'doing'
      AND lease_expires_at IS NOT NULL AND lease_expires_at > 0 AND lease_expires_at < ?`)
      .all(Number(nowTs) || Date.now())
      .map(row => ({ goalId: String(row.id || ''), chainId: String(row.claimed_by_chain_id || '').trim() }))
      .filter(row => !!row.chainId);
  } catch (_) {
    return [];
  }
}

function publishGoals(projectId, conversationId = '') {
  try { events.publish({ type: 'goals', projectId, conversationId }); } catch (_) {}
}

function publishReleased(list) {
  for (const goal of Array.isArray(list) ? list : []) {
    if (!goal) continue;
    publishGoals(goal.projectId, goal.claimedByConversationId || goal.conversationId || '');
  }
}

function goalHeartbeatLine(goal, chain = null) {
  const bundle = String(goal?.testBundle || '').trim();
  let suffix = '';
  if (bundle) {
    const locked = String(goal.testBundleWorkspaceId || '').trim();
    if (!locked) suffix = ` [test bundle: ${bundle}]`;
    else if (chain && locked === chain.conversationId) suffix = ` [test bundle: ${bundle} · locked to current workspace]`;
    else suffix = ` [test bundle: ${bundle} · locked to workspace ${locked}]`;
  }
  return `- ${goal.id} — ${goal.title}${suffix}`;
}

function goalEligibleForWorkspace(goal, workspaceId) {
  const locked = String(goal?.testBundleWorkspaceId || '').trim();
  return !locked || locked === String(workspaceId || '').trim();
}

function heartbeatMessage({ openGoals, myDoing, reminder, chain = null, project = null }) {
  const open = Array.isArray(openGoals) ? openGoals : [];
  const doing = Array.isArray(myDoing) ? myDoing : [];
  const formatGoals = list => list.slice(0, 10).map(goal => goalHeartbeatLine(goal, chain)).join('\n') || '(none)';
  return featurePrompts.renderFeaturePrompt('goal_heartbeat', {
    projectName: project?.name || '',
    workspaceTitle: chain?.conversationTitle || '',
    chainId: chain?.chainId || '',
    chainBranch: chain?.worktreeBranch || (chain?.chainName ? require('./branch-names').chainBranch(chain.chainName) : ''),
    reminder: reminder ? 'true' : 'false',
    openGoalCount: open.length,
    openGoals: formatGoals(open),
    myDoing: formatGoals(doing),
  });
}

function listAllBlocks(conversationId, cache) {
  if (cache.has(conversationId)) return cache.get(conversationId);
  let blocks = [];
  try { blocks = store.listBlocks(conversationId, { compact: true }); } catch (_) { blocks = []; }
  cache.set(conversationId, blocks);
  return blocks;
}

function blockBelongsToChain(block, rootId, byId) {
  let current = block;
  const seen = new Set();
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    if (current.id === rootId) return true;
    if (current.kind === 'agent' && (!current.parentBlockId || !current.parentBlockId)) return false;
    current = current.parentBlockId ? byId.get(current.parentBlockId) : null;
  }
  return false;
}

// A parallel group can be marked done a few milliseconds before its fusion
// ("Process Parallel Results") task is created. Treat that hand-off as busy
// so a reminder heartbeat never races with the fusion Orchestrator.
function groupAwaitingNext(block, now) {
  if (!block || block.kind !== 'group' || block.status !== 'done') return false;
  const group = block.inputMeta?.group || {};
  const nextId = String(group.nextBlockId || '').trim();
  if (nextId) {
    try { if (store.getBlock(nextId, { compact: true })) return false; } catch (_) {}
  }
  // Only bridge the brief hand-off window; a permanently missing fusion node
  // must not keep a chain "busy" forever and block the idle reminder fallback.
  const ended = Number(block.endedAt) || 0;
  return ended > 0 && (Number(now) || Date.now()) - ended < 60000;
}

function chainBusy(chain, blockCache, now) {
  const blocks = listAllBlocks(chain.conversationId, blockCache);
  const byId = new Map(blocks.map(block => [block.id, block]));
  for (const block of blocks) {
    if (!block || block.id === chain.chainId) continue;
    if (block.kind === 'agent' || block.kind === 'background' || block.kind === 'compact') continue;
    if (!['queued', 'running', 'waiting'].includes(block.status)) {
      if (groupAwaitingNext(block, now) && blockBelongsToChain(block, chain.chainId, byId)) return true;
      continue;
    }
    if (blockBelongsToChain(block, chain.chainId, byId)) return true;
  }
  // Do not wake work chains while the workspace Main Chain is running an
  // init / merge / publish task in the same workspace clone.
  if (blocks.some(block => (
    block
    && block.kind === 'task'
    && String(block.inputMeta?.mainChainJob || '').trim()
    && ['queued', 'running', 'waiting'].includes(block.status)
  ))) return true;
  // A chain that just finished a goal branch waits for its goal branch to be
  // merged into the requirement/test-bundle branch before claiming next work.
  try {
    const pending = store.listOpenRequests(chain.conversationId, 'merge_chain');
    if (pending.some(request => String(request.payload?.chainId || '') === String(chain.chainId || ''))) return true;
  } catch (_) {}
  return false;
}

function chainRecentlyActive(chain, blockCache, now) {
  const blocks = listAllBlocks(chain.conversationId, blockCache);
  const byId = new Map(blocks.map(block => [block.id, block]));
  let latestEnded = 0;
  for (const block of blocks) {
    if (!block || block.kind === 'agent' || block.kind === 'background' || block.kind === 'compact') continue;
    if (!blockBelongsToChain(block, chain.chainId, byId)) continue;
    const ended = Number(block.endedAt) || 0;
    if (ended > latestEnded) latestEnded = ended;
  }
  return latestEnded > 0 && (now - latestEnded) < REMINDER_GRACE_MS;
}

function wakeChain(project, chain, options = {}) {
  const openGoals = Array.isArray(options.openGoals) ? options.openGoals : [];
  const myDoing = Array.isArray(options.myDoing) ? options.myDoing : [];
  const reminder = options.reminder === true;
  const input = heartbeatMessage({ openGoals, myDoing, reminder, chain, project });
  const submit = require('./engine/submit');
  const block = submit.submitBlock({
    conversationId: chain.conversationId,
    parentBlockId: chain.chainId,
    input,
    agentId: 'orch',
    sender: { kind: 'system', name: 'Goal Board Heartbeat' },
    inputMeta: {
      title: reminder ? 'Goal Board Heartbeat · Continue Goal' : 'Goal Board Heartbeat',
      goalHeartbeat: true,
      chainRootId: chain.chainId,
      workspaceId: chain.conversationId,
      heartbeatAt: Date.now(),
      ...(myDoing.length ? { claimedGoalIds: myDoing.map(goal => goal.id) } : {}),
    },
  });
  // A heartbeat block does not change workspace/chain counts; its normal
  // terminal event publishes the coalesced project list later. Never trigger
  // a full projects broadcast just for waking an idle chain.
  return block;
}

// Start a freshly dispatched chain on a goal that the dispatcher already
// claimed for it. The task block runs once and asks the chain to execute the
// assigned goal without looking for other work.
function wakeAssignedChain(project, chainRootId, goal) {
  const block = store.getBlock(String(chainRootId || '').trim(), { compact: true });
  if (!block || block.kind !== 'agent') return null;
  const convRow = store.getConversationRow(block.conversationId);
  if (!convRow) return null;
  const chain = {
    conversationId: block.conversationId,
    chainId: block.id,
    conversationTitle: convRow.title || '',
    worktreeBranch: block.inputMeta?.worktreeBranch || '',
    chainName: block.inputMeta?.chainName || '',
  };
  const base = heartbeatMessage({
    openGoals: [],
    myDoing: goal ? [goal] : [],
    reminder: false,
    chain,
    project,
  });
  const input = `${base}

[Dispatch Assignment] The task dispatcher has already claimed the goal above for this new chain in workspace "${chain.conversationTitle}". Start working on it immediately: use dispatch_tasks for implementation work and pass this goal id via goalIds, then call goal_board action complete_goal when done. Do not claim another goal in this round.`;
  const submit = require('./engine/submit');
  return submit.submitBlock({
    conversationId: block.conversationId,
    parentBlockId: block.id,
    input,
    agentId: 'orch',
    sender: { kind: 'system', name: 'Goal Dispatcher' },
    inputMeta: {
      title: goal ? `Execute ${goal.title || 'goal'}` : 'Execute Goal',
      goalAssigned: true,
      chainRootId: block.id,
      workspaceId: block.conversationId,
      ...(goal ? { goalId: goal.id, requirementId: goal.rawRequirementId || '', claimedGoalIds: [goal.id] } : {}),
    },
  });
}

function tick() {
  if (ticking) return;
  ticking = true;
  try {
    const now = Date.now();
    const expiredOwners = expiredClaimChains(now);
    const released = store.releaseExpiredGoalClaims(now);
    for (const owner of expiredOwners) {
      try { require('./chain-dispatcher').abandonChain(owner.chainId); } catch (_) {}
    }
    publishReleased(released);

    const projects = store.listProjects().filter(project => project.kind !== 'rhsi');
    for (const project of projects) {
      // Capacity-aware dispatcher creates fresh chains for open goals inside
      // workspaces that still have a free active-chain slot.
      try { require('./chain-dispatcher').dispatchOpenGoals(project); } catch (error) {
        console.error(`goal dispatcher failed for ${project.id}:`, error?.message || error);
      }
      let goals = [];
      try { goals = store.listGoals({ projectId: project.id, limit: 2000 }); } catch (_) { goals = []; }
      let chains = [];
      try { chains = store.listProjectChains(project.id); } catch (_) { chains = []; }
      chains = chains.filter(chain => !['finished', 'merged', 'abandoned'].includes(String(chain.chainStatus || '')));
      if (!chains.length) continue;

      const chainIds = new Set(chains.map(chain => chain.chainId));
      // Legacy unclaimed "doing" goals and goals whose claiming chain no
      // longer exists go back to the open pool so some chain can claim them.
      for (const goal of goals) {
        if (goal.status !== 'doing') continue;
        if (goal.claimedByChainId && chainIds.has(goal.claimedByChainId)) continue;
        try {
          const releasedGoal = store.releaseGoal(goal.id, { chainId: goal.claimedByChainId || '' });
          publishGoals(goal.projectId, goal.claimedByConversationId || goal.conversationId || '');
          if (releasedGoal) goal.status = 'open';
        } catch (_) {}
      }
      const doingGoals = goals.filter(goal => goal.status === 'doing');
      if (!doingGoals.length) continue;

      const blockCache = new Map();
      for (const chain of chains) {
        let busy = false;
        try { busy = chainBusy(chain, blockCache, now); } catch (_) { busy = false; }
        if (busy) {
          try { store.extendChainGoalLeases(chain.chainId, LEASE_MS, now); } catch (_) {}
          continue;
        }
        // Only chains that still own a claimed goal are reminded. Open goals
        // are never handed out by the heartbeat: the capacity-aware dispatcher
        // is the single source of fresh goal-assigned chains.
        const myDoing = doingGoals.filter(goal => goal.claimedByChainId === chain.chainId);
        if (!myDoing.length) continue;
        // Never remind a chain whose blocks just finished (worker/group
        // hand-off, verification, async fusion creation). Wait for quiet time.
        try {
          if (chainRecentlyActive(chain, blockCache, now)) continue;
        } catch (_) {}
        const lastWake = Number(lastWakeByChain.get(chain.chainId)) || 0;
        if (now - lastWake < WAKE_COOLDOWN_MS) continue;

        const reminderKey = `${chain.chainId}:${myDoing.map(goal => goal.id).sort().join(',')}`;
        const attempts = Number(idleReminderCounts.get(reminderKey)) || 0;
        if (attempts >= MAX_IDLE_REMINDERS) {
          // The chain stayed idle without finishing/releasing its claim after
          // repeated reminders: reopen the goal and abandon this chain so the
          // dispatcher can assign a fresh chain once a slot is free.
          for (const goal of myDoing) {
            try {
              store.releaseGoal(goal.id, { chainId: chain.chainId });
              publishGoals(goal.projectId, goal.claimedByConversationId || goal.conversationId || '');
            } catch (_) {}
          }
          try { require('./chain-dispatcher').abandonChain(chain.chainId); } catch (_) {}
          idleReminderCounts.delete(reminderKey);
          scheduleSoon(500);
          continue;
        }
        idleReminderCounts.set(reminderKey, attempts + 1);
        try {
          if (wakeChain(project, chain, { openGoals: [], myDoing, reminder: true })) {
            lastWakeByChain.set(chain.chainId, now);
          }
        } catch (error) {
          console.error(`goal heartbeat wake failed for chain ${chain.chainId}:`, error?.message || error);
        }
      }
    }
  } catch (error) {
    console.error('goal controller tick failed:', error?.message || error);
  } finally {
    ticking = false;
  }
}

function scheduleSoon(delay = 400) {
  if (soonTimer) return;
  soonTimer = setTimeout(() => {
    soonTimer = null;
    tick();
  }, Math.max(0, Number(delay) || 0));
  try { soonTimer.unref?.(); } catch (_) {}
}

function startController() {
  if (timer) return;
  timer = setInterval(tick, HEARTBEAT_INTERVAL_MS);
  try { timer.unref?.(); } catch (_) {}
  scheduleSoon(2500);
}

// Chain finished a block: run the fixed loop soon so idle chains get
// heartbeats quickly. The controller still decides only by fixed rules.
function onBlockTerminal() {
  scheduleSoon(700);
}

function kick() {
  scheduleSoon(400);
  return false;
}

function resumeOpenLoops() {
  startController();
}

function stopController() {
  if (timer) { clearInterval(timer); timer = null; }
  if (soonTimer) { clearTimeout(soonTimer); soonTimer = null; }
  lastWakeByChain.clear();
  idleReminderCounts.clear();
}

module.exports = {
  HEARTBEAT_INTERVAL_MS,
  WAKE_COOLDOWN_MS,
  LEASE_MS,
  startController,
  stopController,
  resumeOpenLoops,
  scheduleSoon,
  onBlockTerminal,
  kick,
  tick,
  heartbeatMessage,
  wakeAssignedChain,
};
