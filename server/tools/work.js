'use strict';

// work_search / work_get: retrieve previous Blocks through the work index
// (summary vectors + keyword metadata). Only work_get counts as a strong
// reference; work_search records a lightweight search_hit for debugging.
const workIndex = require('../work-index');

function workSearchTool() {
  return {
    name: 'work_search',
    description: '在当前项目的历史 Block（工作记忆）中检索以前做过的工作。返回候选 Block 的 blockId、标题、摘要、摘要 token 数、状态、分支、分数和归档标记；需要完整结果或完整过程时再用 work_get 读取。',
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
    description: '读取指定历史 Block 的完整结果（mode="result"）或完整本地工作过程（mode="process"：输入、工具调用与结果、最终结果）。结果较长时分页返回，用 nextCursor 继续读取；每次只返回一页。调用此工具会被计为强引用。',
    parallelSafe: true,
    requiresApproval: false,
    timeoutMs: 30000,
    async execute(args, ctx) {
      const blockId = String(args?.blockId || args?.block_id || '').trim();
      if (!blockId) throw new Error('blockId is required');
      const mode = args?.mode === 'process' ? 'process' : 'result';
      const cursor = Math.max(0, Number(args?.cursor) || 0);
      const result = workIndex.getWork(blockId, {
        mode,
        cursor,
        sourceBlockId: ctx?.blockId || '',
      });
      return {
        blockId: result.blockId,
        title: result.title,
        mode: result.mode,
        content: result.content,
        cursor: result.cursor,
        nextCursor: result.nextCursor,
        totalChars: result.totalChars,
        done: result.done,
        summary: result.summary,
        summaryTokens: result.summaryTokens,
        summaryTokensEstimated: result.summaryTokensEstimated,
        status: result.status,
        branch: result.branch,
        archived: result.archived,
        refCount: result.refCount,
      };
    },
  };
}

module.exports = { workSearchTool, workGetTool };
