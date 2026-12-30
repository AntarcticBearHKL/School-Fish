'use strict';

// Persistent goal loop: while the conversation's goal board has pending raw
// requirements or unfinished goals, a finished Orchestrator round is
// automatically continued so it can re-read the board, decompose new
// requirements, dispatch the next batch of tasks, merge results, and repeat
// until the board is fully resolved.
const store = require('./store');
const events = require('./engine/events');

const MAX_STALLED_CONTINUATIONS = 5;

function loopMessage(open) {
  const parts = ['【目标循环】目标板仍有未完成内容：'];
  if (open.pendingRequirements > 0) parts.push(`- 待分解的原始需求：${open.pendingRequirements} 条`);
  if (open.openRequirements > 0) parts.push(`- 未完成判定的原始需求：${open.openRequirements} 条`);
  if (open.openGoals > 0) parts.push(`- 未完成的目标：${open.openGoals} 个`);
  parts.push('请按目标循环继续：先调用 `goal_board` 查看目标板；有新的原始需求就先分解为解耦目标并用 add_goals 写入；再把所有未完成目标一口气拆分成可并行任务并用 `dispatch_tasks` 分派（goalIds 关联目标、dependsOn 标明先后顺序）；并行结果返回后先合并所有子分支，再分析哪些任务完成/未完成；调用 `goal_board` 的 update_goals 批量同步所有目标的 progress、progressNote 和 status；如果某需求的所有目标都完成，判定该需求是否真正完成：未完成就用 add_goals 补充新目标继续循环，确认完成就调用 `send_report` 发放报告（带 requirementId）；重复以上流程，直到所有原始需求都 done/cancelled 且没有未完成目标。');
  return parts.join('\n');
}

function continueLoop(blockId, reason = 'goal-loop') {
  const block = store.getBlock(blockId);
  if (!block || block.kind !== 'task') return false;
  if (String(block.inputMeta?.agentId || '') !== 'orch') return false;
  if (block.inputMeta?.terminated) return false;
  if (block.status !== 'done') return false;
  if (block.inputMeta?.dispatchGroupId) return false;
  const open = store.conversationOpenWork(block.conversationId);
  if (!open.hasWork) return false;
  const lifecycle = require('./engine/lifecycle');
  if (lifecycle.isActive(block.id)) return false;
  const meta = { ...(block.inputMeta || {}) };
  const guard = Number(meta.goalLoopGuard) || 0;
  if (guard >= MAX_STALLED_CONTINUATIONS) {
    const failed = store.updateBlock(block.id, {
      status: 'error',
      error: `目标循环连续 ${guard} 次自动续跑但未产生分派，已暂停以避免空转；目标板仍有未完成内容。`,
      endedAt: Date.now(),
      inputMeta: meta,
    });
    if (failed) {
      events.publish({ type: 'block', block: failed });
      try { lifecycle.updateConversationLifecycle(block.conversationId); } catch (_) {}
    }
    return false;
  }
  meta.goalLoopGuard = guard + 1;
  meta.redispatchRequested = true;
  meta.pipelinePhase = 'working';
  delete meta.pausedAt;
  delete meta.pauseRequestedAt;
  delete meta.restartPending;
  const updated = store.updateBlock(block.id, { inputMeta: meta, pending: null, error: null, endedAt: null });
  if (updated) events.publish({ type: 'block', block: updated });
  try {
    const run = lifecycle.continueBlock(block.id, loopMessage(open));
    if (run && typeof run.catch === 'function') run.catch(error => console.error('goal loop continuation failed:', error?.message || error));
  } catch (error) {
    console.error('goal loop continuation failed:', error?.message || error);
    return false;
  }
  return true;
}

function onBlockTerminal(block) {
  if (!block || block.kind !== 'task' || block.status !== 'done') return;
  if (String(block.inputMeta?.agentId || '') !== 'orch') return;
  if (block.inputMeta?.terminated) return;
  if (block.inputMeta?.dispatchGroupId) return; // dispatched snapshot waits for its group
  if (block.inputMeta?.threadGroupId) return; // nested thread work is merged by the outer loop
  if (block.inputMeta?.pausedAt || block.inputMeta?.pauseRequestedAt) return;
  const open = store.conversationOpenWork(block.conversationId);
  if (!open.hasWork) return;
  // Defer until lifecycle's active map has released this block.
  setImmediate(() => {
    try { continueLoop(block.id, 'terminal'); } catch (error) {
      console.error('goal loop terminal continuation failed:', error?.message || error);
    }
  });
}

// Called when a new raw requirement arrives while no block is active: continue
// the latest finished Orchestrator block (or return false when none exists).
function kick(conversationId) {
  const cid = String(conversationId || '').trim();
  if (!cid) return false;
  const open = store.conversationOpenWork(cid);
  if (!open.hasWork) return false;
  const blocks = store.listBlocks(cid, { compact: true });
  if (blocks.some(block => (block.kind === 'task' || block.kind === 'group') && !['done', 'error', 'cancelled'].includes(block.status))) return false;
  const orch = blocks
    .filter(block => block.kind === 'task'
      && String(block.inputMeta?.agentId || '') === 'orch'
      && block.status === 'done'
      && !block.inputMeta?.terminated
      && !block.inputMeta?.dispatchGroupId)
    .sort((a, b) => (Number(b.seq) || 0) - (Number(a.seq) || 0) || (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))[0];
  if (!orch) return false;
  return continueLoop(orch.id, 'kick');
}

function resumeOpenLoops() {
  let conversations = [];
  try { conversations = store.listConversationsWithOpenWork(); } catch (_) { return; }
  for (const cid of conversations) {
    setImmediate(() => {
      try { kick(cid); } catch (error) { console.error('goal loop resume failed:', error?.message || error); }
    });
  }
}

module.exports = {
  MAX_STALLED_CONTINUATIONS,
  loopMessage,
  continueLoop,
  onBlockTerminal,
  kick,
  resumeOpenLoops,
};
