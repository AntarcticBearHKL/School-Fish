'use strict';

// Worktree finalization pipeline for task Blocks:
//   1. commit checkpoint of the task worktree changes
//   2. fusion Orchestrator: confirm every parallel child branch is already an
//      ancestor of HEAD (the LLM merges branches itself via shell/read/edit/write)
//   3. parallel thread branches are handed to the enclosing Orchestrator instead
//      of being auto-merged by a fixed merge command
//   4. verification command in the canvas worktree when configured
// There is no MergeManager, merge queue, merge block or automatic merge-back:
// all branch joins are owned by the Orchestrator.
const fs = require('node:fs');
const store = require('./store');
const worktrees = require('./worktrees');
const projectLayout = require('./project-layout');
const gitOps = require('./git-ops');
const { runShellCommand } = require('./tools/shell');

const MAX_FIX_ROUNDS = 3;
const VERIFY_TIMEOUT_MS = 180000;
const MAX_OUTPUT_TAIL = 1600;

function tailOutput(text, max = MAX_OUTPUT_TAIL) {
  const value = String(text || '').trim();
  return value.length > max ? `…${value.slice(-max)}` : value;
}

function patchTaskMeta(taskId, mutator) {
  const task = store.getBlock(taskId);
  if (!task || task.kind !== 'task') return null;
  const meta = { ...(task.inputMeta || {}) };
  mutator(meta);
  return store.updateBlock(taskId, { inputMeta: meta });
}

// All Blocks in a canvas work against that canvas's root worktree/branch:
// serial Orchestrator nodes share the canvas worktree directly. Only parallel
// dispatch threads fork child worktrees, and only explicit publishing touches
// project branches.
function mergeTargetForTask(task, project, projects, mainWorkspace, mainBranch) {
  const canvas = worktrees.canvasWorktreeForBlock(task, project, projects);
  if (canvas) {
    return {
      targetWorktreeId: canvas.worktreeId,
      targetBranch: canvas.branch,
      targetWorkspace: canvas.path,
      targetIsMain: false,
    };
  }
  const meta = task?.inputMeta || {};
  const targetWorktreeId = String(meta.mergeTargetWorktreeId || '').trim();
  if (!targetWorktreeId || targetWorktreeId === String(meta.worktreeId || '')) {
    return { targetWorktreeId: '', targetBranch: mainBranch, targetWorkspace: mainWorkspace, targetIsMain: true };
  }
  const targetBranch = String(meta.mergeTargetBranch || worktrees.branchNameFor(targetWorktreeId));
  let targetPath = worktrees.worktreePath(project, projects, targetWorktreeId);
  if (!targetPath || !fs.existsSync(targetPath)) {
    try {
      targetPath = worktrees.ensureWorktreeExists(project, projects, { worktreeId: targetWorktreeId, worktreeBranch: targetBranch }) || targetPath;
    } catch (_) {}
  }
  if (!targetPath) return { targetWorktreeId: '', targetBranch: mainBranch, targetWorkspace: mainWorkspace, targetIsMain: true };
  return { targetWorktreeId, targetBranch, targetWorkspace: targetPath, targetIsMain: false };
}

function contextForTask(task) {
  if (!task || !task.conversationId) return null;
  const conv = store.getConversationRow(task.conversationId);
  if (!conv) return null;
  const project = store.getProject(conv.project_id);
  if (!project) return null;
  const projects = store.listProjects();
  const mainWorkspace = projectLayout.workspaceDirFor(project);
  const mainBranch = worktrees.ensureProjectMainBranch(project) || project.mainBranch || '';
  const meta = task.inputMeta || {};
  const worktreeId = String(meta.worktreeId || '');
  const target = mergeTargetForTask(task, project, projects, mainWorkspace, mainBranch);
  // workspace / mainBranch are the target (canvas worktree branch).
  const workspace = target.targetWorkspace;
  const targetBranch = target.targetBranch;
  if (!worktreeId) {
    return { conv, project, projects, workspace, mainBranch: targetBranch, targetIsMain: target.targetIsMain, targetWorktreeId: target.targetWorktreeId || '', mainWorkspace, worktreeId: '', branch: '', path: '' };
  }
  const branch = String(meta.worktreeBranch || worktrees.branchNameFor(worktreeId));
  let wtPath = worktrees.worktreePath(project, projects, worktreeId);
  if (!wtPath || !fs.existsSync(wtPath)) {
    try { wtPath = worktrees.ensureWorktreeExists(project, projects, { worktreeId, worktreeBranch: branch }) || wtPath; } catch (_) {}
  }
  return { conv, project, projects, workspace, mainBranch: targetBranch, targetIsMain: target.targetIsMain, targetWorktreeId: target.targetWorktreeId || '', mainWorkspace, worktreeId, branch, path: wtPath || '' };
}

function hasThreadAncestor(task) {
  let current = task;
  const seen = new Set();
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    if (String(current.inputMeta?.threadGroupId || '').trim()) return true;
    current = current.parentBlockId ? store.getBlock(current.parentBlockId) : null;
  }
  return false;
}

// Parallel child branches that are not yet ancestors of the fusion
// Orchestrator's HEAD. The merge itself is always done by the LLM.
function missingChildBranches(task, ctx, groupId) {
  const head = gitOps.revParse(ctx.path, 'HEAD');
  if (!head) return [];
  const children = store.listBlocks(task.conversationId, { includeCompacted: true, compact: true })
    .filter(item => item && item.kind === 'task' && String(item.inputMeta?.threadGroupId || '') === groupId);
  const missing = [];
  for (const child of children) {
    const cm = child.inputMeta || {};
    if (cm.mergedMain) continue;
    const branch = cm.worktreeBranch || (cm.worktreeId ? worktrees.branchNameFor(cm.worktreeId) : '');
    if (!branch) continue;
    const tip = gitOps.revParse(ctx.path, `refs/heads/${branch}`) || '';
    if (tip && gitOps.isAncestor(ctx.path, tip, head)) continue;
    missing.push(branch);
  }
  return missing;
}

async function afterWork(taskBlockId, runtime, { signal } = {}) {
  const task = store.getBlock(taskBlockId);
  if (!task || task.kind !== 'task') return { action: 'done' };
  const ctx = contextForTask(task);
  if (!ctx?.project) return { action: 'done' };
  if (!ctx.path || !ctx.workspace || !ctx.mainBranch) return { action: 'done' };

  const meta = task.inputMeta || {};
  const attempts = Number(meta.verifyAttempts) || 0;
  const isChildWorktree = !!(ctx.path && ctx.workspace && ctx.path !== ctx.workspace);
  const fusionGroupId = String(meta.groupResultOf || '').trim();
  const isFusionTask = !!fusionGroupId;
  // Never auto-stage a half-finished LLM merge: unresolved conflicts stay as
  // they are and are surfaced by the merge completeness check below.
  const unresolvedFusionMerge = isFusionTask && !!(gitOps.mergeHead(ctx.path) || gitOps.unmergedFiles(ctx.path).length);

  // 1. checkpoint commit of everything the task changed
  let commit = { committed: false, hash: gitOps.revParse(ctx.path, 'HEAD') || '' };
  if (!unresolvedFusionMerge) {
    const title = (task.input || '').split(/\r?\n/)[0].slice(0, 48).trim();
    commit = gitOps.commitAll(ctx.path, `YAH: ${title || 'task'} (${task.id})`);
    if (commit.error) {
      const message = `自动提交失败：${commit.error}`;
      return { action: 'fail', error: message };
    }
  }

  // 2. Fusion Orchestrator: verify it actually merged every parallel child
  // branch (visible feedback, same mechanism as verification auto-fix). The
  // merge itself is done by the LLM via shell/read/edit/write, never here.
  if (isFusionTask) {
    const missing = missingChildBranches(task, ctx, fusionGroupId);
    const mergeAttempts = Number(meta.parallelMergeAttempts) || 0;
    if (missing.length) {
      const round = mergeAttempts + 1;
      if (round < MAX_FIX_ROUNDS) {
        patchTaskMeta(task.id, m => { m.parallelMergeAttempts = round; });
        const message = [
          '【并行子分支尚未全部合并】',
          `以下并行子分支还没有合入当前分支（${ctx.branch || ctx.mainBranch}）：${missing.join('、')}。`,
          '请立即用 `shell` 执行 `git merge <子分支>` 完成合并；遇到冲突用 `read` / `edit` / `write` 解决并 `git add` / `git commit`。',
          '确认所有子分支都已合入当前分支后，再给出最终报告或继续分派下一轮任务。',
        ].join('\n');
        runtime?.process?.push({ kind: 'feedback', round: Number(runtime.round) || 0, text: message, at: Date.now() });
        runtime?.working?.push({ role: 'user', content: message });
        return { action: 'retry' };
      }
      const error = `并行子分支未全部合并：${missing.join('、')}`;
      patchTaskMeta(task.id, m => { m.pipelinePhase = 'merge_incomplete'; });
      return { action: 'fail', error };
    }
    if (mergeAttempts > 0) patchTaskMeta(task.id, m => { delete m.parallelMergeAttempts; });
  }

  // 3. A task that lives in a parallel thread's forked branch (the thread
  // itself or any nested node created under it) is never merged by a fixed
  // pipeline command: the fusion Orchestrator above that thread merges the
  // branch itself after reading its result. A nested fusion Orchestrator has
  // already passed the completeness check above; only its resulting thread
  // branch is handed to the outer Orchestrator.
  if (isChildWorktree && hasThreadAncestor(task)) {
    patchTaskMeta(task.id, m => {
      m.pipelinePhase = 'delegated';
      m.delegatedMerge = true;
      delete m.mergedMain;
      delete m.mergedBranch;
      delete m.verifyAttempts;
    });
    return { action: 'done' };
  }

  // 4. verification command in the canvas worktree itself.
  const command = String(ctx.project.verifyCommand || '').trim();
  if (command && !isChildWorktree) {
    const result = await runShellCommand(command, ctx.path, { timeoutMs: VERIFY_TIMEOUT_MS, signal, ctx: { blockId: taskBlockId } });
    if (signal?.aborted) return { action: 'cancelled' };
    const output = tailOutput(result.output);
    if (!result.ok) {
      const round = attempts + 1;
      patchTaskMeta(task.id, m => {
        m.verifyAttempts = round;
        m.lastVerify = { ok: false, command, exitCode: result.exitCode, at: Date.now(), output };
      });
      if (round < MAX_FIX_ROUNDS) {
        const message = [
          `【合回前验证未通过】`,
          `系统已在当前 worktree 运行验证命令 \`${command}\`，未通过（退出码 ${result.exitCode}${result.timedOut ? '，超时' : ''}，第 ${round} 次修复）。`,
          '输出（尾部）：',
          '```',
          output || '(无输出)',
          '```',
          '请直接在当前 worktree 修复这些问题并完成任务；不要重复无关工作。完成后系统会再次自动验证。',
        ].join('\n');
        runtime?.process?.push({ kind: 'feedback', round: Number(runtime.round) || 0, text: message, at: Date.now() });
        runtime?.working?.push({ role: 'user', content: message });
        return { action: 'retry' };
      }
      const error = `验证未通过（已自动尝试修复 ${MAX_FIX_ROUNDS} 轮）`;
      patchTaskMeta(task.id, m => { m.pipelinePhase = 'verify_failed'; });
      return { action: 'fail', error };
    }
    patchTaskMeta(task.id, m => {
      m.verifyAttempts = 0;
      m.lastVerify = { ok: true, command, exitCode: result.exitCode, at: Date.now(), output };
    });
  }

  patchTaskMeta(task.id, m => {
    m.pipelinePhase = 'completed';
  });
  return { action: 'done' };
}

module.exports = {
  afterWork,
  contextForTask,
};
