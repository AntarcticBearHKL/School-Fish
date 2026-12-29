'use strict';

// Worktree pipeline for Worker task blocks:
//   entry Merge lip  : merge latest main into the task worktree before work
//   work + auto commit
//   verify command in the worktree (fail -> feed output back to the same block, max 3 rounds)
//   exit Merge lip   : top-level tasks queue merge-back to MergeManager
// Parallel thread branches (and nested nodes under them) skip the fixed
// merge-back: their enclosing fusion Orchestrator merges those child branches
// itself via its prompt and shell/read/edit/write tools, then the merge
// completeness check below confirms every child branch is an ancestor of HEAD.
// The task only becomes 'done' after the merge-back succeeds. Conflicts pause
// the flow and can be resolved by a system conflict-resolution Worker block,
// manually in the folder, or aborted.
const fs = require('node:fs');
const store = require('./store');
const events = require('./engine/events');
const worktrees = require('./worktrees');
const projectLayout = require('./project-layout');
const gitOps = require('./git-ops');
const mergeBlocks = require('./merge-blocks');
const mergeManager = require('./merge-manager');
const agents = require('./agents');
const { runShellCommand } = require('./tools/shell');
const { isPauseSignal } = require('./engine/abort');

const MAX_FIX_ROUNDS = 3;
const VERIFY_TIMEOUT_MS = 180000;
const MAX_OUTPUT_TAIL = 1600;
const confirmWaiters = new Map(); // taskId -> [{ resolve, signal, onAbort }]
let initialized = false;

function tailOutput(text, max = MAX_OUTPUT_TAIL) {
  const value = String(text || '').trim();
  return value.length > max ? `…${value.slice(-max)}` : value;
}

function shortOid(oid) { return String(oid || '').slice(0, 7); }

function publishBlock(block) {
  if (block) events.publish({ type: 'block', block });
}

function patchTaskMeta(taskId, mutator) {
  const task = store.getBlock(taskId);
  if (!task || task.kind !== 'task') return null;
  const meta = { ...(task.inputMeta || {}) };
  mutator(meta);
  const updated = store.updateBlock(taskId, { inputMeta: meta });
  publishBlock(updated);
  return updated;
}

// All Blocks in a canvas work against that canvas's root worktree/branch:
// serial nodes share the canvas worktree directly, and forked child worktrees
// only merge back into the canvas worktree branch (never directly into the
// project's publish/main branch). Only explicit publishing touches project
// branches.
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

function mergeTargetOptions(task, ctx = null) {
  if (ctx?.targetWorktreeId) {
    return { targetWorktreeId: ctx.targetWorktreeId, targetBranch: ctx.mainBranch || '' };
  }
  const meta = task?.inputMeta || {};
  const targetWorktreeId = String(meta.mergeTargetWorktreeId || '').trim();
  if (!targetWorktreeId) return {};
  return { targetWorktreeId, targetBranch: String(meta.mergeTargetBranch || '') };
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
  // workspace / mainBranch are the merge target (main for normal tasks, the
  // orchestrator branch for parallel threads).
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

function countCommits(workspace, from, to) {
  if (!from || !to) return 0;
  return Number(gitOps.run(workspace, ['rev-list', '--count', `${from}..${to}`]).out) || 0;
}

function leaveBlockOf(taskId) {
  return mergeBlocks.forOwnerTask(taskId).leave;
}

function enterBlockOf(taskId) {
  return mergeBlocks.forOwnerTask(taskId).enter;
}

/* ======================= entry Merge lip ======================= */

async function prepareEntry(taskBlockId, { signal } = {}) {
  const task = store.getBlock(taskBlockId);
  if (!task || !mergeBlocks.isMergeableTask(task)) return { proceed: true };
  const ctx = contextForTask(task);
  if (!ctx) return { proceed: true };
  const pair = mergeBlocks.ensureForTask(task);
  const enter = pair.enter;
  if (!enter) return { proceed: true };
  if (!ctx.path || !ctx.workspace || !ctx.mainBranch) {
    mergeBlocks.updateMergeBlock(enter.id, {
      status: 'done',
      meta: { mergeState: 'skipped', error: '' },
      log: [{ text: '没有可用的 git 仓库或主分支，跳过入场同步', tone: 'warn' }],
    });
    return { proceed: true };
  }
  if (signal?.aborted) return { proceed: false, reason: 'cancelled' };

  // A merge left in progress by a previous conflict: stay paused until resolved.
  const unmerged = gitOps.unmergedFiles(ctx.path);
  if (gitOps.mergeHead(ctx.path) || unmerged.length) {
    const updated = mergeBlocks.updateMergeBlock(enter.id, {
      status: 'error',
      error: '合并主分支冲突',
      meta: { mergeState: 'conflict', conflictFiles: unmerged, error: '合并主分支时发生冲突' },
    });
    ensureAutoResolver(updated);
    return { proceed: false, reason: 'conflict' };
  }

  mergeBlocks.updateMergeBlock(enter.id, {
    status: 'running',
    error: null,
    meta: { mergeState: 'syncing', error: '', conflictFiles: [], startedAt: Date.now() },
    log: [{ text: `开始把主分支 ${ctx.mainBranch} 同步到 ${ctx.branch}`, tone: 'info' }],
  });
  try { worktrees.ensureRepoReady(ctx.project); } catch (error) {
    mergeBlocks.updateMergeBlock(enter.id, {
      status: 'done',
      meta: { mergeState: 'skipped', error: '' },
      log: [{ text: `仓库不可用，跳过入场同步：${error?.message || error}`, tone: 'warn' }],
    });
    return { proceed: true };
  }
  const mainOid = gitOps.revParse(ctx.workspace, `refs/heads/${ctx.mainBranch}`) || gitOps.revParse(ctx.workspace, 'HEAD');
  if (!mainOid) {
    mergeBlocks.updateMergeBlock(enter.id, { status: 'done', meta: { mergeState: 'skipped' }, log: [{ text: '主分支还没有提交，跳过入场同步', tone: 'warn' }] });
    return { proceed: true };
  }
  const tip = gitOps.revParse(ctx.path, 'HEAD');
  if (!tip) {
    mergeBlocks.updateMergeBlock(enter.id, { status: 'done', meta: { mergeState: 'skipped' }, log: [{ text: 'worktree 分支还没有提交，跳过入场同步', tone: 'warn' }] });
    return { proceed: true };
  }
  if (gitOps.isAncestor(ctx.path, mainOid, tip)) {
    mergeBlocks.updateMergeBlock(enter.id, {
      status: 'done',
      meta: { mergeState: 'synced', mainCommit: mainOid, error: '', syncedAt: Date.now() },
      log: [{ text: `已是最新主分支 ${ctx.mainBranch} @ ${shortOid(mainOid)}`, tone: 'ok' }],
    });
    return { proceed: true };
  }
  if (gitOps.isDirty(ctx.path)) {
    gitOps.commitAll(ctx.path, `YAH: snapshot before entry sync (${task.id})`);
    mergeBlocks.updateMergeBlock(enter.id, { log: [{ text: '已先提交 worktree 中未提交的改动（快照）', tone: 'info' }] });
  }
  const incoming = countCommits(ctx.workspace, tip, mainOid);
  const merged = gitOps.mergeInto(ctx.path, mainOid, { message: `YAH: 进入 Merge 合入主分支 ${ctx.mainBranch} 到 ${ctx.branch}` });
  if (merged.conflict) {
    const files = merged.files || [];
    const updated = mergeBlocks.updateMergeBlock(enter.id, {
      status: 'error',
      error: '合并主分支冲突',
      meta: { mergeState: 'conflict', conflictFiles: files, mainCommit: mainOid, error: '合并主分支时发生冲突' },
      log: [{ text: `合入主分支发生冲突，等待解决：${files.join(', ') || '未解决冲突'}`, tone: 'error' }],
    });
    ensureAutoResolver(updated);
    return { proceed: false, reason: 'conflict' };
  }
  if (!merged.ok) {
    mergeBlocks.updateMergeBlock(enter.id, {
      status: 'error',
      error: merged.error || '入场同步失败',
      meta: { mergeState: 'error', error: merged.error || '入场同步失败' },
      log: [{ text: `合入主分支失败：${merged.error || '未知错误'}`, tone: 'error' }],
    });
    return { proceed: true };
  }
  const updated = mergeBlocks.updateMergeBlock(enter.id, {
    status: 'done',
    error: null,
    meta: { mergeState: 'synced', mainCommit: mainOid, error: '', conflictFiles: [], syncedAt: Date.now() },
    log: [{ text: `已并入主分支 ${ctx.mainBranch} @ ${shortOid(mainOid)}（${incoming} 个提交）`, tone: 'ok' }],
  });
  patchTaskMeta(task.id, meta => { meta.entrySyncedMain = mainOid; });
  return { proceed: true, block: updated };
}

function resolveEnterConflict(mergeBlock) {
  const task = store.getBlock(mergeBlock.inputMeta?.ownerBlockId);
  if (!task) throw Object.assign(new Error('owner task not found'), { status: 404 });
  const ctx = contextForTask(task);
  if (!ctx?.path) throw Object.assign(new Error('worktree not found'), { status: 404 });
  const resolved = gitOps.checkResolvedConflicts(ctx.path);
  if (!resolved.ok) throw Object.assign(new Error(`仍有未解决的冲突文件：${resolved.unmerged.join(', ')}`), { status: 409 });
  if (gitOps.mergeHead(ctx.path)) {
    const committed = gitOps.commitMerge(ctx.path, `YAH: 解决进入 Merge 冲突 (${task.id})`);
    if (!committed.ok) throw Object.assign(new Error(committed.error || '无法提交冲突解决结果'), { status: 400 });
  }
  const mainOid = gitOps.revParse(ctx.workspace, `refs/heads/${ctx.mainBranch}`) || '';
  const updated = mergeBlocks.updateMergeBlock(mergeBlock.id, {
    status: 'done',
    error: null,
    meta: { mergeState: 'synced', mainCommit: mainOid, conflictFiles: [], error: '', resolvedAt: Date.now() },
    log: [{ text: `冲突已解决，已并入主分支 ${ctx.mainBranch} @ ${shortOid(mainOid)}`, tone: 'ok' }],
  });
  patchTaskMeta(task.id, meta => { meta.entrySyncedMain = mainOid; });
  // Continue the paused task.
  setImmediate(() => { try { require('./engine/lifecycle').startIfReady(task.id); } catch (_) {} });
  return updated;
}

function abortEnterConflict(mergeBlock) {
  const task = store.getBlock(mergeBlock.inputMeta?.ownerBlockId);
  const ctx = task ? contextForTask(task) : null;
  if (ctx?.path) gitOps.abortMerge(ctx.path);
  const updated = mergeBlocks.updateMergeBlock(mergeBlock.id, {
    status: 'done',
    error: null,
    meta: { mergeState: 'skipped', conflictFiles: [], error: '' },
    log: [{ text: '已取消入场合并，跳过本次同步直接运行', tone: 'warn' }],
  });
  if (task) setImmediate(() => { try { require('./engine/lifecycle').startIfReady(task.id); } catch (_) {} });
  return updated;
}

async function resyncEnter(mergeBlock) {
  const task = store.getBlock(mergeBlock.inputMeta?.ownerBlockId);
  if (!task) throw Object.assign(new Error('owner task not found'), { status: 404 });
  const ctx = contextForTask(task);
  if (!ctx?.path) throw Object.assign(new Error('worktree not found'), { status: 404 });
  if (gitOps.mergeHead(ctx.path) || gitOps.unmergedFiles(ctx.path).length) {
    throw Object.assign(new Error('当前有未解决的合并冲突，请先解决或取消'), { status: 409 });
  }
  // Reuse prepareEntry for the actual sync (it works for completed tasks too).
  const result = await prepareEntry(task.id);
  if (result.reason === 'conflict') {
    throw Object.assign(new Error('合并主分支时发生冲突，请解决冲突'), { status: 409 });
  }
  return enterBlockOf(task.id) || mergeBlock;
}

/* ======================= finish work + verify + merge-back ======================= */

function fixMessage(command, result, prefix, round) {
  const exit = result.exitCode;
  return [
    `【${prefix}验证未通过】`,
    `系统已在当前 worktree 运行验证命令 \`${command}\`，未通过（退出码 ${exit}${result.timedOut ? '，超时' : ''}，第 ${round} 次修复）。`,
    '输出（尾部）：',
    '```',
    tailOutput(result.output) || '(无输出)',
    '```',
    '请直接在当前 worktree 修复这些问题并完成任务；不要重复无关工作。完成后系统会再次自动提交、验证并尝试合回主分支。',
  ].join('\n');
}

async function afterWork(taskBlockId, runtime, { signal } = {}) {
  const task = store.getBlock(taskBlockId);
  if (!task || !mergeBlocks.isMergeableTask(task)) return { action: 'done' };
  const ctx = contextForTask(task);
  if (!ctx?.project) return { action: 'done' };
  const pair = mergeBlocks.ensureForTask(task);
  const leave = pair.leave;
  if (!leave) return { action: 'done' };
  if (!ctx.path || !ctx.workspace || !ctx.mainBranch) {
    mergeBlocks.updateMergeBlock(leave.id, {
      status: 'done', error: null,
      meta: { mergeState: 'skipped', error: '' },
      log: [{ text: '没有可用的 worktree / 主分支，跳过合回', tone: 'warn' }],
    });
    return { action: 'done' };
  }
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
    if (commit.committed) {
      mergeBlocks.updateMergeBlock(leave.id, {
        status: 'queued',
        meta: { mergeState: 'pending', error: '', committedAt: Date.now() },
        log: [{ text: `已自动提交 worktree 改动 ${shortOid(commit.hash)}`, tone: 'info' }],
      });
    } else if (commit.error) {
      const message = `自动提交失败：${commit.error}`;
      mergeBlocks.updateMergeBlock(leave.id, { status: 'error', error: message, meta: { mergeState: 'error', error: message }, log: [{ text: message, tone: 'error' }] });
      return { action: 'fail', error: message };
    }
  }

  // 1b. Fusion Orchestrator: verify it actually merged every parallel child
  // branch (visible feedback, same mechanism as verification auto-fix). The
  // merge itself is done by the LLM via shell/read/edit/write, never here.
  if (isFusionTask) {
    const head = gitOps.revParse(ctx.path, 'HEAD');
    const children = store.listBlocks(task.conversationId)
      .filter(item => item && item.kind === 'task' && String(item.inputMeta?.threadGroupId || '') === fusionGroupId);
    const missing = [];
    for (const child of children) {
      const cm = child.inputMeta || {};
      if (cm.mergedMain) continue;
      const branch = cm.worktreeBranch || (cm.worktreeId ? worktrees.branchNameFor(cm.worktreeId) : '');
      if (!branch) continue;
      const tip = head ? (gitOps.revParse(ctx.path, `refs/heads/${branch}`) || '') : '';
      if (tip && head && gitOps.isAncestor(ctx.path, tip, head)) continue;
      missing.push(branch);
    }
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
        runtime.process.push({ kind: 'feedback', round: Number(runtime.round) || 0, text: message, at: Date.now() });
        runtime.working.push({ role: 'user', content: message });
        return { action: 'retry' };
      }
      const error = `并行子分支未全部合并：${missing.join('、')}`;
      patchTaskMeta(task.id, m => { m.pipelinePhase = 'merge_incomplete'; });
      mergeBlocks.updateMergeBlock(leave.id, {
        status: 'error',
        error,
        meta: { mergeState: 'error', error, conflictFiles: [] },
        log: [{ text: error, tone: 'error' }],
      });
      return { action: 'fail', error };
    }
    if (mergeAttempts > 0) patchTaskMeta(task.id, m => { delete m.parallelMergeAttempts; });
  }

  // A task that lives in a parallel thread's forked branch (the thread itself
  // or any nested node created under it) is never merged by a fixed pipeline
  // command: the fusion Orchestrator above that thread merges the branch itself
  // after reading its result. Top-level forked chains still merge back to canvas.
  // A nested fusion Orchestrator has already merged its own child branches
  // above; only its resulting thread branch is handed to the outer Orchestrator.
  let inThreadBranch = false;
  for (let cur = task, hops = 0; cur && hops < 64; hops += 1) {
    if (String(cur.inputMeta?.threadGroupId || '').trim()) { inThreadBranch = true; break; }
    cur = cur.parentBlockId ? store.getBlock(cur.parentBlockId) : null;
  }
  if (isChildWorktree && inThreadBranch) {
    const tip = gitOps.revParse(ctx.path, 'HEAD') || commit.hash || '';
    mergeBlocks.updateMergeBlock(leave.id, {
      status: 'done',
      error: null,
      meta: { mergeState: 'delegated', error: '', conflictFiles: [], delegatedAt: Date.now() },
      result: `由后续 Orchestrator 合并 ${ctx.branch}`,
      log: [{ text: `本分支不自动合并，交由后续 Orchestrator 合并 ${ctx.branch || '当前分支'}${tip ? ` @ ${shortOid(tip)}` : ''}`, tone: 'info' }],
    });
    patchTaskMeta(task.id, m => {
      m.pipelinePhase = 'delegated';
      m.delegatedMerge = true;
      delete m.mergedMain;
      delete m.mergedBranch;
      delete m.mergeJobId;
    });
    return { action: 'done' };
  }

  // 2. verification command: only when this task is already running in the
  // canvas/target worktree itself (which has its own installed dependencies).
  // Child worktrees are verified later, in the canvas worktree, after merging.
  const command = String(ctx.project.verifyCommand || '').trim();
  if (command && !isChildWorktree) {
    mergeBlocks.updateMergeBlock(leave.id, {
      status: 'running',
      meta: { mergeState: 'verifying' },
      log: [{ text: `开始验证：${command}`, tone: 'info' }],
    });
    const result = await runShellCommand(command, ctx.path, { timeoutMs: VERIFY_TIMEOUT_MS, signal });
    if (signal?.aborted) return { action: 'cancelled' };
    const output = tailOutput(result.output);
    if (!result.ok) {
      const round = attempts + 1;
      patchTaskMeta(task.id, m => {
        m.verifyAttempts = round;
        m.lastVerify = { ok: false, command, exitCode: result.exitCode, at: Date.now(), output };
      });
      const summary = `测试未通过 · ${command}（退出码 ${result.exitCode}${result.timedOut ? '，超时' : ''}）`;
      mergeBlocks.updateMergeBlock(leave.id, {
        status: 'running',
        meta: { mergeState: 'fixing', lastVerify: { ok: false, command, exitCode: result.exitCode, output, at: Date.now() } },
        log: [{ text: summary, tone: 'error' }],
      });
      if (round < MAX_FIX_ROUNDS) {
        const message = fixMessage(command, result, '合回前', round);
        runtime.process.push({ kind: 'feedback', round: Number(runtime.round) || 0, text: message, at: Date.now() });
        runtime.working.push({ role: 'user', content: message });
        return { action: 'retry' };
      }
      const error = `验证未通过（已自动尝试修复 ${MAX_FIX_ROUNDS} 轮）`;
      patchTaskMeta(task.id, m => { m.pipelinePhase = 'verify_failed'; });
      mergeBlocks.updateMergeBlock(leave.id, {
        status: 'error',
        error,
        meta: { mergeState: 'verify_failed', error, lastVerify: { ok: false, command, exitCode: result.exitCode, output, at: Date.now() } },
        log: [{ text: `${error}：${command}`, tone: 'error' }],
      });
      return { action: 'fail', error };
    }
    patchTaskMeta(task.id, m => {
      m.verifyAttempts = 0;
      m.lastVerify = { ok: true, command, exitCode: result.exitCode, at: Date.now(), output };
    });
    mergeBlocks.updateMergeBlock(leave.id, {
      status: 'queued',
      meta: { mergeState: 'pending', lastVerify: { ok: true, command, exitCode: result.exitCode, output, at: Date.now() } },
      log: [{ text: `测试通过 · ${command}`, tone: 'ok' }],
    });
  } else {
    const message = command
      ? '子 worktree 不直接运行验证，合并到画布工作区后再验证'
      : '未配置验证命令，跳过测试';
    mergeBlocks.updateMergeBlock(leave.id, {
      meta: { lastVerify: { ok: true, skipped: true, command: '', at: Date.now() } },
      log: [{ text: message, tone: 'info' }],
    });
  }

  // 3. anything to merge back?
  const mainOid = gitOps.revParse(ctx.workspace, `refs/heads/${ctx.mainBranch}`);
  const tip = gitOps.revParse(ctx.path, 'HEAD');
  if (!mainOid || !tip) {
    mergeBlocks.updateMergeBlock(leave.id, { status: 'error', error: '无法读取主分支或 worktree 提交', meta: { mergeState: 'error' }, log: [{ text: '无法读取主分支或 worktree 提交', tone: 'error' }] });
    return { action: 'fail', error: '无法读取主分支或 worktree 提交' };
  }
  const { ahead, behind } = gitOps.aheadBehind(ctx.workspace, mainOid, tip);
  if (ahead === 0) {
    mergeBlocks.updateMergeBlock(leave.id, {
      status: 'done', error: null,
      meta: { mergeState: 'merged', mainCommit: tip, error: '', noChanges: true, mergedAt: Date.now() },
      result: '无改动，无需合回',
      log: [{ text: behind > 0 ? '本节点没有新提交，无需合回主分支' : '已与主分支一致，无需合回', tone: 'ok' }],
    });
    patchTaskMeta(task.id, m => { m.pipelinePhase = 'merged'; m.mergedMain = tip; });
    return { action: 'done' };
  }
  const flow = leave.inputMeta?.flow === 'pull-then-push' ? 'pull-then-push' : 'direct';
  patchTaskMeta(task.id, m => { m.pipelinePhase = flow === 'pull-then-push' ? 'ready' : 'pending-merge'; });
  return { action: 'merge', flow };
}

function waitForConfirm(taskId, signal) {
  return new Promise(resolve => {
    const list = confirmWaiters.get(taskId) || [];
    const entry = { resolve: null, signal, onAbort: null };
    entry.resolve = value => {
      const idx = list.indexOf(entry);
      if (idx >= 0) list.splice(idx, 1);
      if (!list.length) confirmWaiters.delete(taskId);
      if (signal && entry.onAbort) { try { signal.removeEventListener('abort', entry.onAbort); } catch (_) {} }
      resolve(value);
    };
    if (signal) {
      entry.onAbort = () => entry.resolve({ confirmed: false, cancelled: true });
      if (signal.aborted) entry.onAbort();
      else signal.addEventListener('abort', entry.onAbort, { once: true });
    }
    list.push(entry);
    confirmWaiters.set(taskId, list);
  });
}

async function awaitMergeFlow(taskBlockId, { signal } = {}) {
  const task = store.getBlock(taskBlockId);
  if (!task) return { status: 'error', error: 'task not found' };
  const ctx = contextForTask(task);
  if (!ctx?.path) return { status: 'error', error: 'worktree not found' };
  const pair = mergeBlocks.ensureForTask(task);
  const leave = pair.leave;
  if (!leave) return { status: 'merged' };
  const flow = leave.inputMeta?.flow === 'pull-then-push' ? 'pull-then-push' : 'direct';

  if (flow === 'pull-then-push' && leave.inputMeta?.mergeState !== 'queued') {
    mergeBlocks.updateMergeBlock(leave.id, {
      status: 'queued',
      meta: { mergeState: 'ready', error: '' },
      result: '已停在合回前检查点',
      log: [{ text: '验证通过，已停在检查点；点「合回主分支」后由 MergeManager 并入最新 main、重测并写回主分支', tone: 'info' }],
    });
    const confirmed = await waitForConfirm(task.id, signal);
    if (!confirmed?.confirmed) {
      patchTaskMeta(task.id, m => { m.pipelinePhase = 'cancelled'; });
      return { status: 'cancelled' };
    }
    mergeBlocks.updateMergeBlock(leave.id, { log: [{ text: '已确认合回，提交到 MergeManager 队列', tone: 'info' }] });
  }

  const job = mergeManager.enqueueMergeBack({
    projectId: ctx.project.id,
    conversationId: task.conversationId,
    blockId: task.id,
    mergeBlockId: leave.id,
    worktreeId: ctx.worktreeId,
    branch: ctx.branch,
    options: { flow, ...mergeTargetOptions(task, ctx) },
  });
  patchTaskMeta(task.id, m => { m.pipelinePhase = 'merging'; m.mergeJobId = job.id; });
  mergeBlocks.updateMergeBlock(leave.id, {
    status: 'queued',
    error: null,
    meta: { mergeState: 'queued', jobId: job.id, queuedAt: Date.now(), error: '', conflictFiles: [] },
    log: [{ text: `已进入 MergeManager 队列，等待统一合回 ${ctx.mainBranch}`, tone: 'info' }],
  });

  const outcome = await mergeManager.waitForJob(job.id, { signal });
  if (outcome.status === 'merged') {
    patchTaskMeta(task.id, m => { m.pipelinePhase = 'merged'; m.mergedMain = outcome.mainAfter || ''; m.mergedBranch = ctx.mainBranch || ''; m.mergeJobId = ''; });
    return { status: 'merged', mainAfter: outcome.mainAfter };
  }
  if (outcome.status === 'retry') {
    patchTaskMeta(task.id, m => { m.pipelinePhase = 'working'; m.mergeJobId = ''; });
    return { status: 'retry', message: outcome.message };
  }
  if (outcome.status === 'cancelled') {
    patchTaskMeta(task.id, m => { m.pipelinePhase = 'cancelled'; m.mergeJobId = ''; });
    return { status: 'cancelled' };
  }
  patchTaskMeta(task.id, m => { m.pipelinePhase = 'merge_failed'; m.mergeJobId = ''; });
  return { status: 'error', error: outcome.error || '合回失败' };
}

// Manual "合回主分支" click for pull-then-push checkpoints, or retry after a
// cancelled/failed merge. Returns true when an in-memory waiter was resumed;
// otherwise (e.g. after restart) a fresh merge job is queued and the block is
// finalized by onJobSettled.
function confirmExit(taskBlockId) {
  const task = store.getBlock(taskBlockId);
  if (!task) throw Object.assign(new Error('task not found'), { status: 404 });
  const leave = leaveBlockOf(task.id);
  if (!leave) throw Object.assign(new Error('exit merge block not found'), { status: 404 });
  const list = confirmWaiters.get(task.id) || [];
  if (list.length) {
    for (const entry of [...list]) entry.resolve({ confirmed: true });
    return { ok: true, resumed: true, block: leave };
  }
  if (leave.inputMeta?.mergeState === 'merged') return { ok: true, alreadyMerged: true, block: leave };
  const ctx = contextForTask(task);
  if (!ctx?.path) throw Object.assign(new Error('worktree not found'), { status: 404 });
  const active = mergeManager.activeJobForBlock(task.id);
  if (active) return { ok: true, alreadyQueued: true, job: active, block: leave };
  const job = mergeManager.enqueueMergeBack({
    projectId: ctx.project.id, conversationId: task.conversationId, blockId: task.id, mergeBlockId: leave.id,
    worktreeId: ctx.worktreeId, branch: ctx.branch, options: { flow: 'direct', ...mergeTargetOptions(task, ctx) },
  });
  patchTaskMeta(task.id, m => { m.pipelinePhase = 'merging'; m.mergeJobId = job.id; });
  const updated = mergeBlocks.updateMergeBlock(leave.id, {
    status: 'queued', error: null,
    meta: { mergeState: 'queued', jobId: job.id, queuedAt: Date.now(), error: '', conflictFiles: [] },
    log: [{ text: '已确认合回，提交到 MergeManager 队列', tone: 'info' }],
  });
  return { ok: true, queued: true, job, block: updated };
}

/* ======================= settling jobs after restart ======================= */

function onJobSettled(job, outcome) {
  const taskId = job?.blockId;
  if (!taskId) return;
  const task = store.getBlock(taskId);
  if (!task || task.kind !== 'task') return;
  const blockRunner = require('./engine/block-runner');
  const lifecycle = require('./engine/lifecycle');
  if (outcome.status === 'merged') {
    const targetBranch = String(job.options?.targetBranch || '');
    patchTaskMeta(taskId, m => { m.pipelinePhase = 'merged'; m.mergedMain = outcome.mainAfter || ''; if (targetBranch) m.mergedBranch = targetBranch; m.mergeJobId = ''; });
    const fresh = store.getBlock(taskId);
    if (fresh && fresh.status === 'running') {
      const finalBlock = blockRunner.markBlockTerminal(taskId, 'done', { result: fresh.result, endedAt: Date.now() });
      lifecycle.notifyTerminal(finalBlock);
    }
    return;
  }
  if (outcome.status === 'retry') {
    patchTaskMeta(taskId, m => { m.pipelinePhase = 'working'; m.mergeJobId = ''; });
    const fresh = store.getBlock(taskId);
    if (fresh && fresh.status === 'running') lifecycle.continueBlock(taskId, outcome.message).catch(() => {});
    return;
  }
  const status = outcome.status === 'cancelled' ? 'cancelled' : 'error';
  patchTaskMeta(taskId, m => { m.pipelinePhase = status === 'cancelled' ? 'cancelled' : 'merge_failed'; m.mergeJobId = ''; });
  const fresh = store.getBlock(taskId);
  if (fresh && ['running', 'queued'].includes(fresh.status)) {
    const finalBlock = blockRunner.markBlockTerminal(taskId, status, {
      error: status === 'cancelled' ? null : (outcome.error || '合回失败'),
      endedAt: Date.now(),
    });
    lifecycle.notifyTerminal(finalBlock);
  }
}

function onBlockCancelled(blockId) {
  const job = mergeManager.activeJobForBlock(blockId);
  if (job && ['queued', 'running'].includes(job.status)) {
    try { mergeManager.cancelJob(job.id); } catch (_) {}
  }
  const list = confirmWaiters.get(blockId);
  if (list) for (const entry of [...list]) entry.resolve({ confirmed: false, cancelled: true });
}

// Pause winds the active run down without treating it as a user cancel:
// the dispatch batch is kept (children keep running / keep their state) and
// queued child blocks are not cancelled. A parked pull-then-push checkpoint is
// released so the node can actually stop; merge jobs are cancelled through
// their waitForJob abort handler.
function onBlockPaused(blockId) {
  const list = confirmWaiters.get(blockId);
  if (list) for (const entry of [...list]) entry.resolve({ confirmed: false, cancelled: true });
}

// Reset work-pipeline bookkeeping before a node is restarted from its latest
// loop conversation: verification gets a fresh repair budget, the task leaves
// any old verify/merge failure phase, and the exit Merge lip returns to a
// waiting state (a parent still parked on dispatch keeps its waiting lip).
function resetForRestart(taskId) {
  const task = store.getBlock(taskId);
  if (!task || task.kind !== 'task') return null;
  if (task.inputMeta?.worktreeAction) return task;
  const meta = { ...(task.inputMeta || {}) };
  meta.verifyAttempts = 0;
  meta.mergeJobId = '';
  meta.pipelinePhase = 'working';
  let updated = store.updateBlock(taskId, { inputMeta: meta });
  const leave = leaveBlockOf(taskId);
  if (leave) {
    updated = mergeBlocks.updateMergeBlock(leave.id, {
      status: 'queued',
      error: null,
      meta: { mergeState: 'pending', error: '', conflictFiles: [], jobId: '' },
      log: [{ text: '节点重启：重新进入工作 / 验证 / 合回流程', tone: 'info' }],
    });
  }
  publishBlock(store.getBlock(taskId));
  return store.getBlock(taskId);
}

/* ======================= Merge lip actions ======================= */

function requireMergeBlock(blockId) {
  const block = store.getBlock(blockId);
  if (!block || block.kind !== 'merge') throw Object.assign(new Error('merge block not found'), { status: 404 });
  return block;
}

function resolveMergeConflict(mergeBlockId, options = {}) {
  const block = requireMergeBlock(mergeBlockId);
  const role = block.inputMeta?.mergeRole;
  if (role === 'enter') return resolveEnterConflict(block);
  const job = mergeManager.activeJobForMergeBlock(block.id);
  if (!job || job.status !== 'conflict') throw Object.assign(new Error('当前没有待解决的合并冲突'), { status: 409 });
  mergeManager.resolveConflict(job.id, options);
  return store.getBlock(block.id);
}

function abortMergeConflict(mergeBlockId) {
  const block = requireMergeBlock(mergeBlockId);
  const role = block.inputMeta?.mergeRole;
  if (role === 'enter') return abortEnterConflict(block);
  const job = mergeManager.activeJobForMergeBlock(block.id);
  if (!job || job.status !== 'conflict') throw Object.assign(new Error('当前没有待解决的合并冲突'), { status: 409 });
  mergeManager.abortConflict(job.id);
  return store.getBlock(block.id);
}

async function retryMergeBlock(mergeBlockId) {
  const block = requireMergeBlock(mergeBlockId);
  const task = store.getBlock(block.inputMeta?.ownerBlockId);
  if (!task) throw Object.assign(new Error('owner task not found'), { status: 404 });
  if (block.inputMeta?.mergeRole === 'enter') {
    return resyncEnter(block);
  }
  // exit lip
  const active = mergeManager.activeJobForMergeBlock(block.id);
  if (active && ['queued', 'running', 'conflict'].includes(active.status)) {
    throw Object.assign(new Error(active.status === 'conflict' ? '请先解决合并冲突' : '合回已在队列中'), { status: 409 });
  }
  const state = block.inputMeta?.mergeState;
  if (state === 'merged' || state === 'skipped') return block;
  // Continue the same task: ask it to fix (if it errored) or re-run verify.
  const lifecycle = require('./engine/lifecycle');
  patchTaskMeta(task.id, m => { m.verifyAttempts = 0; m.pipelinePhase = 'working'; });
  mergeBlocks.updateMergeBlock(block.id, {
    status: 'queued', error: null,
    meta: { mergeState: 'pending', error: '', conflictFiles: [] },
    log: [{ text: state === 'ready' ? '已确认合回' : '用户请求重新验证并合回', tone: 'info' }],
  });
  if (task.status === 'error' || task.status === 'cancelled') {
    const message = '之前合回或验证没有通过。请在当前 worktree 检查并修复问题，完成后系统会重新验证并合回主分支。';
    lifecycle.continueBlock(task.id, message).catch(() => {});
  } else if (!lifecycle.isActive?.(task.id)) {
    // Completed block that never merged (e.g. checkpoint): queue merge directly.
    if (state === 'ready') return confirmExit(task.id).block || store.getBlock(block.id);
    const ctx = contextForTask(task);
    const job = mergeManager.enqueueMergeBack({
      projectId: ctx.project.id, conversationId: task.conversationId, blockId: task.id, mergeBlockId: block.id,
      worktreeId: ctx.worktreeId, branch: ctx.branch, options: { flow: 'direct', ...mergeTargetOptions(task, ctx) },
    });
    patchTaskMeta(task.id, m => { m.pipelinePhase = 'merging'; m.mergeJobId = job.id; });
  }
  return store.getBlock(block.id);
}

function setMergeFlow(mergeBlockId, flow) {
  const block = requireMergeBlock(mergeBlockId);
  if (block.inputMeta?.mergeRole !== 'leave') throw Object.assign(new Error('只有离开 Merge 块可以设置合回方式'), { status: 400 });
  const value = flow === 'pull-then-push' ? 'pull-then-push' : 'direct';
  const active = mergeManager.activeJobForMergeBlock(block.id);
  if (active && active.status !== 'conflict') throw Object.assign(new Error('合回正在处理中，无法切换方式'), { status: 409 });
  return mergeBlocks.updateMergeBlock(block.id, {
    meta: { flow: value },
    log: [{ text: value === 'pull-then-push' ? '合回方式设为：先拉后推（停在检查点等待确认）' : '合回方式设为：立即合回', tone: 'info' }],
  });
}

/* ======================= conflict resolver Worker block ======================= */

function conflictWorktreePath(mergeBlock) {
  const role = mergeBlock.inputMeta?.mergeRole;
  if (role === 'enter') {
    const task = store.getBlock(mergeBlock.inputMeta?.ownerBlockId);
    const ctx = task ? contextForTask(task) : null;
    return ctx?.path || '';
  }
  const job = mergeManager.activeJobForMergeBlock(mergeBlock.id);
  if (!job) return '';
  const project = store.getProject(job.projectId);
  if (!project) return '';
  let targetId = job.worktreeId;
  if (job.action === 'merge-work') targetId = String(job.options?.targetWorktreeId || job.worktreeId);
  const wtPath = worktrees.worktreePath(project, store.listProjects(), targetId);
  return wtPath && fs.existsSync(wtPath) ? wtPath : '';
}

function conflictFilesFor(mergeBlock, options = {}) {
  const cwd = conflictWorktreePath(mergeBlock);
  if (!cwd) return [];
  if (options.stage) gitOps.stageAll(cwd);
  return gitOps.unmergedFiles(cwd);
}

function conflictPromptText(files) {
  return [
    '【解决合并冲突】',
    `当前 worktree 正在执行 git merge，存在以下冲突，需要你解决：${files.length ? files.map(file => `\n- ${file}`).join('') : '\n- （请用 git status 查看）'}`,
    '要求：',
    '1. 只解决冲突、保持双方意图完整，不要做无关改动；',
    '2. 只能修改当前 worktree 里的文件，不要切换/创建分支，不要执行 git commit / git merge / git merge --abort / git rebase / git reset --hard；',
    '3. 解决完成后直接给出简短总结，系统会检查冲突文件并自动提交合并。',
  ].join('\n');
}

function createConflictResolverBlock({ conversationId, inputMeta, mergeBlock }) {
  const config = agents.resolveAgent('worker');
  const { files = [], ...meta } = inputMeta || {};
  const created = store.createBlock({
    conversationId,
    parentBlockId: null,
    kind: 'task',
    input: conflictPromptText(files),
    skills: config.skills,
    tools: ['shell', 'read', 'edit', 'write', 'delete_paths'],
    sender: { kind: 'system', name: 'Merge Agent' },
    inputMeta: {
      title: '解决合并冲突',
      agentId: 'worker',
      agentName: 'Worker',
      ...meta,
      system: true,
    },
  });
  if (mergeBlock) {
    mergeBlocks.updateMergeBlock(mergeBlock.id, {
      meta: { resolverBlockId: created.id },
      log: [{ text: '已让 Agent 解决冲突（系统子任务）', tone: 'info' }],
    });
  }
  emitBlockSafe(created);
  setImmediate(() => {
    try { require('./engine/lifecycle').startBlockNow(created.id); } catch (error) { console.error('resolver start failed:', error); }
  });
  return created;
}

function spawnConflictResolver(mergeBlock, options = {}) {
  const task = store.getBlock(mergeBlock.inputMeta?.ownerBlockId);
  if (!task) throw Object.assign(new Error('owner task not found'), { status: 404 });
  const ctx = contextForTask(task);
  if (!ctx?.path) throw Object.assign(new Error('worktree not found'), { status: 404 });
  const files = conflictFilesFor(mergeBlock);
  const existingId = String(mergeBlock.inputMeta?.resolverBlockId || '');
  if (existingId) {
    const existing = store.getBlock(existingId);
    if (existing && ['queued', 'running', 'waiting'].includes(existing.status)) {
      return { block: existing, mergeBlock, reused: true };
    }
  }
  const created = createConflictResolverBlock({
    conversationId: task.conversationId,
    mergeBlock,
    inputMeta: {
      worktreeId: ctx.worktreeId,
      worktreeBranch: ctx.branch,
      worktreeAction: 'resolve-conflict',
      ownerMergeBlockId: mergeBlock.id,
      ownerTaskId: task.id,
      files,
    },
  });
  return { block: created, mergeBlock: store.getBlock(mergeBlock.id), reused: false };
}

// Generic conflict resolver for MergeManager jobs without a merge lip
// (merge-work integration conflicts, or a merge-back lip fallback).
function spawnConflictResolverForJob(job, options = {}) {
  const current = mergeManager.getJob(job?.id) || job;
  if (!current?.id) throw Object.assign(new Error('merge job not found'), { status: 404 });
  const project = store.getProject(current.projectId);
  if (!project) throw Object.assign(new Error('project not found'), { status: 404 });
  const projects = store.listProjects();
  const isMergeWork = current.action === 'merge-work';
  const targetId = String(isMergeWork
    ? (current.options?.targetWorktreeId || current.worktreeId || '')
    : (current.worktreeId || '')).trim();
  const targetBranch = String(isMergeWork
    ? (current.options?.targetBranch || '')
    : (current.branch || '')).trim() || (targetId ? worktrees.branchNameFor(targetId) : '');
  const targetPath = targetId ? worktrees.worktreePath(project, projects, targetId) : '';
  if (!targetId || !targetPath || !fs.existsSync(targetPath)) {
    throw Object.assign(new Error('worktree not found'), { status: 404 });
  }
  let conversationId = String(current.conversationId || current.options?.conversationId || '').trim();
  if (!conversationId && current.blockId) conversationId = store.getBlock(current.blockId)?.conversationId || '';
  if (!conversationId && current.mergeBlockId) conversationId = store.getBlock(current.mergeBlockId)?.conversationId || '';
  if (!conversationId) throw Object.assign(new Error('无法确定冲突解决任务所属对话'), { status: 400 });
  const blocks = store.listBlocks(conversationId, { includeCompacted: true });
  const existing = blocks.find(block => block && block.kind === 'task'
    && block.inputMeta?.worktreeAction === 'resolve-conflict'
    && String(block.inputMeta?.mergeJobId || '') === String(current.id)
    && ['queued', 'running', 'waiting'].includes(block.status));
  if (existing) return { block: existing, job: current, reused: true };
  const files = gitOps.unmergedFiles(targetPath);
  const mergeBlock = current.mergeBlockId ? store.getBlock(current.mergeBlockId) : null;
  const created = createConflictResolverBlock({
    conversationId,
    mergeBlock: mergeBlock && mergeBlock.kind === 'merge' ? mergeBlock : null,
    inputMeta: {
      worktreeId: targetId,
      worktreeBranch: targetBranch,
      worktreeAction: 'resolve-conflict',
      mergeJobId: current.id,
      ...(current.mergeBlockId ? { ownerMergeBlockId: current.mergeBlockId } : {}),
      ...(current.blockId ? { ownerTaskId: current.blockId } : {}),
      files,
    },
  });
  return { block: created, job: mergeManager.getJob(current.id) || current, reused: false };
}

function emitBlockSafe(block) {
  if (block) events.publish({ type: 'block', block });
}

function ensureAutoResolver(mergeBlock) {
  if (!mergeBlock) return;
  try { spawnConflictResolver(mergeBlock); } catch (error) { console.error('auto conflict resolver failed:', error?.message || error); }
}

function onResolverFinished(block) {
  if (!block || block.kind !== 'task' || block.inputMeta?.worktreeAction !== 'resolve-conflict') return false;
  if (!['done', 'error', 'cancelled'].includes(block.status)) return false;
  const mergeBlockId = block.inputMeta?.ownerMergeBlockId;
  const mergeJobId = block.inputMeta?.mergeJobId;
  const mergeBlock = mergeBlockId ? store.getBlock(mergeBlockId) : null;
  const validMergeBlock = mergeBlock && mergeBlock.kind === 'merge' ? mergeBlock : null;
  if (!validMergeBlock && !mergeJobId) return false;
  if (block.status !== 'done') {
    const text = `解冲突任务未完成（${block.status === 'cancelled' ? '已取消' : '失败'}）：${block.error || ''}`.trim();
    if (validMergeBlock) {
      mergeBlocks.updateMergeBlock(validMergeBlock.id, {
        log: [{ text, tone: 'error' }],
        meta: { resolverBlockId: '' },
      });
    }
    if (mergeJobId) mergeManager.noteJob?.(mergeJobId, text, 'error');
    return true;
  }
  try {
    if (validMergeBlock) {
      const cwd = conflictWorktreePath(validMergeBlock);
      const resolved = cwd ? gitOps.checkResolvedConflicts(cwd) : { ok: false, unmerged: [] };
      if (!resolved.ok) throw Object.assign(new Error(`仍有未解决的冲突文件：${resolved.unmerged.join(', ')}`), { status: 409 });
      resolveMergeConflict(validMergeBlock.id, { message: `YAH: 解决合并冲突 (${block.id})` });
    } else if (mergeJobId) {
      const job = mergeManager.getJob(mergeJobId);
      if (!job) throw Object.assign(new Error('合并任务不存在'), { status: 404 });
      const project = store.getProject(job.projectId);
      const targetId = job.action === 'merge-work'
        ? String(job.options?.targetWorktreeId || job.worktreeId || '')
        : String(job.worktreeId || '');
      const cwd = project && targetId
        ? worktrees.worktreePath(project, store.listProjects(), targetId)
        : '';
      const resolved = cwd && fs.existsSync(cwd) ? gitOps.checkResolvedConflicts(cwd) : { ok: false, unmerged: [] };
      if (!resolved.ok) throw Object.assign(new Error(`仍有未解决的冲突文件：${resolved.unmerged.join(', ')}`), { status: 409 });
      mergeManager.resolveConflict(job.id, { message: `YAH: 解决合并冲突 (${block.id})` });
    }
  } catch (error) {
    const text = `解冲突后校验失败：${error?.message || error}`;
    if (validMergeBlock) mergeBlocks.updateMergeBlock(validMergeBlock.id, { log: [{ text, tone: 'error' }] });
    if (mergeJobId) mergeManager.noteJob?.(mergeJobId, text, 'error');
  }
  return true;
}

function init() {
  if (initialized) return;
  initialized = true;
  events.subscribe(event => {
    if (event?.type === 'block' && event.block?.kind === 'task' && event.block?.inputMeta?.worktreeAction === 'resolve-conflict') {
      onResolverFinished(event.block);
    }
  });
}

module.exports = {
  init,
  MAX_FIX_ROUNDS,
  prepareEntry,
  afterWork,
  awaitMergeFlow,
  confirmExit,
  onJobSettled,
  onBlockCancelled,
  onBlockPaused,
  resetForRestart,
  resolveMergeConflict,
  abortMergeConflict,
  retryMergeBlock,
  setMergeFlow,
  spawnConflictResolver,
  spawnConflictResolverForJob,
  conflictFilesFor,
  contextForTask,
  publishBlock,
};
