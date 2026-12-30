'use strict';

// goal_board: Orchestrator-facing access to the immediate goal layer.
// Raw user requirements live on the board until decomposed into decoupled
// goals; goals carry implementation progress updated after every merged round
// and stay open until the Orchestrator assesses requirement completion.
const store = require('../store');
const events = require('../engine/events');
const agentScope = require('../agent-scope');

function requireOrchestrator(ctx, toolName) {
  const parsed = agentScope.parseAgentKey(ctx?.agentId);
  const role = parsed?.role || agentScope.normalizeRole(ctx?.agentId, 'worker');
  if (role !== 'orch') throw new Error(`${toolName} is only available to Orchestrator`);
}

function cleanStatus(value) {
  return String(value || '').trim().toLowerCase();
}

function goalBoardTool() {
  return {
    name: 'goal_board',
    description: 'Read and update the current task\'s immediate goal board. The board has rawRequirements (original user requirements with completion status/note and linked reports) and goals (decoupled goals with status open/doing/done/blocked/cancelled, progress 0-100, progressNote analysis, dependencies and linked tasks). Actions: "list" returns the board; "add_goals" decomposes requirements into decoupled goals (provide goals array or a single title/description; pass rawRequirementId; optional dependsOn goal ids, priority, progress, progressNote); "update_goal" updates one goal; "update_goals" batch-updates multiple goals (progress, progressNote, status, title, description, dependsOn, priority) in one call; "update_requirement" updates a raw requirement status (planned/doing/done/cancelled) and completionNote; "mark_requirement" is an alias for updating a raw requirement status. Workflow: list -> add_goals for pending raw requirements -> dispatch_tasks covering all unfinished goals -> merge results -> analyze task completion -> update_goals to sync every goal\'s progress and status -> when all goals of a requirement are done, judge the requirement itself: add more goals if incomplete, or send a completion report with send_report (which marks the requirement done).',
    parallelSafe: false,
    requiresApproval: false,
    timeoutMs: 30000,
    async execute(args, ctx) {
      requireOrchestrator(ctx, 'goal_board');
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
      const findGoal = goalId => {
        const goal = store.getGoal(String(goalId || '').trim());
        if (!goal || goal.projectId !== projectId || (goal.conversationId && goal.conversationId !== conversationId)) return null;
        return goal;
      };
      const findRequirement = requirementId => {
        const raw = store.getRawRequirement(String(requirementId || '').trim());
        if (!raw || raw.projectId !== projectId || (raw.conversationId && raw.conversationId !== conversationId)) return null;
        return raw;
      };

      if (action === 'list') {
        return { ok: true, ...board() };
      }

      if (action === 'add_goals') {
        const input = Array.isArray(args?.goals) && args.goals.length
          ? args.goals
          : [{ title: args?.title, description: args?.description, rawRequirementId: args?.rawRequirementId, dependsOn: args?.dependsOn, priority: args?.priority, progress: args?.progress, progressNote: args?.progressNote }];
        const added = [];
        const pendingBefore = store.listRawRequirements({ projectId, conversationId, statuses: ['pending'], limit: 1 })[0] || null;
        for (const item of input) {
          if (!item || typeof item !== 'object') continue;
          const title = String(item.title || '').trim();
          if (!title) continue;
          let rawRequirementId = String(item.rawRequirementId || '').trim();
          if (rawRequirementId) {
            const raw = findRequirement(rawRequirementId);
            if (!raw) rawRequirementId = '';
          }
          if (!rawRequirementId && pendingBefore) rawRequirementId = pendingBefore.id;
          const dependsOn = (Array.isArray(item.dependsOn) ? item.dependsOn : [])
            .map(value => String(value || '').trim())
            .filter(value => value && findGoal(value));
          const goal = store.createGoal({
            projectId,
            conversationId,
            rawRequirementId,
            title,
            description: item.description,
            dependsOn,
            priority: item.priority,
            progress: item.progress,
            progressNote: item.progressNote,
            sourceBlockId,
          });
          if (goal) added.push(goal);
        }
        if (!added.length) throw new Error('add_goals requires at least one goal with a title');
        publish();
        return { ok: true, added, board: board() };
      }

      if (action === 'update_goal' || action === 'update_goals') {
        const list = action === 'update_goals' && Array.isArray(args?.updates)
          ? args.updates
          : [{ ...(args || {}), goalId: args?.goalId || args?.id }];
        const updated = [];
        for (const item of list) {
          if (!item || typeof item !== 'object') continue;
          const current = findGoal(item.goalId || item.id);
          if (!current) continue;
          const patch = {};
          for (const key of ['status', 'title', 'description', 'priority', 'progress', 'progressNote']) {
            if (Object.prototype.hasOwnProperty.call(item, key)) patch[key] = item[key];
          }
          if (patch.status) patch.status = cleanStatus(patch.status);
          if (patch.status && !store.GOAL_STATUSES.includes(patch.status)) throw new Error(`invalid goal status: ${patch.status}`);
          if (Array.isArray(item.dependsOn)) patch.dependsOn = item.dependsOn.map(String).filter(id => id && findGoal(id));
          const goal = store.updateGoal(current.id, patch);
          if (goal) updated.push(goal);
        }
        if (!updated.length) throw new Error(`${action} requires at least one valid goal update`);
        publish();
        return { ok: true, updated, board: board() };
      }

      if (action === 'update_requirement' || action === 'mark_requirement') {
        const requirementId = String(args?.requirementId || args?.rawRequirementId || '').trim();
        if (!requirementId) throw new Error('requirementId is required');
        const current = findRequirement(requirementId);
        if (!current) throw new Error('raw requirement not found in this task');
        const patch = { sourceBlockId };
        if (Object.prototype.hasOwnProperty.call(args || {}, 'status')) {
          const status = cleanStatus(args.status);
          if (!store.RAW_STATUSES.includes(status)) throw new Error(`invalid raw requirement status: ${status}`);
          patch.status = status;
        }
        if (Object.prototype.hasOwnProperty.call(args || {}, 'completionNote')) {
          patch.completionNote = args.completionNote;
        }
        if (Object.prototype.hasOwnProperty.call(args || {}, 'note') && patch.completionNote === undefined) {
          patch.completionNote = args.note;
        }
        if (!Object.keys(patch).some(key => key !== 'sourceBlockId')) {
          throw new Error('update_requirement requires status or completionNote');
        }
        const updated = store.updateRawRequirement(requirementId, patch);
        publish();
        return { ok: true, rawRequirement: updated, board: board() };
      }

      throw new Error(`unsupported goal_board action: ${action}`);
    },
  };
}

module.exports = { goalBoardTool };
