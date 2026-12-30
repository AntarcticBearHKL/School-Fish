'use strict';

// send_report: send a completion report to the user for one requirement.
// The report is persisted in requirement_reports, published to the UI, and
// when requirementId is given the requirement is marked done (completion
// confirmed), which lets the goal loop stop once no other work remains.
const store = require('../store');
const events = require('../engine/events');
const agentScope = require('../agent-scope');

function sendReportTool() {
  return {
    name: 'send_report',
    description: 'Send a completion report to the user. Use this when a requirement is judged complete (after all its goals are done and verified). The report is saved and shown to the user immediately. Pass requirementId to link the report to a raw requirement and mark that requirement done (this is what ends its goal loop). If the requirement is not actually complete yet, do NOT call send_report; add more goals with goal_board instead.',
    parallelSafe: false,
    requiresApproval: false,
    timeoutMs: 30000,
    async execute(args, ctx) {
      const parsedAgent = agentScope.parseAgentKey(ctx?.agentId);
      const role = parsedAgent?.role || agentScope.normalizeRole(ctx?.agentId, 'worker');
      if (role !== 'orch') throw new Error('send_report is only available to Orchestrator');
      const conversationId = String(ctx?.conversationId || '').trim();
      if (!conversationId) throw new Error('send_report requires a conversation context');
      const conv = store.getConversationRow(conversationId);
      if (!conv) throw new Error('conversation not found');
      const projectId = String(ctx?.projectId || conv.project_id || '').trim();
      const title = String(args?.title || '').trim();
      const content = String(args?.content ?? args?.report ?? '').trim();
      if (!title) throw new Error('title is required');
      if (!content) throw new Error('content is required');
      const requirementId = String(args?.requirementId || args?.rawRequirementId || '').trim();
      let requirement = null;
      if (requirementId) {
        requirement = store.getRawRequirement(requirementId);
        if (!requirement || requirement.projectId !== projectId || (requirement.conversationId && requirement.conversationId !== conversationId)) {
          throw new Error('raw requirement not found in this task');
        }
      }
      const report = store.createRequirementReport({
        projectId,
        conversationId,
        requirementId: requirement ? requirement.id : '',
        blockId: String(ctx?.blockId || ''),
        title,
        content,
      });
      if (requirement) {
        requirement = store.updateRawRequirement(requirement.id, {
          status: 'done',
          completionNote: String(args?.completionNote || args?.note || '').trim() || title,
          sourceBlockId: String(ctx?.blockId || ''),
        });
      }
      try { events.publish({ type: 'goals', projectId, conversationId }); } catch (_) {}
      try { events.publish({ type: 'report', report, requirement, projectId, conversationId }); } catch (_) {}
      return { ok: true, report, requirement, board: store.boardForConversation(conversationId, projectId) };
    },
  };
}

module.exports = { sendReportTool };
