'use strict';

// work_search / work_get: retrieve previous Blocks through the work index.
// work_get has three practical choices (+ optional process debug):
//  - summary: one-line Block work summary
//  - result:  the entire final reply content of the Block
//  - ask:     send the Block's complete content plus a list of questions to
//             the model with a designed prompt, and return the model's reply
// Only work_get / its ask call counts as a strong reference.
const workIndex = require('../work-index');
const workAsk = require('../work-ask');

function workSearchTool() {
  return {
    name: 'work_search',
    description: 'Search previous work in this project\'s historical Blocks (work memory). Returns candidate Blocks with blockId, title, summary, summary token count, status, branch, score, and archived flag. Then use work_get to choose: mode="summary" for a one-line summary, mode="result" for the Block\'s full reply content, or mode="ask" to have an LLM answer your questions from the whole Block.',
    parallelSafe: true,
    requiresApproval: false,
    timeoutMs: 30000,
    async execute(args, ctx) {
      const query = String(args?.query || '').trim();
      if (!query) throw new Error('query is required');
      const limit = Math.max(1, Math.min(20, Number(args?.limit) || 5));
      const scope = args?.scope === 'all' ? 'all' : 'project';
      const includeArchived = args?.include_archived !== false;
      const results = workIndex.search(query, {
        projectId: ctx?.projectId || '',
        scope,
        limit,
        includeArchived,
        sourceBlockId: ctx?.blockId || '',
      });
      return {
        query,
        scope: scope === 'all' || !ctx?.projectId ? 'all' : 'project',
        includeArchived,
        count: results.length,
        results: results.map(item => ({
          blockId: item.blockId,
          title: item.title,
          summary: item.summary,
          summaryTokens: item.summaryTokens,
          summaryTokensEstimated: item.summaryTokensEstimated,
          summaryStatus: item.summaryStatus,
          status: item.status,
          branch: item.branch,
          archived: item.archived,
          score: item.score,
          refCount: item.refCount,
          updatedAt: item.updatedAt,
        })),
      };
    },
  };
}

function workGetTool() {
  return {
    name: 'work_get',
    description: 'Read a historical Block found by work_search. mode="summary" returns the Block\'s one-line summary; mode="result" returns the Block\'s complete final reply; mode="ask" sends the full Block content (input, work process, tool calls and results, final result) plus the questions to an LLM and returns its answer directly as the tool result; mode="process" pages through the complete local work process (debugging). For ask, questions may be a list of questions or newline-separated question text.',
    parallelSafe: false,
    requiresApproval: false,
    timeoutMs: 180000,
    async execute(args, ctx) {
      const blockId = String(args?.blockId || args?.block_id || '').trim();
      if (!blockId) throw new Error('blockId is required');
      const rawMode = String(args?.mode || 'summary').toLowerCase();
      const mode = ['summary', 'result', 'ask', 'process'].includes(rawMode) ? rawMode : 'summary';
      const sourceBlockId = ctx?.blockId || '';
      if (mode === 'ask') {
        const questions = args?.questions ?? args?.question ?? '';
        const trace = await workAsk.askBlock({ blockId, questions });
        if (!trace.ok) throw new Error(trace.error || 'work ask failed');
        try { workIndex.recordReference(blockId, sourceBlockId, 'ask', { dedupeMs: 5 * 60 * 1000, strong: true }); } catch (_) {}
        return trace.output;
      }
      if (mode === 'process') {
        const cursor = Math.max(0, Number(args?.cursor) || 0);
        const result = workIndex.getWork(blockId, { mode: 'process', cursor, sourceBlockId });
        return {
          blockId: result.blockId,
          title: result.title,
          mode: result.mode,
          content: result.content,
          cursor: result.cursor,
          nextCursor: result.nextCursor,
          totalChars: result.totalChars,
          done: result.done,
        };
      }
      const result = workIndex.getWork(blockId, { mode, sourceBlockId });
      if (mode === 'summary') return result.content || '(no summary yet)';
      return result.content || '';
    },
  };
}

module.exports = { workSearchTool, workGetTool };
