'use strict';

// goal_board: Orchestrator-facing access to the immediate goal layer.
// Raw user requirements live on the board until decomposed into decoupled
// goals; goals are linked to dispatched tasks and drive the persistent loop.
const store = require('../store');
const events = require('../engine/events');

function goalBoardTool() {
  return {
    name: 'goal_board',
    description: 'Read and update the current task\'s immediate goal board. The board has rawRequirements (the user\'s original requirements waiting to be decomposed) and goals (decoupled goals with status open/doing/done/blocked/cancelled, dependencies and linked tasks). Actions: "list" returns the board; "add_goals" decomposes raw requirements into decoupled goals (provide goals array or a single title/description; pass rawRequirementId to mark that raw requirement planned; optional dependsOn goal ids and priority); "update_goal" changes a goal\'s status/title/description/dependsOn/priority; "mark_requirement" updates a raw requirement status. Always inspect the board first, add goals for pending raw requirements, then dispatch tasks linked to unfinished goals; mark goals done after their work is merged and verified.',
    parallelSafe: false,
    requiresApproval: false,
    timeoutMs: 30000,
    async execute(args, ctx) {
      const conversationId = String(ctx?.conversationId || '').trim();
      if (!conversationId) throw new Error('goal_board requires a conversation context');
      const conv = store.getConversationRow(conversationId);
      if (!conv) throw new Error('conversation not found');
      const projectId = String(ctx?.projectId || conv.project_id || '').trim();
      const sourceBlockId = String(ctx?.blockId || '').trim();
      const action = String(args?.action || 'list').trim().toLowerCase();
      const publish = () => {
        try { events.publish({ type: 'goals', projectId, conversationId }); } catch (_) {}
      };
      const board = () => store.boardForConversation(conversationId, projectId);
      const syncRequirement = rawRequirementId => {
        const rawId = String(rawRequirementId || '').trim();
        if (!rawId) return;
        const raw = store.getRawRequirement(rawId);
        if (!raw || raw.status === 'cancelled' || raw.status === 'done') return;
        const goals = store.listGoals({ projectId, conversationId }).filter(goal => goal.rawRequirementId === rawId);
        if (goals.length && goals.every(goal => goal.status === 'done' || goal.status === 'cancelled')) {
          store.updateRawRequirement(rawId, { status: 'done' });
        }
      };

      if (action === 'list') {
        return { ok: true, ...board() };
      }

      if (action === 'add_goals') {
        const input = Array.isArray(args?.goals) && args.goals.length
          ? args.goals
          : [{ title: args?.title, description: args?.description, rawRequirementId: args?.rawRequirementId, dependsOn: args?.dependsOn, priority: args?.priority }];
        const added = [];
        const pendingBefore = store.listRawRequirements({ projectId, conversationId, statuses: ['pending'], limit: 1 })[0] || null;
        for (const item of input) {
          if (!item || typeof item !== 'object') continue;
          const title = String(item.title || '').trim();
          if (!title) continue;
          let rawRequirementId = String(item.rawRequirementId || '').trim();
          if (rawRequirementId) {
            const raw = store.getRawRequirement(rawRequirementId);
            if (!raw || raw.projectId !== projectId || (raw.conversationId && raw.conversationId !== conversationId)) {
              rawRequirementId = '';
            }
          }
          if (!rawRequirementId && pendingBefore) rawRequirementId = pendingBefore.id;
          const dependsOn = (Array.isArray(item.dependsOn) ? item.dependsOn : [])
            .map(value => String(value || '').trim())
            .filter(value => value && store.getGoal(value));
          const goal = store.createGoal({
            projectId,
            conversationId,
            rawRequirementId,
            title,
            description: item.description,
            dependsOn,
            priority: item.priority,
            sourceBlockId,
          });
          if (goal) added.push(goal);
        }
        if (!added.length) throw new Error('add_goals requires at least one goal with a title');
        publish();
        return { ok: true, added, board: board() };
      }

      if (action === 'update_goal') {
        const goalId = String(args?.goalId || args?.id || '').trim();
        if (!goalId) throw new Error('goalId is required');
        const current = store.getGoal(goalId);
        if (!current || current.projectId !== projectId || (current.conversationId && current.conversationId !== conversationId)) {
          throw new Error('goal not found in this task');
        }
        const patch = {};
        for (const key of ['status', 'title', 'description', 'priority']) {
          if (args && Object.prototype.hasOwnProperty.call(args, key)) patch[key] = args[key];
        }
        if (Array.isArray(args?.dependsOn)) patch.dependsOn = args.dependsOn.map(String).filter(id => id && store.getGoal(id));
        if (patch.status) patch.status = String(patch.status).trim().toLowerCase();
        if (patch.status && !store.GOAL_STATUSES.includes(String(patch.status))) throw new Error('invalid goal status');
        const updated = store.updateGoal(goalId, patch);
        syncRequirement(current.rawRequirementId);
        publish();
        return { ok: true, goal: updated, board: board() };
      }

      if (action === 'mark_requirement') {
        const requirementId = String(args?.requirementId || args?.rawRequirementId || '').trim();
        if (!requirementId) throw new Error('requirementId is required');
        const current = store.getRawRequirement(requirementId);
        if (!current || current.projectId !== projectId || (current.conversationId && current.conversationId !== conversationId)) {
          throw new Error('raw requirement not found in this task');
        }
        const status = String(args?.status || '').trim().toLowerCase();
        if (!store.RAW_STATUSES.includes(status)) throw new Error('invalid raw requirement status');
        const updated = store.updateRawRequirement(requirementId, { status, sourceBlockId });
        publish();
        return { ok: true, rawRequirement: updated, board: board() };
      }

      throw new Error(`unsupported goal_board action: ${action}`);
    },
  };
}

module.exports = { goalBoardTool };
