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
    description: '在当前项目的历史 Block（工作记忆）中检索以前做过的工作。返回候选 Block 的 blockId、标题、摘要、摘要 token 数、状态、分支、分数和归档标记。拿到候选后用 work_get 选择：mode="summary" 取一句话总结，mode="result" 取整个 Block 的回复内容，mode="ask" 把整个 Block 内容和你的问题交给 LLM 总结回答。',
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
    description: '读取 work_search 找到的历史 Block。mode="summary" 直接返回该 Block 的一句话总结；mode="result" 直接返回该 Block 的完整回复内容；mode="ask" 把整个 Block 的完整内容（输入、工作过程、工具调用与结果、最终结果）和 questions 中的问题交给 LLM，按提示词总结后直接把 LLM 的回复作为工具结果返回；mode="process" 分页返回完整本地工作过程（调试用）。ask 参数 questions 可以是问题列表或一段按行分隔的问题文本。',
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
      if (mode === 'summary') return result.content || '（暂无摘要）';
      return result.content || '';
    },
  };
}

module.exports = { workSearchTool, workGetTool };
