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

const HEARTBEAT_INTERVAL_MS = Math.max(3000, Number(process.env.YAH_GOAL_HEARTBEAT_MS) || 12000);
const WAKE_COOLDOWN_MS = Math.max(1000, Number(process.env.YAH_GOAL_WAKE_COOLDOWN_MS) || 45000);
const LEASE_MS = Math.max(60000, Number(process.env.YAH_GOAL_LEASE_MS) || 30 * 60 * 1000);
const MAX_IDLE_REMINDERS = 3;

let timer = null;
let soonTimer = null;
let ticking = false;
const lastWakeByChain = new Map();
const idleReminderCounts = new Map();
// Last goal-board version each idle chain was woken for. Re-waking only
// happens when the board actually changes (new goal, completion, claim change)
// instead of broadcasting a heartbeat every interval for an unchanged board.
const chainSeenBoardSignature = new Map();

function publishGoals(projectId, conversationId = '') {
  try { events.publish({ type: 'goals', projectId, conversationId }); } catch (_) {}
}

function publishReleased(list) {
  for (const goal of Array.isArray(list) ? list : []) {
    if (!goal) continue;
    publishGoals(goal.projectId, goal.claimedByConversationId || goal.conversationId || '');
  }
}

function heartbeatMessage({ openGoals, myDoing, reminder }) {
  const lines = [];
  if (reminder && myDoing.length) {
    lines.push('[Goal Board Heartbeat] You have claimed goals that are not finished yet:');
    for (const goal of myDoing.slice(0, 5)) {
      lines.push(`- ${goal.id}「${goal.title}」`);
    }
    lines.push('First call goal_board (action="list") to inspect the shared goal board, continue your claimed goal and mark it done with complete_goal; if you cannot continue, release it with release_goal so another chain can take over; you may also claim another open goal.');
  } else {
    lines.push(`[Goal Board Heartbeat] The shared project goal board currently has ${openGoals.length} open goals.`);
    if (openGoals.length) {
      lines.push('Some open goals:');
      for (const goal of openGoals.slice(0, 8)) {
        lines.push(`- ${goal.id}「${goal.title}」`);
      }
    }
    lines.push('First call goal_board (action="list") to inspect the shared goal board: rawRequirements are original requirements and goals are all goals (including parent requirement, status, claiming chain, description and acceptance info).');
    lines.push('You decide yourself whether to claim an open goal: if you want it, claim it with claim_goal and take responsibility for finishing it (use dispatch_tasks for implementation work, then mark it done with complete_goal; if you claim the "Analyze Requirement" goal, decompose it into more goals with add_goals and call complete_goal directly — no dispatch_tasks needed). If you do not want to work, cannot do it, or no goal fits, just end this round without claiming. Do not touch goals another chain is handling.');
  }
  return lines.join('\n');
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

function chainBusy(chain, blockCache) {
  const blocks = listAllBlocks(chain.conversationId, blockCache);
  const byId = new Map(blocks.map(block => [block.id, block]));
  for (const block of blocks) {
    if (!block || block.id === chain.chainId) continue;
    if (block.kind === 'agent' || block.kind === 'background' || block.kind === 'compact') continue;
    if (!['queued', 'running', 'waiting'].includes(block.status)) continue;
    if (blockBelongsToChain(block, chain.chainId, byId)) return true;
  }
  return false;
}

function wakeChain(project, chain, options = {}) {
  const openGoals = Array.isArray(options.openGoals) ? options.openGoals : [];
  const myDoing = Array.isArray(options.myDoing) ? options.myDoing : [];
  const reminder = options.reminder === true;
  const input = heartbeatMessage({ openGoals, myDoing, reminder });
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

function tick() {
  if (ticking) return;
  ticking = true;
  try {
    const now = Date.now();
    const released = store.releaseExpiredGoalClaims(now);
    publishReleased(released);

    const projects = store.listProjects().filter(project => project.kind !== 'rhsi');
    for (const project of projects) {
      let goals = [];
      try { goals = store.listGoals({ projectId: project.id, limit: 2000 }); } catch (_) { goals = []; }
      let chains = [];
      try { chains = store.listProjectChains(project.id); } catch (_) { chains = []; }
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
      const openGoals = goals.filter(goal => goal.status === 'open');
      const doingGoals = goals.filter(goal => goal.status === 'doing');
      if (!openGoals.length && !doingGoals.length) continue;
      const boardSignature = JSON.stringify({
        open: openGoals.map(goal => goal.id).sort(),
        doing: doingGoals.map(goal => `${goal.id}:${goal.claimedByChainId || ''}`).sort(),
      });

      const blockCache = new Map();
      for (const chain of chains) {
        let busy = false;
        try { busy = chainBusy(chain, blockCache); } catch (_) { busy = false; }
        if (busy) {
          try { store.extendChainGoalLeases(chain.chainId, LEASE_MS, now); } catch (_) {}
          continue;
        }
        const myDoing = doingGoals.filter(goal => goal.claimedByChainId === chain.chainId);
        const lastWake = Number(lastWakeByChain.get(chain.chainId)) || 0;
        if (now - lastWake < WAKE_COOLDOWN_MS) continue;

        if (myDoing.length) {
          const reminderKey = `${chain.chainId}:${myDoing.map(goal => goal.id).sort().join(',')}`;
          const attempts = Number(idleReminderCounts.get(reminderKey)) || 0;
          if (attempts >= MAX_IDLE_REMINDERS) {
            // The chain stayed idle without finishing/releasing its claim after
            // repeated reminders: put the goal back into the open pool.
            for (const goal of myDoing) {
              try {
                store.releaseGoal(goal.id, { chainId: chain.chainId });
                publishGoals(goal.projectId, goal.claimedByConversationId || goal.conversationId || '');
              } catch (_) {}
            }
            idleReminderCounts.delete(reminderKey);
            scheduleSoon(500);
            continue;
          }
          idleReminderCounts.set(reminderKey, attempts + 1);
          try {
            if (wakeChain(project, chain, { openGoals, myDoing, reminder: true })) {
              lastWakeByChain.set(chain.chainId, now);
            }
          } catch (error) {
            console.error(`goal heartbeat wake failed for chain ${chain.chainId}:`, error?.message || error);
          }
          continue;
        }

        if (!openGoals.length) continue;
        if (chainSeenBoardSignature.get(chain.chainId) === boardSignature) continue;
        try {
          if (wakeChain(project, chain, { openGoals, myDoing: [], reminder: false })) {
            lastWakeByChain.set(chain.chainId, now);
            chainSeenBoardSignature.set(chain.chainId, boardSignature);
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
  chainSeenBoardSignature.clear();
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
};
