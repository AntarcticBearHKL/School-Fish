'use strict';

// Coordinates the Pull Request style requirement merge queue for every
// project. Only one requirement merge is active per project at a time:
//   queued -> workspace_merge -> main_merge -> workspace_sync -> done
// Every stage is durable in requirement_merges / requirement_merge_workspaces
// and main_chain_requests, so progress resumes after a restart.
const store = require('./store');
const worktrees = require('./worktrees');
const projectLayout = require('./project-layout');
const gitOps = require('./git-ops');
const events = require('./engine/events');

function publish(projectId, conversationId = '') {
  try { events.publish({ type: 'goals', projectId, conversationId }); } catch (_) {}
  try { events.scheduleProjects(); } catch (_) {}
}

function workspaceBranchOf(conversation) {
  if (!conversation) return '';
  return projectLayout.conversationWorkspaceBranch(conversation) || '';
}

function projectWorkspaces(project) {
  return store.listConversations(project.id).filter(conv => conv.projectId === project.id);
}

function contributionChains(contribution) {
  const chains = [];
  const seen = new Set();
  for (const chainId of Array.isArray(contribution.chainIds) ? contribution.chainIds : []) {
    const block = store.getBlock(chainId, { compact: true });
    if (!block) continue;
    const meta = block.inputMeta || {};
    const branch = String(meta.worktreeBranch || '').trim();
    if (!branch || seen.has(branch)) continue;
    seen.add(branch);
    let worktreePath = '';
    try { worktreePath = worktrees.worktreePathForBlock(block) || ''; } catch (_) { worktreePath = ''; }
    chains.push({
      chainId: block.id,
      branch,
      worktreeId: String(meta.worktreeId || ''),
      worktreePath,
      title: String(meta.taskName || meta.chainName || block.id),
    });
  }
  if (!chains.length) {
    for (const branchName of Array.isArray(contribution.branches) ? contribution.branches : []) {
      const branch = String(branchName || '').trim();
      if (!branch || seen.has(branch)) continue;
      seen.add(branch);
      chains.push({ chainId: '', branch, worktreeId: '', worktreePath: '', title: branch });
    }
  }
  return chains;
}

function contributionHasActiveTasks(contribution) {
  const chainIds = Array.isArray(contribution.chainIds) ? contribution.chainIds.filter(Boolean) : [];
  if (!chainIds.length) return false;
  const blocks = store.listBlocks(contribution.workspaceId, { compact: true });
  const byId = new Map(blocks.map(block => [block.id, block]));
  for (const block of blocks) {
    if (!block || (block.kind !== 'task' && block.kind !== 'group')) continue;
    if (['done', 'error', 'cancelled'].includes(block.status)) continue;
    let cur = block;
    const seen = new Set();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      if (chainIds.includes(cur.id)) return true;
      cur = cur.parentBlockId ? byId.get(cur.parentBlockId) : null;
    }
  }
  return false;
}

function ensureWorkspaceMergeRequests(project, merge) {
  const raw = store.getRawRequirement(merge.requirementId);
  for (const contribution of merge.workspaces || []) {
    if (['done', 'skipped', 'error'].includes(contribution.status)) continue;
    const existing = contribution.requestId ? store.getRequest(contribution.requestId) : null;
    if (existing) continue;
    const row = store.getConversationRow(contribution.workspaceId);
    if (!row) {
      store.updateRequirementMergeWorkspace(contribution.id, { status: 'skipped', completedAt: Date.now(), error: '' });
      continue;
    }
    // Wait until this contribution's chain tasks have reached a terminal
    // state before touching their worktrees.
    if (contributionHasActiveTasks(contribution)) continue;
    const chains = contributionChains(contribution);
    if (!chains.length) {
      store.updateRequirementMergeWorkspace(contribution.id, { status: 'skipped', completedAt: Date.now(), error: '' });
      continue;
    }
    const conversation = { id: row.id, title: row.title || '', name: row.name || '', projectId: row.project_id };
    const workspaceBranch = workspaceBranchOf(conversation);
    const request = store.createRequest({
      projectId: project.id,
      workspaceId: contribution.workspaceId,
      requestType: 'requirement_workspace_merge',
      sourceId: merge.requirementId,
      sourceBranch: workspaceBranch,
      targetBranch: workspaceBranch,
      title: `Merge requirement ${raw?.name || merge.requirementId} chains into workspace`,
      payload: {
        requirementMergeId: merge.id,
        requirementId: merge.requirementId,
        requirementName: String(raw?.name || ''),
        contributionId: contribution.id,
        workspaceBranch,
        chains,
      },
    });
    store.updateRequirementMergeWorkspace(contribution.id, {
      status: 'claimed',
      requestId: request.id,
      claimedAt: Date.now(),
      error: '',
    });
  }
}

function advanceWorkspaceMerge(project, merge) {
  ensureWorkspaceMergeRequests(project, merge);
  const fresh = store.getRequirementMergeById(merge.id);
  if (!fresh) return;
  const failed = (fresh.workspaces || []).find(item => item.status === 'error');
  if (failed) {
    store.failRequirementMerge(fresh.id, failed.error || 'Workspace chain merge failed');
    publish(project.id);
    return;
  }
  const pending = (fresh.workspaces || []).filter(item => !['done', 'skipped'].includes(item.status));
  if (pending.length) return;
  startMainMerge(project, fresh);
}

function startMainMerge(project, merge) {
  const raw = store.getRawRequirement(merge.requirementId);
  const workspacesById = new Map(projectWorkspaces(project).map(conv => [conv.id, conv]));
  const projects = store.listProjects();
  const mainBranch = worktrees.ensureProjectMainBranch(project) || project.mainBranch || 'main';
  const branches = [];
  for (const contribution of merge.workspaces || []) {
    if (contribution.status !== 'done') continue;
    const conversation = workspacesById.get(contribution.workspaceId)
      || (() => {
        const row = store.getConversationRow(contribution.workspaceId);
        return row ? { id: row.id, title: row.title || '', name: row.name || '', projectId: row.project_id } : null;
      })();
    if (!conversation) continue;
    let info = null;
    try { info = worktrees.ensureWorkspaceReady(project, conversation, projects); } catch (_) { info = null; }
    if (!info?.path) continue;
    const branch = String(info.branch || workspaceBranchOf(conversation)).trim();
    if (!branch) continue;
    const head = gitOps.revParse(info.path, `refs/heads/${branch}`) || gitOps.revParse(info.path, 'HEAD') || '';
    if (!head) continue;
    branches.push({
      workspaceId: conversation.id,
      workspaceTitle: conversation.title || conversation.id,
      workspacePath: info.path,
      branch,
      head,
    });
  }
  if (!branches.length) {
    store.completeRequirementMerge(merge.id);
    publish(project.id);
    return;
  }
  const coordinatorId = branches[0].workspaceId;
  const coordinator = workspacesById.get(coordinatorId) || store.getConversationRow(coordinatorId);
  if (!coordinator) {
    store.failRequirementMerge(merge.id, 'No workspace is available to run the Pull Request main merge');
    publish(project.id);
    return;
  }
  const request = store.createRequest({
    projectId: project.id,
    workspaceId: coordinatorId,
    requestType: 'requirement_main_merge',
    sourceId: merge.id,
    sourceBranch: branches.map(item => item.branch).join(', '),
    targetBranch: mainBranch,
    title: `Merge requirement ${raw?.name || merge.requirementId} into ${mainBranch}`,
    payload: {
      requirementMergeId: merge.id,
      requirementId: merge.requirementId,
      requirementName: String(raw?.name || ''),
      requirementTitle: String(raw?.input || ''),
      branches,
      targetBranch: mainBranch,
    },
  });
  store.setRequirementMergeStage(merge.id, 'main_merge', { mainRequestId: request.id });
  publish(project.id);
}

function advanceMainMerge(project, merge) {
  const request = merge.mainRequestId ? store.getRequest(merge.mainRequestId) : null;
  if (!request) {
    if (merge.stage === 'main_merge') {
      // Recover from a missing request record by restarting this stage.
      const fresh = store.getRequirementMergeById(merge.id);
      if (fresh) startMainMerge(project, fresh);
    }
    return;
  }
  if (request.status === 'error' || request.status === 'cancelled') {
    store.failRequirementMerge(merge.id, request.error || 'Requirement main merge failed');
    publish(project.id);
    return;
  }
  if (request.status !== 'done') return;
  startWorkspaceSync(project, merge);
}

function ensureSyncRequests(project, merge) {
  const workspaces = projectWorkspaces(project);
  const existing = store.listRequestsBySource(project.id, 'workspace_main_sync', merge.id);
  const byWorkspace = new Map(existing.map(req => [req.workspaceId, req]));
  const mainBranch = worktrees.ensureProjectMainBranch(project) || project.mainBranch || 'main';
  const mainPath = projectLayout.workspaceDirFor(project);
  const mainHead = mainPath ? (gitOps.revParse(mainPath, `refs/heads/${mainBranch}`) || '') : '';
  const raw = store.getRawRequirement(merge.requirementId);
  const contributionByWs = new Map((merge.workspaces || []).map(item => [item.workspaceId, item]));
  let created = false;
  for (const conv of workspaces) {
    if (byWorkspace.has(conv.id)) continue;
    const contribution = contributionByWs.get(conv.id) || null;
    const request = store.createRequest({
      projectId: project.id,
      workspaceId: conv.id,
      requestType: 'workspace_main_sync',
      sourceId: merge.id,
      targetBranch: mainBranch,
      sourceHead: mainHead,
      title: `Sync ${mainBranch} into workspace`,
      payload: {
        requirementMergeId: merge.id,
        requirementId: merge.requirementId,
        requirementName: String(raw?.name || ''),
        targetBranch: mainBranch,
        targetHead: mainHead,
        ...(contribution ? { contributionId: contribution.id } : {}),
      },
    });
    if (contribution) {
      store.updateRequirementMergeWorkspace(contribution.id, { syncRequestId: request.id, syncStatus: 'pending' });
    }
    created = true;
  }
  return { workspaces, requests: store.listRequestsBySource(project.id, 'workspace_main_sync', merge.id), created };
}

function startWorkspaceSync(project, merge) {
  const { created } = ensureSyncRequests(project, merge);
  if (merge.stage !== 'workspace_sync' || created) {
    store.setRequirementMergeStage(merge.id, 'workspace_sync');
    publish(project.id);
  }
}

function advanceWorkspaceSync(project, merge) {
  let state = ensureSyncRequests(project, merge);
  if (state.created) {
    store.setRequirementMergeStage(merge.id, 'workspace_sync');
    publish(project.id);
    state = ensureSyncRequests(project, merge);
  }
  const requestByWs = new Map(state.requests.map(req => [req.workspaceId, req]));
  const fresh = store.getRequirementMergeById(merge.id) || merge;
  const contributionByWs = new Map((fresh.workspaces || []).map(item => [item.workspaceId, item]));
  for (const conv of state.workspaces) {
    const req = requestByWs.get(conv.id);
    const contribution = contributionByWs.get(conv.id);
    if (!req || !contribution) continue;
    if (req.status === 'error' || req.status === 'cancelled') {
      store.updateRequirementMergeWorkspace(contribution.id, {
        syncStatus: 'error',
        syncError: req.error || 'Workspace sync failed',
      });
      store.failRequirementMerge(fresh.id, req.error || `Workspace ${conv.title || conv.id} sync failed`);
      publish(project.id);
      return;
    }
    if (req.status === 'done' && contribution.syncStatus !== 'done') {
      store.updateRequirementMergeWorkspace(contribution.id, { syncStatus: 'done', syncError: '', syncedAt: Date.now() });
    }
  }
  const allDone = state.workspaces.length > 0 && state.workspaces.every(conv => {
    const req = requestByWs.get(conv.id);
    return req && ['done', 'skipped'].includes(req.status);
  });
  if (allDone) {
    store.completeRequirementMerge(fresh.id);
    publish(project.id);
  }
}

function processProject(project) {
  let merge = store.getActiveRequirementMerge(project.id);
  if (!merge) {
    merge = store.takeNextRequirementMerge(project.id);
    if (!merge) return;
    publish(project.id);
  }
  const stage = String(merge.stage || '');
  if (stage === 'workspace_merge') advanceWorkspaceMerge(project, merge);
  else if (stage === 'main_merge') advanceMainMerge(project, merge);
  else if (stage === 'workspace_sync') advanceWorkspaceSync(project, merge);
}

function tick() {
  for (const project of store.listProjects()) {
    if (project.kind === 'rhsi') continue;
    try { processProject(project); } catch (error) {
      console.error(`requirement merge controller failed for ${project.id}:`, error?.message || error);
    }
  }
}

module.exports = { tick, processProject };
