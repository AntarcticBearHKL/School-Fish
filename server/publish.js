'use strict';

// Publishing a canvas branch into a user-selected project branch. Canvas /
// task worktrees never merge into project branches automatically; only this
// explicit publish action does. Target branches are local branches (usually
// main/dev), excluding TMF internal tmf/* worktree branches.
const fs = require('node:fs');
const path = require('node:path');
const store = require('./store');
const worktrees = require('./worktrees');
const gitOps = require('./git-ops');
const projectLayout = require('./project-layout');

function internalBranchesFilter(branch) {
  return !projectLayout.isInternalBranch(branch);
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
  if (!agent) throw Object.assign(new Error('This workspace has no branch to publish yet'), { status: 400 });
  const worktreeId = String(agent.inputMeta.worktreeId || '');
  const branch = String(agent.inputMeta.worktreeBranch || worktrees.branchNameFor(worktreeId));
  return { conv, agent, worktreeId, branch };
}

function publishConversation(conversationId, targetBranchInput) {
  const { conv, branch: canvasBranch } = canvasInfoForConversation(conversationId);
  const targetBranch = String(targetBranchInput || '').trim();
  if (!targetBranch) throw Object.assign(new Error('Please select a target branch to publish to'), { status: 400 });
  if (targetBranch === canvasBranch) throw Object.assign(new Error('Target branch cannot be the current canvas branch'), { status: 400 });
  if (!internalBranchesFilter(targetBranch)) throw Object.assign(new Error('Cannot publish directly to a Too Many Fish internal worktree branch'), { status: 400 });
  const project = store.getProject(conv.projectId);
  if (!project) throw Object.assign(new Error('project not found'), { status: 404 });
  const workspace = projectLayout.workspaceDirFor(project);
  if (!workspace) throw Object.assign(new Error('Project workspace does not exist'), { status: 400 });
  if (!gitOps.branchExists(workspace, targetBranch)) throw Object.assign(new Error(`Target branch does not exist: ${targetBranch}`), { status: 400 });
  if (!gitOps.branchExists(workspace, canvasBranch)) throw Object.assign(new Error(`Canvas branch does not exist: ${canvasBranch}`), { status: 400 });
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
      if (!added.ok || !fs.existsSync(tempDir)) throw new Error(added.text || 'Unable to check out target branch');
      checkoutPath = tempDir;
    } else {
      const dirty = gitOps.run(checkoutPath, ['status', '--porcelain', '--untracked-files=no']);
      if (dirty.ok && dirty.out) {
        throw Object.assign(new Error(`Workspace for target branch ${targetBranch} has uncommitted changes; cannot publish`), { status: 409 });
      }
    }
    const beforeOid = gitOps.revParse(checkoutPath, 'HEAD');
    const merged = gitOps.mergeInto(checkoutPath, canvasBranch, {
      message: `TMF: Publish workspace ${conv.title || conv.id} (${canvasBranch}) to ${targetBranch}`,
    });
    if (merged.conflict) {
      try { gitOps.abortMerge(checkoutPath); } catch (_) {}
      throw Object.assign(new Error(`Merge into ${targetBranch} conflicted: ${(merged.files || []).join(', ') || 'unresolved conflicts remain'}`), {
        status: 409,
        conflictFiles: merged.files || [],
      });
    }
    if (!merged.ok) throw new Error(merged.error || 'Publish merge failed');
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
