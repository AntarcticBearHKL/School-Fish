'use strict';

// dispatch_tasks: the Worker calls this tool to split its current task into a
// batch of parallel subtasks. Every subtask becomes a child task block with
// its own worktree / Merge lips; the parent pauses until every child reaches a
// terminal state, then resumes with a join summary. No batch-size, concurrency
// or nesting limits are imposed.
function dispatchTasksTool() {
  return {
    name: 'dispatch_tasks',
    description: '将当前任务拆分为多个可并行执行的子任务并一次性创建并行任务节点（文件夹节点）。每个子任务会成为该节点内的普通任务 Block，各自获得从当前分支 fork 的 worktree/分支并自动合入当前分支；全部完成后所有结果打包为一条文本交给后续节点继续处理。任务数量、并发与嵌套均不设上限。子任务应尽量职责独立、避免同时修改同一文件。',
    parallelSafe: false,
    requiresApproval: false,
    timeoutMs: 300000,
    async execute(args, ctx) {
      const groupManager = require('../group-manager');
      return groupManager.dispatchTasks(ctx?.blockId, args || {});
    },
  };
}

module.exports = { dispatchTasksTool };
