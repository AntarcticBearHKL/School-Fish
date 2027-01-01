'use strict';

// goal_board: project-shared goal board access for chains. All chains of all
// workspaces in a project see the same board. A chain looks at the shared
// board, claims one open goal itself when it wants to work on it, optionally
// decomposes a requirement into more goals, and completes the goal when done.
// The server only provides atomic claim/release/complete operations; it does
// not assign work or rank chains.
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

function chainRootFor(ctx) {
  const blockId = String(ctx?.blockId || '').trim();
  if (!blockId) return null;
  try {
    const chain = store.getChain(blockId, { compact: true });
    return chain.find(block => block && block.kind === 'agent' && !block.parentBlockId)
      || chain.find(block => block && block.kind === 'agent')
      || null;
  } catch (_) {
    return null;
  }
}

function goalBoardTool() {
  return {
    name: 'goal_board',
    description: 'Read and update the project-shared goal board. All chains in all workspaces of a project share the same board. The board has rawRequirements (original requirements with status, progress, linked goals and reports) and goals (work units with status open/doing/done/blocked/cancelled, progress, claimedByChainId/claimedByConversationId, rawRequirementId, testBundle/testBundleWorkspaceId, dependencies, linked tasks). Goals sharing the same testBundle under a requirement must be tested together and are locked to one workspace once any of them is claimed; heartbeat only offers them to chains in that workspace and claim_goal rejects other workspaces. Actions: "list" returns the whole project board plus your chain id and goals you currently claimed; "claim_goal" atomically claims one open goal for your chain; "release_goal" releases a goal you claimed; "complete_goal" marks a goal you claimed as done (and automatically marks its requirement done when all goals of that requirement are done); "add_goals" adds more goals under a requirement (defaults to the requirement of your currently claimed goal) and accepts testBundle per goal; "update_goal"/"update_goals" update goal status/progress/notes/testBundle; "update_requirement"/"mark_requirement" update a raw requirement. Claim before completing, never touch a goal claimed by another chain, and use dispatch_tasks to implement claimed goals (except pure planning goals like analyzing a requirement).',
    parallelSafe: false,
    requiresApproval: false,
    timeoutMs: 30000,
    async execute(args, ctx) {
      requireRequester(ctx);
      const conversationId = String(ctx?.conversationId || '').trim();
      if (!conversationId) throw new Error('goal_board requires a conversation context');
      const conv = store.getConversationRow(conversationId);
      if (!conv) throw new Error('conversation not found');
      const projectId = String(ctx?.projectId || conv.project_id || '').trim();
      const sourceBlockId = String(ctx?.blockId || '').trim();
      const chainRoot = chainRootFor(ctx);
      const chainId = String(chainRoot?.id || '').trim();
      const action = String(args?.action || 'list').trim().toLowerCase();
      const publish = () => {
        try { events.publish({ type: 'goals', projectId, conversationId }); } catch (_) {}
      };
      const scheduleSoon = () => {
        try { require('../goal-loop').scheduleSoon?.(); } catch (_) {}
      };
      const board = () => store.boardForProject(projectId, { archivedLimit: 0 });
      const findGoal = goalId => {
        const goal = store.getGoal(String(goalId || '').trim());
        if (!goal || goal.projectId !== projectId) return null;
        return goal;
      };
      const findRequirement = requirementId => {
        const raw = store.getRawRequirement(String(requirementId || '').trim());
        if (!raw || raw.projectId !== projectId) return null;
        return raw;
      };
      const myClaimedGoals = () => {
        if (!chainId) return [];
        return store.listGoals({ projectId, statuses: ['doing'], limit: 500 })
          .filter(goal => goal.claimedByChainId === chainId);
      };
      const defaultClaimedGoal = () => myClaimedGoals()
        .sort((a, b) => (Number(b.claimedAt) || 0) - (Number(a.claimedAt) || 0))[0] || null;

      if (action === 'list') {
        const current = board();
        const annotate = list => (Array.isArray(list) ? list : []).map(goal => ({
          ...goal,
          claimableByCurrentWorkspace: !goal.testBundleWorkspaceId || goal.testBundleWorkspaceId === conversationId,
          dependenciesReady: store.goalDependenciesReady(goal),
        }));
        const goals = annotate(current.goals);
        return {
          ok: true,
          ...current,
          goals,
          activeGoals: annotate(current.activeGoals),
          chainId,
          chainConversationId: conversationId,
          myClaimedGoals: chainId ? goals.filter(goal => goal.status === 'doing' && goal.claimedByChainId === chainId) : [],
        };
      }

      if (action === 'claim_goal') {
        if (!chainId) throw new Error('Unable to identify the current chain: the current Block is not under the chain Agent root node');
        const goalId = String(args?.goalId || args?.id || '').trim();
        if (!goalId) throw new Error('claim_goal requires goalId');
        const goal = findGoal(goalId);
        if (!goal) throw new Error('goal not found in this project');
        const claimed = store.claimGoal(goal.id, {
          chainId,
          conversationId,
          blockId: sourceBlockId,
          leaseMs: store.DEFAULT_CLAIM_LEASE_MS,
        });
        let branchInfo = null;
        let linkedDesignId = '';
        try {
          const project = store.getProject(projectId);
          const freshRoot = store.getBlock(chainId);
          if (project && freshRoot) {
            branchInfo = require('../worktrees').activateChainGoal(project, freshRoot, claimed);
          }
          for (const depId of Array.isArray(claimed.dependsOn) ? claimed.dependsOn : []) {
            const depDesign = store.designForGoal(depId);
            if (depDesign) { linkedDesignId = depDesign.id; break; }
          }
          if (!linkedDesignId && claimed.rawRequirementId) {
            const approved = store.listDesigns({ projectId, requirementId: claimed.rawRequirementId, status: 'approved', limit: 1 })[0];
            if (approved) linkedDesignId = approved.id;
          }
          if (sourceBlockId) {
            const taskBlock = store.getBlock(sourceBlockId);
            if (taskBlock) {
              store.updateBlock(taskBlock.id, {
                inputMeta: {
                  ...(taskBlock.inputMeta || {}),
                  ...(branchInfo ? {
                    worktreeBranch: branchInfo.worktreeBranch,
                    activeGoalId: String(claimed.id || ''),
                    activeRequirementId: branchInfo.requirementId,
                    activeTestBundle: branchInfo.testBundle,
                    activeBundleBranch: branchInfo.bundleBranch,
                  } : {}),
                  ...(linkedDesignId ? { designId: linkedDesignId } : {}),
                },
              });
            }
          }
        } catch (error) {
          try { store.releaseGoal(claimed.id, { chainId }); } catch (_) {}
          throw error;
        }
        publish();
        return {
          ok: true,
          goal: claimed,
          chainId,
          chainBranch: branchInfo?.worktreeBranch || '',
          bundleBranch: branchInfo?.bundleBranch || '',
          designId: linkedDesignId,
          board: board(),
        };
      }

      if (action === 'release_goal') {
        if (!chainId) throw new Error('Unable to identify the current chain: the current Block is not under the chain Agent root node');
        let goalId = String(args?.goalId || args?.id || '').trim();
        if (!goalId) {
          const active = defaultClaimedGoal();
          if (!active) throw new Error('release_goal requires goalId (no active claimed goal)');
          goalId = active.id;
        }
        const goal = findGoal(goalId);
        if (!goal) throw new Error('goal not found in this project');
        if (goal.status === 'done') throw new Error('Goal is already done and cannot be released');
        if (goal.status === 'doing' && goal.claimedByChainId && goal.claimedByChainId !== chainId) {
          throw new Error(`Goal is claimed by another chain (${goal.claimedByChainId}) and cannot be released`);
        }
        const released = store.releaseGoal(goal.id, { chainId });
        publish();
        scheduleSoon();
        return { ok: true, goal: released, board: board() };
      }

      if (action === 'complete_goal') {
        if (!chainId) throw new Error('Unable to identify the current chain: the current Block is not under the chain Agent root node');
        let goalId = String(args?.goalId || args?.id || '').trim();
        if (!goalId) {
          const active = defaultClaimedGoal();
          if (!active) throw new Error('complete_goal requires goalId (no active claimed goal)');
          goalId = active.id;
        }
        const goal = findGoal(goalId);
        if (!goal) throw new Error('goal not found in this project');
        if (goal.status === 'done') {
          return { ok: true, goal, alreadyDone: true, board: board() };
        }
        if (goal.design) {
          throw new Error('Design goals are completed automatically when the user approves the design on the canvas; do not call complete_goal for a design goal');
        }
        if (goal.status === 'open') throw new Error('Goal has not been claimed yet; claim it with claim_goal first');
        if (goal.status !== 'doing') throw new Error(`Goal is in status ${goal.status} and cannot be completed`);
        if (goal.claimedByChainId && goal.claimedByChainId !== chainId) {
          throw new Error(`Goal is claimed by another chain (${goal.claimedByChainId}) and cannot be completed by the current chain`);
        }
        const note = args?.progressNote !== undefined
          ? args.progressNote
          : (args?.note !== undefined ? args.note : (args?.completionNote || ''));
        const done = store.completeGoal(goal.id, {
          chainId,
          conversationId,
          blockId: sourceBlockId,
          note,
        });
        publish();
        scheduleSoon();
        const raw = done?.rawRequirementId ? store.getRawRequirement(done.rawRequirementId) : null;
        return { ok: true, goal: done, rawRequirement: raw, board: board() };
      }

      if (action === 'add_goals') {
        const input = Array.isArray(args?.goals) && args.goals.length
          ? args.goals
          : [{
              title: args?.title,
              description: args?.description,
              rawRequirementId: args?.rawRequirementId,
              dependsOn: args?.dependsOn,
              priority: args?.priority,
              progress: args?.progress,
              progressNote: args?.progressNote,
              design: args?.design,
              testBundle: args?.testBundle !== undefined ? args.testBundle : args?.testBundleId,
            }];
        const activeClaim = defaultClaimedGoal();
        let defaultRawId = String(args?.rawRequirementId || activeClaim?.rawRequirementId || '').trim();
        if (!defaultRawId) {
          const openRaws = store.listRawRequirements({ projectId, limit: 500 })
            .filter(raw => raw.status !== 'done' && raw.status !== 'cancelled');
          if (openRaws.length === 1) defaultRawId = openRaws[0].id;
        }
        const added = [];
        for (const item of input) {
          if (!item || typeof item !== 'object') continue;
          const title = String(item.title || '').trim();
          if (!title) continue;
          let rawRequirementId = String(item.rawRequirementId || defaultRawId || '').trim();
          if (rawRequirementId) {
            const raw = findRequirement(rawRequirementId);
            if (!raw) throw new Error(`raw requirement not found in this project: ${rawRequirementId}`);
            rawRequirementId = raw.id;
          }
          if (!rawRequirementId) {
            throw new Error('add_goals requires rawRequirementId (or claim a goal under the requirement first)');
          }
          const dependsOn = (Array.isArray(item.dependsOn) ? item.dependsOn : [])
            .map(value => String(value || '').trim())
            .filter(value => value && findGoal(value));
          const testBundle = item.testBundle !== undefined ? item.testBundle : item.testBundleId;
          const design = item.design === true || item.design === 1 || String(item.design) === 'true';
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
            design,
            testBundle,
            sourceBlockId,
          });
          if (goal) added.push(goal);
        }
        if (!added.length) throw new Error('add_goals requires at least one goal with a title');
        publish();
        scheduleSoon();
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
          if (Object.prototype.hasOwnProperty.call(item, 'testBundle')) patch.testBundle = item.testBundle;
          else if (Object.prototype.hasOwnProperty.call(item, 'testBundleId')) patch.testBundle = item.testBundleId;
          if (patch.status) patch.status = cleanStatus(patch.status);
          if (patch.status && !store.GOAL_STATUSES.includes(patch.status)) throw new Error(`invalid goal status: ${patch.status}`);
          if (current.design && patch.status && patch.status !== current.status) {
            throw new Error('Design goal status is managed automatically: it completes only when the user approves the design');
          }
          if (Array.isArray(item.dependsOn)) patch.dependsOn = item.dependsOn.map(String).filter(id => id && findGoal(id));
          const goal = store.updateGoal(current.id, patch);
          if (goal) updated.push(goal);
        }
        if (!updated.length) throw new Error(`${action} requires at least one valid goal update`);
        publish();
        scheduleSoon();
        return { ok: true, updated, board: board() };
      }

      if (action === 'update_requirement' || action === 'mark_requirement') {
        const requirementId = String(args?.requirementId || args?.rawRequirementId || '').trim();
        if (!requirementId) throw new Error('requirementId is required');
        const current = findRequirement(requirementId);
        if (!current) throw new Error('raw requirement not found in this project');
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

function requireRequester(ctx) {
  requireOrchestrator(ctx, 'goal_board');
}

module.exports = { goalBoardTool };
