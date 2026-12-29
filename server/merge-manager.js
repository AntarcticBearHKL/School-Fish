'use strict';

// MergeManager: the single writer for a project's main branch. Every publish
// (merge-back) and integration job (merge-work) goes through a per-project
// FIFO queue. All git writes, verification, version checks and retries are
// deterministic code here; an LLM is only involved when a merge conflicts
// (handled by worktree-pipeline spawning a system conflict-resolution block).
const fs = require('node:fs');
const path = require('node:path');
const store = require('./store');
const { getDb, now, newId, clip, parseObject, parseArray } = require('./db/connection');
const worktrees = require('./worktrees');
const projectLayout = require('./project-layout');
const gitOps = require('./git-ops');
const mergeBlocks = require('./merge-blocks');
const gitGraph = require('./git-graph');
const events = require('./engine/events');
const { runShellCommand } = require('./tools/shell');

const TERMINAL = new Set(['done', 'error', 'cancelled']);
const waiters = new Map(); // jobId -> [{ resolve, signal, onAbort }]
const running = new Map(); // projectId -> jobId
const pumping = new Set();
const cancelRequested = new Set();
const jobAborts = new Map(); // jobId -> AbortController (for running verify shells)
const MAX_OUTPUT_TAIL = 1600;

function jobAbort(jobId) {
  let controller = jobAborts.get(jobId);
  if (!controller) {
    controller = new AbortController();
    jobAborts.set(jobId, controller);
  }
  return controller;
}

function abortJobShells(jobId) {
  const controller = jobAborts.get(jobId);
  if (controller) { try { controller.abort('cancel'); } catch (_) {} }
}

function emitQueue(projectId) {
  events.publish({ type: 'merge-queue', projectId });
}

function publishProjects() {
  try { events.publish({ type: 'projects', projects: store.listProjects() }); } catch (_) {}
}

function jobFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    projectId: row.project_id,
    conversationId: row.conversation_id || '',
    blockId: row.block_id || '',
    mergeBlockId: row.merge_block_id || '',
    worktreeId: row.worktree_id || '',
    branch: row.branch || '',
    action: row.action,
    options: parseObject(row.options, {}),
    status: row.status,
    phase: row.phase || 'queued',
    attempt: Number(row.attempt) || 0,
    expectedMain: row.expected_main || '',
    mainBefore: row.main_before || '',
    mainAfter: row.main_after || '',
    result: row.result || '',
    error: row.error || null,
    log: parseArray(row.log, []),
    createdAt: row.created_at,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    updatedAt: row.updated_at,
  };
}

function getJob(jobId) {
  return jobFromRow(getDb().prepare('SELECT * FROM merge_jobs WHERE id = ?').get(String(jobId || '')));
}

function updateJobRow(jobId, patch = {}) {
  const current = getJob(jobId);
  if (!current) return null;
  const fields = [];
  const values = [];
  const set = (col, val) => { fields.push(`${col} = ?`); values.push(val); };
  if (patch.status !== undefined) set('status', patch.status);
  if (patch.phase !== undefined) set('phase', patch.phase);
  if (patch.options !== undefined) set('options', JSON.stringify(patch.options || {}));
  if (patch.attempt !== undefined) set('attempt', patch.attempt);
  if (patch.expectedMain !== undefined) set('expected_main', patch.expectedMain || '');
  if (patch.mainBefore !== undefined) set('main_before', patch.mainBefore || '');
  if (patch.mainAfter !== undefined) set('main_after', patch.mainAfter || '');
  if (patch.result !== undefined) set('result', String(patch.result || ''));
  if (patch.error !== undefined) set('error', patch.error == null ? null : String(patch.error));
  if (patch.log !== undefined) set('log', JSON.stringify((patch.log || []).slice(-80)));
  if (patch.startedAt !== undefined) set('started_at', patch.startedAt);
  if (patch.endedAt !== undefined) set('ended_at', patch.endedAt);
  set('updated_at', now());
  values.push(jobId);
  getDb().prepare(`UPDATE merge_jobs SET ${fields.join(', ')} WHERE id = ?`).run(...values);
  return getJob(jobId);
}

function appendJobLog(jobId, text, tone = 'info') {
  const job = getJob(jobId);
  if (!job) return null;
  const log = [...job.log, { at: Date.now(), text: String(text || ''), tone }].slice(-80);
  return updateJobRow(jobId, { log });
}

function noteJob(jobId, text, tone = 'info') {
  const updated = appendJobLog(jobId, text, tone);
  if (updated) emitQueue(updated.projectId);
  return updated;
}

// Hand a conflicted merge job to a Worker conflict-resolution task. Clean
// merges stay deterministic git commands; only conflicts go to the LLM.
function triggerConflictResolver(jobId) {
  const job = getJob(jobId);
  if (!job || job.status !== 'conflict') return null;
  try {
    const pipeline = require('./worktree-pipeline');
    let result = null;
    if (job.mergeBlockId) {
      const block = store.getBlock(job.mergeBlockId);
      if (block && block.kind === 'merge') {
        try { result = pipeline.spawnConflictResolver(block); }
        catch (error) { console.error('merge-block conflict resolver failed:', error?.message || error); }
      }
    }
    if (!result && typeof pipeline.spawnConflictResolverForJob === 'function') {
      result = pipeline.spawnConflictResolverForJob(job);
    }
    if (result?.block) {
      appendJobLog(jobId, result.reused ? 'Agent 正在解决冲突…' : '已自动交给 Agent 解决冲突', 'info');
      emitQueue(job.projectId);
    }
    return result;
  } catch (error) {
    appendJobLog(jobId, `无法自动交给 Agent 解决冲突：${error?.message || error}`, 'error');
    emitQueue(job.projectId);
    return null;
  }
}

function agentResolveConflict(jobId) {
  const job = getJob(jobId);
  if (!job) throw Object.assign(new Error('merge job not found'), { status: 404 });
  if (job.status !== 'conflict') throw Object.assign(new Error('merge job is not in conflict'), { status: 409 });
  const result = triggerConflictResolver(jobId);
  if (!result?.block) throw Object.assign(new Error('无法创建 Agent 冲突解决任务'), { status: 500 });
  return { ...result, job: getJob(jobId) };
}

function setJobPhase(jobId, phase, extra = {}) {
  const updated = updateJobRow(jobId, { phase, ...extra });
  const job = updated || getJob(jobId);
  if (job) emitQueue(job.projectId);
  return updated;
}

function shortOid(oid) {
  return String(oid || '').slice(0, 7);
}

function tailOutput(text, max = MAX_OUTPUT_TAIL) {
  const value = String(text || '').trim();
  return value.length > max ? `…${value.slice(-max)}` : value;
}

function emitBlock(block) {
  if (block) events.publish({ type: 'block', block });
}

function updateLeaveLip(job, patch = {}) {
  if (!job?.mergeBlockId) return null;
  const block = store.getBlock(job.mergeBlockId);
  if (!block || block.kind !== 'merge') return null;
  const out = mergeBlocks.updateMergeBlock(job.mergeBlockId, patch);
  return out;
}

function sumLogs(projectId) {
  const db = getDb();
  return {
    running: jobFromRow(db.prepare("SELECT * FROM merge_jobs WHERE project_id = ? AND status IN ('running','conflict') ORDER BY created_at ASC, rowid ASC LIMIT 1").get(projectId)),
    queued: db.prepare("SELECT * FROM merge_jobs WHERE project_id = ? AND status = 'queued' ORDER BY created_at ASC, rowid ASC").all(projectId).map(jobFromRow),
    recent: db.prepare("SELECT * FROM merge_jobs WHERE project_id = ? AND status IN ('done','error','cancelled') ORDER BY updated_at DESC LIMIT 15").all(projectId).map(jobFromRow),
  };
}

function enrichJob(job) {
  if (!job) return null;
  const block = job.blockId ? store.getBlock(job.blockId) : null;
  const conv = job.conversationId ? store.getConversationRow(job.conversationId) : null;
  return {
    ...job,
    title: block ? (block.input || '').split(/\r?\n/)[0].slice(0, 60) : '',
    conversationTitle: conv?.title || '',
  };
}

/* ---------------- queue ---------------- */

function enqueueJob(input = {}) {
  const projectId = String(input.projectId || '').trim();
  if (!projectId || !store.getProject(projectId)) throw Object.assign(new Error('project not found'), { status: 404 });
  const action = String(input.action || 'merge-back');
  const ts = now();
  const id = newId('mj');
  getDb().prepare(`
    INSERT INTO merge_jobs (id, project_id, conversation_id, block_id, merge_block_id, worktree_id, branch, action, options, status, phase, attempt, expected_main, main_before, main_after, result, error, log, created_at, started_at, ended_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 'queued', 0, '', '', '', '', NULL, '[]', ?, NULL, NULL, ?)
  `).run(
    id, projectId, input.conversationId || null, input.blockId || null, input.mergeBlockId || null,
    input.worktreeId || '', input.branch || '', action, JSON.stringify(input.options || {}), ts, ts
  );
  appendJobLog(id, action === 'merge-work' ? '合并工作已加入 MergeManager 队列' : '合回请求已加入 MergeManager 队列');
  emitQueue(projectId);
  publishProjects();
  schedulePump(projectId);
  return getJob(id);
}

function schedulePump(projectId) {
  setImmediate(() => { pumpProject(projectId).catch(error => console.error('merge pump failed:', error)); });
}

function waitForJob(jobId, { signal } = {}) {
  return new Promise(resolve => {
    const job = getJob(jobId);
    if (!job || (TERMINAL.has(job.status) && job.status !== 'error')) {
      if (job && job.status === 'done') return resolve(settleOutcomeFromJob(job));
      if (job && job.status === 'cancelled') return resolve({ status: 'cancelled', jobId });
      return resolve({ status: 'error', jobId, error: job?.error || 'merge job not found' });
    }
    const list = waiters.get(jobId) || [];
    const entry = { resolve: null, signal, onAbort: null };
    entry.resolve = value => {
      const idx = list.indexOf(entry);
      if (idx >= 0) list.splice(idx, 1);
      if (!list.length) waiters.delete(jobId);
      if (signal && entry.onAbort) { try { signal.removeEventListener('abort', entry.onAbort); } catch (_) {} }
      resolve(value);
    };
    if (signal) {
      entry.onAbort = () => {
        try { cancelJob(jobId); } catch (_) {}
      };
      if (signal.aborted) entry.onAbort();
      else signal.addEventListener('abort', entry.onAbort, { once: true });
    }
    list.push(entry);
    waiters.set(jobId, list);
  });
}

function settleOutcomeFromJob(job) {
  return { status: 'merged', jobId: job.id, mainAfter: job.mainAfter, branch: job.branch, action: job.action };
}

function resolveWaiters(jobId, outcome) {
  const list = waiters.get(jobId) || [];
  waiters.delete(jobId);
  for (const entry of [...list]) entry.resolve(outcome);
  return list.length;
}

function finishJob(jobId, outcome) {
  const current = getJob(jobId);
  if (!current) return null;
  const statusMap = { merged: 'done', retry: 'error', error: 'error', cancelled: 'cancelled' };
  const status = statusMap[outcome.status] || 'error';
  const phase = outcome.phase || ({ merged: 'done', retry: 'verify-returned', error: 'error', cancelled: 'cancelled' }[outcome.status] || 'error');
  const updated = updateJobRow(jobId, {
    status,
    phase,
    error: outcome.status === 'merged' ? null : (outcome.error || outcome.message || null),
    result: outcome.result || current.result,
    mainBefore: outcome.mainBefore !== undefined ? outcome.mainBefore : current.mainBefore,
    mainAfter: outcome.mainAfter !== undefined ? outcome.mainAfter : current.mainAfter,
    endedAt: Date.now(),
  });
  running.delete(current.projectId);
  cancelRequested.delete(jobId);
  jobAborts.delete(jobId);
  emitQueue(current.projectId);
  publishProjects();
  const resolved = resolveWaiters(jobId, outcome);
  if (!resolved && current.blockId && ['merged', 'retry', 'error', 'cancelled'].includes(outcome.status)) {
    // No in-memory waiter (e.g. server restarted while the task waited for
    // its merge): let the pipeline finalize the task block from the DB state.
    try { require('./worktree-pipeline').onJobSettled(current, outcome); } catch (error) { console.error('job settle fallback failed:', error); }
  }
  return updated;
}

async function pumpProject(projectId) {
  if (pumping.has(projectId)) return;
  pumping.add(projectId);
  try {
    while (true) {
      // A job waiting for conflict resolution sits at the head of the queue
      // and blocks later jobs until it is resolved or cancelled.
      const blocked = getDb().prepare("SELECT 1 AS x FROM merge_jobs WHERE project_id = ? AND status = 'conflict' LIMIT 1").get(projectId);
      if (blocked) break;
      const nextRow = getDb().prepare("SELECT * FROM merge_jobs WHERE project_id = ? AND status = 'queued' ORDER BY created_at ASC, rowid ASC LIMIT 1").get(projectId);
      if (!nextRow) break;
      const job = jobFromRow(nextRow);
      running.set(projectId, job.id);
      updateJobRow(job.id, { status: 'running', phase: 'starting', attempt: job.attempt + 1, startedAt: job.startedAt || Date.now(), error: null });
      appendJobLog(job.id, `开始处理（第 ${job.attempt + 1} 次）`);
      emitQueue(projectId);
      let outcome = 'done';
      try {
        outcome = job.action === 'merge-work' ? await runMergeWork(job.id) : await runMergeBack(job.id);
      } catch (error) {
        finishJob(job.id, { status: 'error', error: String(error?.message || error), phase: 'error' });
        outcome = 'done';
      }
      if (outcome === 'wait') break; // job is waiting for conflict resolution at the head of the queue
    }
  } finally {
    pumping.delete(projectId);
    emitQueue(projectId);
  }
}

function cancelJob(jobId) {
  const job = getJob(jobId);
  if (!job) throw Object.assign(new Error('merge job not found'), { status: 404 });
  if (TERMINAL.has(job.status)) return job;
  cancelRequested.add(jobId);
  abortJobShells(jobId);
  const updated = appendJobLog(jobId, '已请求取消', 'warn');
  if (job.status === 'queued') {
    if (job.mergeBlockId) {
      updateLeaveLip(job, { status: 'error', meta: { mergeState: 'cancelled' }, error: '合回已取消', log: [{ text: '合回已取消', tone: 'warn' }] });
    }
    finishJob(jobId, { status: 'cancelled', phase: 'cancelled', error: '已取消' });
    publishProjects();
    return getJob(jobId);
  }
  if (job.status === 'conflict') {
    const ctx = jobContext(job);
    if (ctx?.path) gitOps.abortMerge(ctx.path);
    if (job.mergeBlockId) {
      updateLeaveLip(job, { status: 'error', meta: { mergeState: 'cancelled' }, error: '冲突已取消', log: [{ text: '冲突已取消，已中止合并', tone: 'warn' }] });
    }
    finishJob(jobId, { status: 'cancelled', phase: 'cancelled', error: '合回已取消' });
    schedulePump(job.projectId);
    return getJob(jobId);
  }
  return updated || job;
}

function activeJobForBlock(blockId) {
  const row = getDb().prepare("SELECT * FROM merge_jobs WHERE block_id = ? AND status IN ('queued','running','conflict') ORDER BY created_at DESC, rowid DESC LIMIT 1").get(String(blockId || ''));
  return jobFromRow(row);
}

function activeJobForMergeBlock(mergeBlockId) {
  const row = getDb().prepare("SELECT * FROM merge_jobs WHERE merge_block_id = ? AND status IN ('queued','running','conflict') ORDER BY created_at DESC, rowid DESC LIMIT 1").get(String(mergeBlockId || ''));
  return jobFromRow(row);
}

/* ---------------- helpers ---------------- */

function jobContext(job) {
  const project = store.getProject(job.projectId);
  if (!project) return null;
  const projects = store.listProjects();
  let workspace = projectLayout.workspaceDirFor(project);
  let mainBranch = worktrees.ensureProjectMainBranch(project) || project.mainBranch || '';
  const options = job.options || {};
  const targetWorktreeId = String(options.targetWorktreeId || '').trim();
  const targetIsMain = !targetWorktreeId;
  if (targetWorktreeId) {
    mainBranch = String(options.targetBranch || worktrees.branchNameFor(targetWorktreeId));
    let targetPath = worktrees.worktreePath(project, projects, targetWorktreeId);
    if (!targetPath || !fs.existsSync(targetPath)) {
      targetPath = worktrees.ensureWorktreeExists(project, projects, { worktreeId: targetWorktreeId, worktreeBranch: mainBranch }) || targetPath;
    }
    if (!targetPath) return null;
    workspace = targetPath;
  }
  const branch = job.branch || (job.worktreeId ? worktrees.branchNameFor(job.worktreeId) : '');
  let wtPath = job.worktreeId ? worktrees.worktreePath(project, projects, job.worktreeId) : '';
  if (job.worktreeId && (!wtPath || !fs.existsSync(wtPath))) {
    wtPath = worktrees.ensureWorktreeExists(project, projects, { worktreeId: job.worktreeId, worktreeBranch: branch }) || wtPath;
  }
  return { project, projects, workspace, mainBranch, targetIsMain, branch, path: wtPath };
}

function failJob(jobId, message, phase = 'error') {
  const job = getJob(jobId);
  appendJobLog(jobId, message, 'error');
  if (job?.mergeBlockId) {
    updateLeaveLip(job, { status: 'error', meta: { mergeState: 'error', error: message }, error: message, log: [{ text: message, tone: 'error' }] });
  }
  finishJob(jobId, { status: 'error', phase, error: message });
  return 'done';
}

function isCancelled(jobId) {
  return cancelRequested.has(jobId);
}

function finishCancelled(jobId) {
  const job = getJob(jobId);
  if (job?.mergeBlockId) {
    updateLeaveLip(job, { status: 'error', meta: { mergeState: 'cancelled' }, error: '合回已取消', log: [{ text: '合回已取消', tone: 'warn' }] });
  }
  finishJob(jobId, { status: 'cancelled', phase: 'cancelled', error: '合回已取消' });
  return 'done';
}

/* ---------------- verification ---------------- */

async function verifyWorktree(jobId, job, pathInfo, prefix = '合回前') {
  const project = store.getProject(job.projectId);
  const command = String(project?.verifyCommand || '').trim();
  if (!command) {
    appendJobLog(jobId, '未配置验证命令，跳过测试', 'info');
    updateLeaveLip(job, { meta: { lastVerify: { ok: true, skipped: true, at: Date.now(), command: '' } }, log: [{ text: '未配置验证命令，跳过测试', tone: 'info' }] });
    return { status: 'pass', skipped: true };
  }
  setJobPhase(jobId, 'verifying');
  appendJobLog(jobId, `运行验证命令：${command}`, 'info');
  updateLeaveLip(job, { status: 'running', meta: { mergeState: 'verifying' }, log: [{ text: `${prefix}验证：${command}`, tone: 'info' }] });
  const res = await runShellCommand(command, pathInfo, {
    timeoutMs: job.options?.verifyTimeoutMs || 180000,
    signal: jobAbort(jobId).signal,
  });
  if (isCancelled(jobId) || res.aborted) return { status: 'cancelled' };
  const output = tailOutput(res.output);
  const summary = res.ok
    ? `测试通过 · ${command}`
    : `测试未通过 · ${command}（退出码 ${res.exitCode}${res.timedOut ? '，超时' : ''}）`;
  appendJobLog(jobId, summary, res.ok ? 'ok' : 'error');
  if (res.ok) {
    updateLeaveLip(job, {
      status: 'running',
      meta: { lastVerify: { ok: true, skipped: false, at: Date.now(), command, exitCode: res.exitCode, output } },
      log: [{ text: summary, tone: 'ok' }],
    });
    return { status: 'pass', output, command };
  }
  updateLeaveLip(job, {
    status: 'running',
    meta: { mergeState: 'fixing', lastVerify: { ok: false, skipped: false, at: Date.now(), command, exitCode: res.exitCode, output } },
    log: [{ text: summary, tone: 'error' }],
  });
  const message = [
    `【${prefix}验证未通过】`,
    `系统已把主分支最新提交并入当前 worktree，随后运行验证命令 \`${command}\` 失败（退出码 ${res.exitCode}${res.timedOut ? '，超时' : ''}）。`,
    '输出（尾部）：',
    '```',
    output || '(无输出)',
    '```',
    '请在当前 worktree 修复以上问题并完成任务；完成后系统会再次自动提交、验证并尝试合回主分支。',
  ].join('\n');
  finishJob(jobId, { status: 'retry', phase: 'verify-returned', error: `${prefix}验证未通过，已退回节点修复`, message });
  return { status: 'retry', message, output, command };
}

/* ---------------- merge-back ---------------- */

async function runMergeBack(jobId, entry = {}) {
  const job = getJob(jobId);
  if (!job) return 'done';
  const ctx = jobContext(job);
  if (!ctx) return failJob(jobId, '项目或 worktree 不存在');
  if (!ctx.workspace || !fs.existsSync(ctx.workspace)) return failJob(jobId, '项目目录不存在');
  if (!ctx.mainBranch) return failJob(jobId, '项目没有可用的主分支（请确认项目目录是有效的 git 仓库）');
  if (!ctx.path || !fs.existsSync(ctx.path)) return failJob(jobId, 'worktree 目录不存在，无法合回');
  if (!gitOps.branchExists(ctx.workspace, ctx.branch)) return failJob(jobId, `分支 ${ctx.branch} 不存在`);
  let needsVerify = entry.afterConflict === true;
  updateLeaveLip(job, { status: 'running', meta: { mergeState: 'merging', error: '' }, log: [{ text: '进入 MergeManager 队列处理', tone: 'info' }] });

  while (true) {
    if (isCancelled(jobId)) return finishCancelled(jobId);
    const mainOid = gitOps.revParse(ctx.workspace, `refs/heads/${ctx.mainBranch}`);
    if (!mainOid) return failJob(jobId, '无法读取主分支提交');
    const tipOid = gitOps.revParse(ctx.path, 'HEAD');
    if (!tipOid) return failJob(jobId, '无法读取 worktree 分支提交');
    if (!job.mainBefore) updateJobRow(jobId, { mainBefore: mainOid });

    if (!gitOps.isAncestor(ctx.path, mainOid, tipOid)) {
      setJobPhase(jobId, 'merging-main', { expectedMain: mainOid });
      appendJobLog(jobId, `把最新主分支 ${ctx.mainBranch} @ ${shortOid(mainOid)} 并入 ${ctx.branch}`, 'info');
      updateLeaveLip(job, {
        status: 'running',
        meta: { mergeState: 'merging', mergeMainCommit: mainOid },
        log: [{ text: `并入最新主分支 ${ctx.mainBranch} @ ${shortOid(mainOid)}`, tone: 'info' }],
      });
      const merged = gitOps.mergeInto(ctx.path, mainOid, { message: `YAH: 合入主分支 ${ctx.mainBranch} 到 ${ctx.branch}` });
      if (merged.conflict) {
        const files = merged.files || [];
        updateJobRow(jobId, { status: 'conflict', phase: 'conflict', expectedMain: mainOid, error: '合并主分支时发生冲突' });
        appendJobLog(jobId, `合并主分支发生冲突：${files.join(', ') || '存在未解决冲突'}`, 'error');
        updateLeaveLip(job, {
          status: 'running',
          meta: { mergeState: 'conflict', error: '合并主分支时发生冲突', conflictFiles: files, mergeMainCommit: mainOid },
          log: [{ text: `并入主分支发生冲突，等待解决：${files.join(', ')}`, tone: 'error' }],
        });
        emitQueue(job.projectId);
        triggerConflictResolver(jobId);
        return 'wait';
      }
      if (!merged.ok) return failJob(jobId, merged.error || '合并主分支失败');
      needsVerify = true;
      appendJobLog(jobId, '已并入最新主分支，无冲突', 'ok');
      updateLeaveLip(job, { log: [{ text: '已并入最新主分支，无冲突', tone: 'ok' }] });
    }

    // Project-main fallback verifies in the task worktree. Canvas target jobs
    // defer verification until after the merge lands in the canvas worktree,
    // where the canvas's own installed dependencies live.
    if (needsVerify && ctx.targetIsMain) {
      const verified = await verifyWorktree(jobId, job, ctx.path, '并入最新主分支后');
      if (verified.status === 'cancelled' || isCancelled(jobId)) return finishCancelled(jobId);
      if (verified.status === 'retry') return 'done';
      if (verified.status !== 'pass') return failJob(jobId, '验证执行失败');
      needsVerify = false;
      if (isCancelled(jobId)) return finishCancelled(jobId);
    }

    // Publish: re-read main + tip and compare-and-swap the fast-forward.
    if (isCancelled(jobId)) return finishCancelled(jobId);
    setJobPhase(jobId, 'publishing');
    const currentMain = gitOps.revParse(ctx.workspace, `refs/heads/${ctx.mainBranch}`);
    if (currentMain !== mainOid) {
      appendJobLog(jobId, '主分支版本已更新，重新同步并验证', 'warn');
      continue;
    }
    const readyTip = gitOps.revParse(ctx.path, 'HEAD');
    const ff = gitOps.fastForwardMain(ctx.workspace, ctx.mainBranch, readyTip, currentMain);
    if (ff.ok) {
      if (!ctx.targetIsMain) {
        const projectRow = store.getProject(job.projectId);
        const command = String(projectRow?.verifyCommand || '').trim();
        if (command) {
          setJobPhase(jobId, 'verifying');
          appendJobLog(jobId, `在画布工作区运行验证命令：${command}`, 'info');
          updateLeaveLip(job, {
            status: 'running',
            meta: { mergeState: 'verifying' },
            log: [{ text: `画布验证：${command}`, tone: 'info' }],
          });
          const res = await runShellCommand(command, ctx.workspace, {
            timeoutMs: job.options?.verifyTimeoutMs || 180000,
            signal: jobAbort(jobId).signal,
          });
          if (isCancelled(jobId) || res.aborted) {
            gitOps.run(ctx.workspace, ['reset', '--hard', mainOid], { timeout: 90000 });
            return finishCancelled(jobId);
          }
          const output = tailOutput(res.output);
          if (!res.ok) {
            // Roll the canvas branch/worktree back to its pre-merge commit.
            gitOps.run(ctx.workspace, ['reset', '--hard', mainOid], { timeout: 90000 });
            const summary = `测试未通过 · ${command}（退出码 ${res.exitCode}${res.timedOut ? '，超时' : ''}）`;
            appendJobLog(jobId, summary, 'error');
            updateLeaveLip(job, {
              status: 'running',
              meta: { mergeState: 'fixing', lastVerify: { ok: false, command, exitCode: res.exitCode, output, at: Date.now() } },
              log: [{ text: summary, tone: 'error' }],
            });
            const message = [
              '【画布验证未通过】',
              `系统已将当前分支合并到画布分支 ${ctx.mainBranch}，并在画布工作区运行验证命令 \`${command}\` 失败（退出码 ${res.exitCode}${res.timedOut ? '，超时' : ''}）。`,
              '画布分支已回滚到合并前的提交；输出（尾部）：',
              '```',
              output || '(无输出)',
              '```',
              '请在当前 worktree 修复以上问题并完成任务；完成后会重新合并到画布并验证。',
            ].join('\n');
            finishJob(jobId, { status: 'retry', phase: 'verify-returned', error: '画布验证未通过，已退回节点修复', message });
            return 'done';
          }
          appendJobLog(jobId, `画布测试通过 · ${command}`, 'ok');
          updateLeaveLip(job, {
            meta: { lastVerify: { ok: true, skipped: false, at: Date.now(), command, exitCode: res.exitCode, output } },
            log: [{ text: `画布测试通过 · ${command}`, tone: 'ok' }],
          });
        } else {
          updateLeaveLip(job, {
            meta: { lastVerify: { ok: true, skipped: true, at: Date.now(), command: '' } },
            log: [{ text: '未配置验证命令，跳过画布测试', tone: 'info' }],
          });
        }
      }
      const commits = Number(gitOps.run(ctx.workspace, ['rev-list', '--count', `${mainOid}..${ff.mainAfter}`]).out) || 0;
      appendJobLog(jobId, `写入目标分支 ${ctx.mainBranch} → ${shortOid(ff.mainAfter)}（fast-forward）`, 'ok');
      updateLeaveLip(job, {
        status: 'done',
        meta: { mergeState: 'merged', mainCommit: ff.mainAfter, error: '', conflictFiles: [] },
        error: null,
        result: `已合回 ${ctx.mainBranch} @ ${shortOid(ff.mainAfter)}`,
        log: [{ text: `已合回主分支 ${ctx.mainBranch} @ ${shortOid(ff.mainAfter)} · 前进 ${commits} 个提交`, tone: 'ok' }],
      });
      finishJob(jobId, {
        status: 'merged',
        phase: 'done',
        mainBefore: mainOid,
        mainAfter: ff.mainAfter,
        result: `已合回 ${ctx.mainBranch} @ ${shortOid(ff.mainAfter)}`,
        phaseResult: { commits },
      });
      return 'done';
    }
    // Main moved again (external commit) → loop to merge + re-verify; other
    // failures (dirty main workspace etc.) are reported without touching main.
    if (ff.moved || gitOps.revParse(ctx.workspace, `refs/heads/${ctx.mainBranch}`) !== mainOid) {
      appendJobLog(jobId, '写入前发现主分支已更新，重新同步并验证', 'warn');
      continue;
    }
    return failJob(jobId, ff.error || '无法更新主分支');
  }
}

async function resumeMergeBackAfterConflict(jobId) {
  const job = getJob(jobId);
  if (!job) return;
  running.set(job.projectId, jobId);
  setJobPhase(jobId, 'merging-main', { status: 'running', error: null });
  emitQueue(job.projectId);
  let outcome = 'done';
  try { outcome = await runMergeBack(jobId, { afterConflict: true }); }
  catch (error) { finishJob(jobId, { status: 'error', error: String(error?.message || error), phase: 'error' }); }
  finishResume(job.projectId, outcome);
}

function finishResume(projectId, outcome) {
  if (outcome === 'wait' || outcome === 'done') {
    running.delete(projectId);
    schedulePump(projectId);
  }
}

/* ---------------- merge-work (integrate branches into leftmost worktree) ---------------- */

async function runMergeWork(jobId, entry = {}) {
  const job = getJob(jobId);
  if (!job) return 'done';
  const ctx = jobContext(job);
  if (!ctx) return failJob(jobId, '项目不存在');
  if (!ctx.mainBranch) return failJob(jobId, '项目没有可用的主分支');
  const options = { ...(job.options || {}) };
  const targetWorktreeId = String(options.targetWorktreeId || job.worktreeId || '');
  const sources = Array.isArray(options.sources) ? options.sources.filter(item => item?.branch) : [];
  if (!targetWorktreeId || !sources.length) return failJob(jobId, '缺少目标 worktree 或来源分支');
  const targetBranch = String(options.targetBranch || worktrees.branchNameFor(targetWorktreeId));
  let targetPath = worktrees.worktreePath(ctx.project, ctx.projects, targetWorktreeId);
  if (!targetPath || !fs.existsSync(targetPath)) {
    targetPath = worktrees.ensureWorktreeExists(ctx.project, ctx.projects, { worktreeId: targetWorktreeId, worktreeBranch: targetBranch });
  }
  if (!targetPath || !fs.existsSync(targetPath)) return failJob(jobId, '目标 worktree 不存在');
  let index = Math.max(0, Number(options.index) || 0);
  if (entry.afterConflict) index += 1; // the conflicted source merge was just committed
  updateLeaveLip(job, { log: [{ text: `合并工作开始：将 ${sources.length} 条分支并入 ${targetBranch}`, tone: 'info' }] });
  for (let i = index; i < sources.length; i += 1) {
    if (isCancelled(jobId)) return finishCancelled(jobId);
    const source = sources[i];
    const sourceBranch = String(source.branch || '');
    updateJobRow(jobId, { options: { ...options, index: i, targetBranch } });
    if (!gitOps.branchExists(ctx.workspace, sourceBranch)) {
      appendJobLog(jobId, `来源分支 ${sourceBranch} 不存在，跳过`, 'warn');
      continue;
    }
    const tip = gitOps.revParse(ctx.path || targetPath, 'HEAD');
    const sourceTip = gitOps.revParse(ctx.workspace, `refs/heads/${sourceBranch}`);
    if (sourceTip && tip && gitOps.isAncestor(targetPath, sourceTip, tip)) {
      appendJobLog(jobId, `${sourceBranch} 已包含在目标分支中，跳过`, 'info');
      continue;
    }
    setJobPhase(jobId, 'merging-work', { expectedMain: '', options: { ...options, index: i, targetBranch } });
    appendJobLog(jobId, `合并工作：${sourceBranch} → ${targetBranch}`, 'info');
    const merged = gitOps.mergeInto(targetPath, sourceBranch, { message: `YAH: 合并工作 ${sourceBranch} 到 ${targetBranch}` });
    if (merged.conflict) {
      const files = merged.files || [];
      updateJobRow(jobId, {
        status: 'conflict', phase: 'conflict', error: `合并 ${sourceBranch} 时发生冲突`,
        options: { ...options, index: i, targetBranch, currentSource: sourceBranch },
      });
      appendJobLog(jobId, `合并 ${sourceBranch} 发生冲突：${files.join(', ') || '存在未解决冲突'}`, 'error');
      emitQueue(job.projectId);
      triggerConflictResolver(jobId);
      return 'wait';
    }
    if (!merged.ok) return failJob(jobId, merged.error || `合并 ${sourceBranch} 失败`);
    appendJobLog(jobId, `已合并 ${sourceBranch} 到 ${targetBranch}`, 'ok');
    updateLeaveLip(job, { log: [{ text: `已把 ${sourceBranch} 并入 ${targetBranch}`, tone: 'ok' }] });
    updateJobRow(jobId, { options: { ...options, index: i + 1, targetBranch } });
    const verified = await verifyWorktree(jobId, job, targetPath, '合并工作后');
    if (verified.status === 'cancelled' || isCancelled(jobId)) return finishCancelled(jobId);
    if (verified.status === 'retry') {
      // merge-work failures stay with the manager (no node to resume in this flow)
      appendJobLog(jobId, '合并工作后的验证未通过，已暂停', 'error');
      return failJob(jobId, '合并工作后验证未通过，请修复后重试', 'needs_attention');
    }
    if (verified.status !== 'pass') return failJob(jobId, '合并工作后验证执行失败');
  }
  const summary = `已将 ${sources.length} 条分支合并到 ${targetBranch}`;
  appendJobLog(jobId, summary, 'ok');
  updateLeaveLip(job, { log: [{ text: summary, tone: 'ok' }] });
  finishJob(jobId, {
    status: 'merged', phase: 'done', result: summary,
    mainBefore: gitOps.revParse(ctx.workspace, `refs/heads/${ctx.mainBranch}`),
    mainAfter: gitOps.revParse(ctx.workspace, `refs/heads/${ctx.mainBranch}`),
  });
  return 'done';
}

async function resumeMergeWorkAfterConflict(jobId) {
  const job = getJob(jobId);
  if (!job) return;
  running.set(job.projectId, jobId);
  setJobPhase(jobId, 'merging-work', { status: 'running', error: null });
  emitQueue(job.projectId);
  let outcome = 'done';
  try { outcome = await runMergeWork(jobId, { afterConflict: true }); }
  catch (error) { finishJob(job.id, { status: 'error', error: String(error?.message || error), phase: 'error' }); }
  finishResume(job.projectId, outcome);
}

/* ---------------- conflict resolution / abort ---------------- */

function conflictContext(job) {
  if (job.action === 'merge-work') {
    const project = store.getProject(job.projectId);
    if (!project) return null;
    const projects = store.listProjects();
    const targetId = String(job.options?.targetWorktreeId || job.worktreeId || '');
    const targetBranch = String(job.options?.targetBranch || worktrees.branchNameFor(targetId));
    const path = worktrees.worktreePath(project, projects, targetId);
    return { project, path, branch: targetBranch, workspace: projectLayout.workspaceDirFor(project) };
  }
  const ctx = jobContext(job);
  return ctx ? { project: ctx.project, path: ctx.path, branch: ctx.branch, workspace: ctx.workspace } : null;
}

function resolveConflict(jobId, options = {}) {
  const job = getJob(jobId);
  if (!job) throw Object.assign(new Error('merge job not found'), { status: 404 });
  if (job.status !== 'conflict') throw Object.assign(new Error('merge job is not in conflict'), { status: 409 });
  const ctx = conflictContext(job);
  if (!ctx?.path || !fs.existsSync(ctx.path)) throw Object.assign(new Error('worktree not found'), { status: 404 });
  // Treat the files currently on disk as the user's resolution: stage them
  // and reject if conflict entries or leftover conflict markers remain.
  const resolved = gitOps.checkResolvedConflicts(ctx.path);
  if (!resolved.ok) {
    throw Object.assign(new Error(`仍有未解决的冲突文件：${resolved.unmerged.join(', ')}`), { status: 409 });
  }
  const committed = gitOps.commitMerge(ctx.path, options.message);
  if (!committed.ok) throw Object.assign(new Error(committed.error || '无法提交冲突解决结果'), { status: 400 });
  appendJobLog(jobId, '冲突已解决，继续合并流程', 'ok');
  updateJobRow(jobId, { status: 'running', error: null, phase: job.action === 'merge-work' ? 'merging-work' : 'merging-main' });
  if (job.mergeBlockId) {
    const block = store.getBlock(job.mergeBlockId);
    const meta = block?.inputMeta || {};
    updateLeaveLip(job, { status: 'running', meta: { mergeState: 'merging', conflictFiles: [], error: '' }, log: [{ text: '冲突已解决，继续合回', tone: 'ok' }] });
    if (meta.retryJobId) updateJobRow(jobId, { options: { ...job.options } });
  }
  emitQueue(job.projectId);
  if (job.action === 'merge-work') resumeMergeWorkAfterConflict(jobId).catch(() => {});
  else resumeMergeBackAfterConflict(jobId).catch(() => {});
  return getJob(jobId);
}

function abortConflict(jobId) {
  const job = getJob(jobId);
  if (!job) throw Object.assign(new Error('merge job not found'), { status: 404 });
  if (job.status !== 'conflict') throw Object.assign(new Error('merge job is not in conflict'), { status: 409 });
  const ctx = conflictContext(job);
  if (ctx?.path) gitOps.abortMerge(ctx.path);
  appendJobLog(jobId, '已中止冲突合并', 'warn');
  if (job.mergeBlockId) {
    updateLeaveLip(job, { status: 'error', meta: { mergeState: 'cancelled', conflictFiles: [] }, error: '合回已取消', log: [{ text: '已中止冲突合并，合回取消', tone: 'warn' }] });
  }
  finishJob(jobId, { status: 'cancelled', phase: 'cancelled', error: '合回已取消' });
  return getJob(jobId);
}

/* ---------------- startup recovery ---------------- */

function recover() {
  const db = getDb();
  const rows = db.prepare("SELECT * FROM merge_jobs WHERE status IN ('running','queued','conflict') ORDER BY created_at ASC, rowid ASC").all().map(jobFromRow);
  const projectIds = new Set();
  for (const job of rows) {
    projectIds.add(job.projectId);
    if (job.status !== 'running') continue;
    const ctx = job.action === 'merge-work' ? conflictContext(job) : jobContext(job);
    const hasConflict = ctx?.path && fs.existsSync(ctx.path) && (gitOps.unmergedFiles(ctx.path).length > 0 || !!gitOps.mergeHead(ctx.path));
    if (hasConflict) {
      updateJobRow(job.id, { status: 'conflict', phase: 'conflict', error: job.error || '合并冲突待解决' });
      if (job.mergeBlockId) updateLeaveLip(job, { status: 'running', meta: { mergeState: 'conflict', conflictFiles: gitOps.unmergedFiles(ctx.path) } });
    } else {
      updateJobRow(job.id, { status: 'queued', phase: 'queued' });
    }
  }
  for (const projectId of projectIds) schedulePump(projectId);
  initSnapshotCacheEvents();
}

/* ---------------- MergeManager window snapshot ---------------- */

// Snapshot cache: MergeManager window polls and receives many block events
// while parallel tasks run. Building a snapshot runs git commands and scans
// blocks, so always serve the cached snapshot immediately and rebuild in the
// background after invalidation. A warm cache makes window open instant.
const snapshotCache = new Map(); // projectId -> { snapshot, builtAt, stale }
const snapshotTimers = new Map(); // projectId -> timeout
const SNAPSHOT_MAX_AGE_MS = 15000;
let snapshotEventsReady = false;

function markSnapshotStale(projectId) {
  const id = String(projectId || '').trim();
  if (!id) return;
  const entry = snapshotCache.get(id);
  if (entry) entry.stale = true;
}

function projectIdForConversation(conversationId) {
  const cid = String(conversationId || '').trim();
  if (!cid) return '';
  try { return store.getConversationRow(cid)?.project_id || ''; } catch (_) { return ''; }
}

function initSnapshotCacheEvents() {
  if (snapshotEventsReady) return;
  snapshotEventsReady = true;
  events.subscribe(event => {
    if (!event) return;
    if (event.type === 'merge-queue' && event.projectId) {
      markSnapshotStale(event.projectId);
    } else if (event.type === 'block' && event.block) {
      markSnapshotStale(projectIdForConversation(event.block.conversationId));
    } else if ((event.type === 'blocks.deleted' || event.type === 'blocks.archived') && event.conversationId) {
      markSnapshotStale(projectIdForConversation(event.conversationId));
    } else if (event.type === 'projects') {
      for (const key of snapshotCache.keys()) markSnapshotStale(key);
    }
  });
  // Warm cache shortly after startup so the first MergeManager open is instant.
  for (const project of store.listProjects()) {
    const timer = setTimeout(() => {
      try {
        if (!snapshotCache.has(project.id)) {
          const snapshot = buildProjectSnapshotUncached(project.id);
          snapshotCache.set(project.id, { snapshot, builtAt: Date.now(), stale: false });
        }
      } catch (_) { /* ignore warmup failure */ }
    }, 1200);
    if (timer.unref) timer.unref();
  }
}

function scheduleSnapshotRebuild(projectId) {
  const id = String(projectId || '').trim();
  if (!id || snapshotTimers.has(id)) return;
  const timer = setTimeout(() => {
    snapshotTimers.delete(id);
    const entry = snapshotCache.get(id);
    if (!entry || (!entry.stale && Date.now() - entry.builtAt < SNAPSHOT_MAX_AGE_MS)) return;
    try {
      const snapshot = buildProjectSnapshotUncached(id);
      snapshotCache.set(id, { snapshot, builtAt: Date.now(), stale: false });
      events.publish({ type: 'merge-snapshot', projectId: id });
    } catch (error) {
      entry.stale = true;
      console.error(`merge snapshot rebuild failed for ${id}:`, error?.message || error);
    }
  }, 220);
  if (timer.unref) timer.unref();
  snapshotTimers.set(id, timer);
}

function buildProjectSnapshot(projectId, options = {}) {
  const id = String(projectId || '').trim();
  const cached = snapshotCache.get(id);
  if (cached && options.fresh !== true) {
    if (cached.stale || Date.now() - cached.builtAt > SNAPSHOT_MAX_AGE_MS) {
      cached.stale = true;
      scheduleSnapshotRebuild(id);
    }
    return cached.snapshot;
  }
  const snapshot = buildProjectSnapshotUncached(id);
  snapshotCache.set(id, { snapshot, builtAt: Date.now(), stale: false });
  return snapshot;
}

function buildProjectSnapshotUncached(projectId) {
  const project = store.getProject(projectId);
  if (!project) throw Object.assign(new Error('project not found'), { status: 404 });
  const projects = store.listProjects();
  const workspace = projectLayout.workspaceDirFor(project);
  const mainBranch = worktrees.ensureProjectMainBranch(project) || project.mainBranch || '';
  const mainHead = workspace && mainBranch ? gitOps.revParse(workspace, `refs/heads/${mainBranch}`) : '';
  const conversations = store.listConversations(projectId);
  const wtMap = new Map();
  let leftmost = null;
  const db = getDb();
  const selectBlocks = db.prepare(
    "SELECT id, parent_block_id, kind, status, input, input_meta FROM blocks WHERE conversation_id = ? AND kind != 'merge' AND (compacted_into IS NULL OR compacted_into = '') ORDER BY seq ASC"
  );
  for (const conv of conversations) {
    const rows = selectBlocks.all(conv.id);
    const blocks = rows.map(row => {
      let meta = {};
      try { meta = JSON.parse(row.input_meta || '{}') || {}; } catch (_) { meta = {}; }
      return {
        id: row.id,
        parentBlockId: row.parent_block_id || null,
        kind: row.kind,
        status: row.status,
        input: row.input || '',
        inputMeta: meta,
      };
    });
    if (!blocks.length) continue;
    const byId = new Map(blocks.map(block => [block.id, block]));
    for (const block of blocks) {
      const meta = block.inputMeta || {};
      if (!meta.worktreeId || meta.worktreeCleaned === true) continue;
      const wtId = String(meta.worktreeId);
      if (!wtMap.has(wtId)) {
        wtMap.set(wtId, {
          worktreeId: wtId,
          branch: meta.worktreeBranch || worktrees.branchNameFor(wtId),
          path: worktrees.worktreePath(project, projects, wtId),
          conversations: new Set(),
          nodes: [],
        });
      }
      const wt = wtMap.get(wtId);
      wt.conversations.add(conv.id);
      if (block.kind === 'task' || block.kind === 'agent') {
        wt.nodes.push({
          id: block.id, kind: block.kind, status: block.status, conversationId: conv.id,
          title: block.kind === 'agent' ? (meta.agentName || 'Agent') : (block.input || '').split(/\r?\n/)[0].slice(0, 48),
          parentBlockId: block.parentBlockId || null,
        });
      }
    }
    if (!leftmost) {
      const top = blocks.find(block => !block.parentBlockId || byId.get(block.parentBlockId)?.kind === 'agent' || block.kind === 'agent');
      const candidate = blocks.find(block => block.inputMeta?.worktreeId && block.inputMeta?.worktreeCleaned !== true);
      const rootAgent = blocks.find(block => block.kind === 'agent' && block.inputMeta?.worktreeId && block.inputMeta?.worktreeCleaned !== true);
      const chosen = (top && top.inputMeta?.worktreeId && top.inputMeta?.worktreeCleaned !== true ? top : null) || rootAgent || candidate;
      if (chosen) leftmost = { worktreeId: chosen.inputMeta.worktreeId, branch: chosen.inputMeta.worktreeBranch || worktrees.branchNameFor(chosen.inputMeta.worktreeId), conversationId: conv.id };
    }
  }
  const queue = sumLogs(projectId);
  const activeJob = queue.running;
  const worktreeRows = [];
  if (workspace && mainBranch) {
    worktreeRows.push({
      worktreeId: '', branch: mainBranch, isMain: true, path: workspace, exists: true,
      head: mainHead, ahead: 0, behind: 0, dirty: gitOps.isDirty(workspace), state: 'main',
      nodes: [], conversations: [],
    });
  }
  for (const wt of wtMap.values()) {
    const branch = wt.branch;
    const branchTip = workspace && workspace ? gitOps.revParse(workspace, `refs/heads/${branch}`) : '';
    const behindAhead = mainHead && branchTip ? gitOps.aheadBehind(workspace, mainHead, branchTip) : { ahead: 0, behind: 0 };
    const exists = !!wt.path && fs.existsSync(wt.path);
    const jobs = queue.running && queue.running.worktreeId === wt.worktreeId ? [queue.running]
      : queue.queued.filter(item => item.worktreeId === wt.worktreeId || item.options?.targetWorktreeId === wt.worktreeId);
    const working = wt.nodes.some(node => node.kind === 'task' && ['running', 'waiting'].includes(node.status));
    let state = 'idle';
    if (queue.running && (queue.running.worktreeId === wt.worktreeId || queue.running.options?.targetWorktreeId === wt.worktreeId)) {
      state = queue.running.status === 'conflict' ? 'conflict' : queue.running.phase === 'queued' || queue.running.phase === 'starting' ? 'queued' : 'merging';
    } else if (jobs.length) state = 'queued';
    else if (working) state = 'working';
    else if (behindAhead.ahead === 0) state = 'merged';
    worktreeRows.push({
      worktreeId: wt.worktreeId,
      branch,
      path: wt.path,
      isMain: false,
      exists,
      head: branchTip,
      ahead: behindAhead.ahead,
      behind: behindAhead.behind,
      dirty: exists ? gitOps.isDirty(wt.path) : false,
      state,
      nodes: wt.nodes.map(node => ({ ...node, isAgent: node.kind === 'agent' })),
      conversations: [...wt.conversations],
    });
  }
  const graph = workspace && mainBranch
    ? gitGraph.collectGraph({
        workspace, mainBranch,
        branches: worktreeRows.filter(wt => !wt.isMain).map(wt => ({ worktreeId: wt.worktreeId, branch: wt.branch })),
      })
    : { commits: [], branches: [], laneCount: 0, truncated: false };
  let mergeWork = null;
  const target = leftmost && worktreeRows.find(wt => !wt.isMain && wt.worktreeId === leftmost.worktreeId);
  if (target) {
    mergeWork = {
      targetWorktreeId: target.worktreeId,
      targetBranch: target.branch,
      conversationId: leftmost.conversationId,
      sources: worktreeRows.filter(wt => !wt.isMain && wt.worktreeId !== target.worktreeId && wt.exists).map(wt => ({
        worktreeId: wt.worktreeId, branch: wt.branch, ahead: wt.ahead, behind: wt.behind,
        state: wt.state, busy: wt.state === 'working' || wt.state === 'merging' || wt.state === 'conflict',
      })),
    };
  }
  return {
    project: { id: project.id, name: project.name, mainBranch, mainHead, verifyCommand: project.verifyCommand || '', workspace },
    queue: {
      running: enrichJob(queue.running),
      queued: queue.queued.map(enrichJob),
      recent: queue.recent.map(enrichJob),
    },
    worktrees: worktreeRows,
    graph,
    mergeWork,
    generatedAt: Date.now(),
  };
}

function enqueueMergeWork(projectId, input = {}) {
  const project = store.getProject(projectId);
  if (!project) throw Object.assign(new Error('project not found'), { status: 404 });
  const snapshot = buildProjectSnapshot(projectId, { fresh: true });
  const targetId = String(input.targetWorktreeId || snapshot.mergeWork?.targetWorktreeId || '').trim();
  const target = snapshot.worktrees.find(wt => !wt.isMain && wt.worktreeId === targetId);
  if (!target) throw Object.assign(new Error('target worktree not found'), { status: 400 });
  if (target.state === 'working' || target.state === 'merging' || target.state === 'conflict') {
    throw Object.assign(new Error('目标 worktree 当前正忙，稍后再试'), { status: 409 });
  }
  const ids = Array.isArray(input.sourceWorktreeIds) ? input.sourceWorktreeIds.map(String) : [];
  const sources = snapshot.worktrees
    .filter(wt => !wt.isMain && wt.worktreeId !== target.worktreeId && ids.includes(wt.worktreeId))
    .filter(wt => wt.exists)
    .map(wt => ({ worktreeId: wt.worktreeId, branch: wt.branch }));
  if (!sources.length) throw Object.assign(new Error('请至少选择一条来源分支'), { status: 400 });
  return enqueueJob({
    projectId,
    action: 'merge-work',
    worktreeId: target.worktreeId,
    branch: target.branch,
    options: { targetWorktreeId: target.worktreeId, targetBranch: target.branch, sources, index: 0, conversationId: input.conversationId || snapshot.mergeWork?.conversationId || '' },
  });
}

module.exports = {
  init: recover,
  ensureMainBranch: (project) => worktrees.ensureProjectMainBranch(project),
  enqueueJob,
  enqueueMergeBack: (input) => enqueueJob({ ...input, action: 'merge-back' }),
  enqueueMergeWork,
  waitForJob,
  getJob,
  cancelJob,
  resolveConflict,
  abortConflict,
  agentResolveConflict,
  noteJob,
  activeJobForBlock,
  activeJobForMergeBlock,
  buildProjectSnapshot,
  getJobForWindow: (jobId) => enrichJob(getJob(jobId)),
};
