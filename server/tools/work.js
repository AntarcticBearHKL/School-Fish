'use strict';

// work_search / work_get: retrieve previous Blocks through the work index.
// work_get exposes every long-term memory layer of a Block:
//  - summary:  one-paragraph Block work summary
//  - facts:    every extracted factual statement
//  - keywords: every extracted search keyword
//  - result:   the entire final reply content of the Block
//  - ask:      send the Block's complete content plus a list of questions to
//              the model with a designed prompt, and return the model's reply
//  - process:  the complete local transcript (paginated, debugging)
// Only work_get / its ask call counts as a strong reference.
const workIndex = require('../work-index');
const workAsk = require('../work-ask');

function workSearchTool() {
  return {
    name: 'work_search',
    description: 'Search the project knowledge base (every historical Block\'s reviewed summary, facts, keywords, result and asks). Returns candidate Blocks with blockId, title, summary, facts, keywords, reviewed/reviewCount, knowledgeTime, summary token count, status, branch, score, and archived flag. Knowledge is temporal: when facts conflict, trust the newer knowledgeTime (later Block) over older Blocks. Then use work_get to choose: mode="summary" for the summary, mode="facts" for all factual items, mode="keywords" for search keywords, mode="result" for the Block\'s full reply content, or mode="ask" to have an LLM answer your questions from the whole Block.',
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
          facts: item.facts || [],
          keywords: item.keywords || [],
          reviewed: !!item.reviewed,
          reviewCount: Number(item.reviewCount) || 0,
          knowledgeTime: Number(item.knowledgeTime) || 0,
          ...(Array.isArray(item.supersededBy) && item.supersededBy.length ? { supersededBy: item.supersededBy } : {}),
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
    description: 'Read a historical Block found by work_search. mode="summary" returns the Block\'s one-paragraph summary of what it did; mode="facts" returns every factual item extracted from the Block; mode="keywords" returns the extracted search keywords; mode="result" returns the Block\'s complete final reply; mode="ask" sends the full Block content (input, work process, tool calls and results, final result) plus the questions to an LLM and returns its answer directly as the tool result; mode="process" pages through the complete local work transcript (debugging). For ask, questions may be a list of questions or newline-separated question text.',
    parallelSafe: false,
    requiresApproval: false,
    timeoutMs: 180000,
    async execute(args, ctx) {
      const blockId = String(args?.blockId || args?.block_id || '').trim();
      if (!blockId) throw new Error('blockId is required');
      const rawMode = String(args?.mode || 'summary').toLowerCase();
      const mode = ['summary', 'facts', 'keywords', 'result', 'ask', 'process'].includes(rawMode) ? rawMode : 'summary';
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
      if (mode === 'facts') return result.content || '(no facts yet)';
      if (mode === 'keywords') return result.content || '(no keywords yet)';
      return result.content || '';
    },
  };
}

module.exports = { workSearchTool, workGetTool };
