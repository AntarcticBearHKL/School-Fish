'use strict';

// dispatch_tasks: the Worker calls this tool to split its current task into a
// batch of parallel subtasks. Every subtask becomes a child task block with
// its own forked worktree; the next fusion Orchestrator merges every child branch
// terminal state, then resumes with a join summary. No batch-size, concurrency
// or nesting limits are imposed.
function dispatchTasksTool() {
  return {
    name: 'dispatch_tasks',
    description: 'Split the current orchestration task into parallel Worker subtasks and create a parallel task node (folder node) in one batch. Each subtask becomes a normal task Block inside the node with its own worktree/branch forked from the current branch; when all finish, every result is packed into one text for the following Orchestrator to merge and continue. Use goalIds to link tasks to goal-board goals and dependsOn (1-based task indexes or titles in this batch) to enforce ordering; dependent tasks start from the prerequisite branch and only run after it is done. Every unfinished goal on the goal board (status open/doing) must be referenced by at least one task in this batch, otherwise the call is rejected and lists the uncovered goals; goalIds must reference real goals of this task. The number of tasks, concurrency, and nesting are unlimited. Keep subtasks independent and avoid editing the same files at the same time.',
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
