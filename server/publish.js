'use strict';

// Publishing a canvas branch into a user-selected project branch. Canvas /
// task worktrees never merge into project branches automatically; only this
// explicit publish action does. Target branches are local branches (usually
// main/dev), excluding YAH internal yah/* worktree branches.
const fs = require('node:fs');
const path = require('node:path');
const store = require('./store');
const worktrees = require('./worktrees');
const gitOps = require('./git-ops');
const projectLayout = require('./project-layout');

function internalBranchesFilter(branch) {
  return !String(branch || '').startsWith('yah/');
}

function parseWorktreeList(text) {
  const items = [];
  let current = null;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) {
      if (current) items.push(current);
      current = null;
      continue;
    }
    if (line.startsWith('worktree ')) {
      if (current) items.push(current);
      current = { path: line.slice('worktree '.length), branch: '' };
    } else if (current && line.startsWith('branch refs/heads/')) {
      current.branch = line.slice('branch refs/heads/'.length);
    }
  }
  if (current) items.push(current);
  return items;
}

function listBranches(projectId) {
  const project = store.getProject(projectId);
  if (!project) throw Object.assign(new Error('project not found'), { status: 404 });
  const workspace = projectLayout.workspaceDirFor(project);
  if (!workspace || !gitOps.branchExists(workspace, 'HEAD') && !fs.existsSync(path.join(workspace, '.git'))) {
    return { branches: [], defaultTarget: '', mainBranch: project.mainBranch || '' };
  }
  const res = gitOps.run(workspace, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']);
  const branches = res.ok
    ? res.out.split(/\r?\n/).map(line => line.trim()).filter(Boolean).filter(internalBranchesFilter)
    : [];
  const mainBranch = worktrees.ensureProjectMainBranch(project) || project.mainBranch || '';
  let defaultTarget = branches.includes(mainBranch) ? mainBranch : '';
  if (!defaultTarget && branches.includes('main')) defaultTarget = 'main';
  if (!defaultTarget && branches.includes('master')) defaultTarget = 'master';
  if (!defaultTarget) defaultTarget = branches[0] || '';
  return { branches, defaultTarget, mainBranch };
}

function canvasInfoForConversation(conversationId) {
  const conv = store.getConversation(conversationId);
  if (!conv) throw Object.assign(new Error('conversation not found'), { status: 404 });
  const agent = (conv.blocks || []).find(block => block && block.kind === 'agent' && !block.parentBlockId && block.inputMeta?.worktreeId)
    || (conv.blocks || []).find(block => block && block.kind === 'agent' && block.inputMeta?.worktreeId);
  if (!agent) throw Object.assign(new Error('该画布还没有可发布的 worktree 分支'), { status: 400 });
  const worktreeId = String(agent.inputMeta.worktreeId || '');
  const branch = String(agent.inputMeta.worktreeBranch || worktrees.branchNameFor(worktreeId));
  return { conv, agent, worktreeId, branch };
}

function publishConversation(conversationId, targetBranchInput) {
  const { conv, branch: canvasBranch } = canvasInfoForConversation(conversationId);
  const targetBranch = String(targetBranchInput || '').trim();
  if (!targetBranch) throw Object.assign(new Error('请选择要发布到的目标分支'), { status: 400 });
  if (targetBranch === canvasBranch) throw Object.assign(new Error('目标分支不能是当前画布自己的分支'), { status: 400 });
  if (!internalBranchesFilter(targetBranch)) throw Object.assign(new Error('不能直接发布到 YAH 内部 worktree 分支'), { status: 400 });
  const project = store.getProject(conv.projectId);
  if (!project) throw Object.assign(new Error('project not found'), { status: 404 });
  const workspace = projectLayout.workspaceDirFor(project);
  if (!workspace) throw Object.assign(new Error('项目工作区不存在'), { status: 400 });
  if (!gitOps.branchExists(workspace, targetBranch)) throw Object.assign(new Error(`目标分支不存在：${targetBranch}`), { status: 400 });
  if (!gitOps.branchExists(workspace, canvasBranch)) throw Object.assign(new Error(`画布分支不存在：${canvasBranch}`), { status: 400 });
  const projects = store.listProjects();
  const listed = gitOps.run(workspace, ['worktree', 'list', '--porcelain']);
  const checkedOut = parseWorktreeList(listed.out).find(item => item.branch === targetBranch) || null;
  let checkoutPath = checkedOut?.path || '';
  let tempDir = '';
  try {
    if (!checkoutPath) {
      const folder = worktrees.projectRepoDir(project, projects);
      fs.mkdirSync(folder, { recursive: true });
      tempDir = path.join(folder, `publish-${Date.now().toString(36)}`);
      const added = gitOps.run(workspace, ['worktree', 'add', tempDir, targetBranch], { timeout: 60000 });
      if (!added.ok || !fs.existsSync(tempDir)) throw new Error(added.text || '无法检出目标分支');
      checkoutPath = tempDir;
    } else {
      const dirty = gitOps.run(checkoutPath, ['status', '--porcelain', '--untracked-files=no']);
      if (dirty.ok && dirty.out) {
        throw Object.assign(new Error(`目标分支 ${targetBranch} 所在工作区有未提交改动，无法发布`), { status: 409 });
      }
    }
    const beforeOid = gitOps.revParse(checkoutPath, 'HEAD');
    const merged = gitOps.mergeInto(checkoutPath, canvasBranch, {
      message: `YAH: 发布画布 ${conv.title || conv.id} (${canvasBranch}) 到 ${targetBranch}`,
    });
    if (merged.conflict) {
      try { gitOps.abortMerge(checkoutPath); } catch (_) {}
      throw Object.assign(new Error(`合并到 ${targetBranch} 发生冲突：${(merged.files || []).join(', ') || '存在未解决冲突'}`), {
        status: 409,
        conflictFiles: merged.files || [],
      });
    }
    if (!merged.ok) throw new Error(merged.error || '发布合并失败');
    const afterOid = gitOps.revParse(checkoutPath, 'HEAD');
    return {
      ok: true,
      conversationId,
      canvasBranch,
      targetBranch,
      beforeCommit: beforeOid,
      commit: afterOid,
      changed: beforeOid !== afterOid,
      projects: store.listProjects(),
    };
  } finally {
    if (tempDir) {
      try { gitOps.run(workspace, ['worktree', 'remove', '--force', tempDir], { timeout: 60000 }); } catch (_) {}
      try { gitOps.run(workspace, ['worktree', 'prune']); } catch (_) {}
    }
  }
}

module.exports = { listBranches, publishConversation };
