'use strict';

// Workspace Main Chain: persistent merge requests + heartbeat dispatcher.
//
// Every workspace owns one automatic system Agent root ("Main Chain") that
// works directly in the independent workspace clone on branch
// tmf/<workspaceName>. It never claims goals. Whenever a work chain
// finishes a segment of work, a merge request is queued for this workspace.
// The Main Chain heartbeat checks the persisted request queue and dispatches
// requests one by one as normal Agent task Blocks using the editable
// feature prompts (workspace_init / chain_merge / workspace_publish).

const store = require('./store');
const projectLayout = require('./project-layout');
const worktrees = require('./worktrees');
const gitOps = require('./git-ops');
const featurePrompts = require('./feature-prompts');
const events = require('./engine/events');
const branchNames = require('./branch-names');

const HEARTBEAT_INTERVAL_MS = Math.max(2000, Number(process.env.TMF_MAIN_CHAIN_HEARTBEAT_MS) || 8000);
let heartbeatTimer = null;
let heartbeatSoonTimer = null;
let heartbeatRunning = false;
let heartbeatBackfilled = false;
const pumping = new Set();

function isMainChainBlock(block) {
  return !!(block && block.kind === 'agent' && (block.inputMeta?.mainChain === true || block.inputMeta?.workspaceMain === true));
}

function mainChainBlock(conversationId) {
  const rows = store.listBlocks(conversationId, { includeCompacted: true, compact: true });
  return rows.find(isMainChainBlock) || null;
}

function ensureMainChain(project, conversation, workspaceInfo = null) {
  if (!project || !conversation?.id || project.kind === 'rhsi') return null;
  const existing = mainChainBlock(conversation.id);
  if (existing) {
    const meta = existing.inputMeta || {};
    let nextMeta = meta;
    let metaChanged = false;
    if (meta.worktreeId) {
      const wid = String(meta.worktreeId || '');
      try { worktrees.removeWorktreeById(project, store.listProjects(), wid, meta.worktreeBranch || '', conversation.id); } catch (_) {}
      nextMeta = { ...meta };
      delete nextMeta.worktreeId;
      delete nextMeta.worktreeBranch;
      nextMeta.worktreeBranch = projectLayout.conversationWorkspaceBranch(conversation);
      nextMeta.workspaceMain = true;
      nextMeta.mainChain = true;
      nextMeta.workspaceId = conversation.id;
      metaChanged = true;
    }
    if (nextMeta.mainChain !== true || nextMeta.workspaceMain !== true || nextMeta.workspaceId !== conversation.id) {
      nextMeta = {
        ...nextMeta,
        mainChain: true,
        workspaceMain: true,
        workspaceId: conversation.id,
        worktreeBranch: nextMeta.worktreeBranch || projectLayout.conversationWorkspaceBranch(conversation),
      };
      metaChanged = true;
    }
    const patch = {};
    if (existing.parentBlockId) patch.parentBlockId = null;
    if (metaChanged) patch.inputMeta = nextMeta;
    if (Object.keys(patch).length) {
      try { return store.updateBlock(existing.id, patch) || existing; } catch (_) { return existing; }
    }
    return existing;
  }
  const info = workspaceInfo || worktrees.ensureWorkspaceReady(project, conversation, store.listProjects());
  const branch = info?.branch || projectLayout.conversationWorkspaceBranch(conversation);
  const agents = require('./agents');
  const resolved = agents.resolveProjectAgent(project.id, 'orch');
  const ts = Date.now();
  const block = store.createBlock({
    conversationId: conversation.id,
    parentBlockId: null,
    kind: 'agent',
    input: '',
    skills: resolved?.skills || [],
    tools: resolved?.tools || [],
    sender: { kind: 'system', name: 'Main Chain' },
    inputMeta: {
      agentId: 'orch',
      agentKey: resolved?.key || resolved?.agentId || '',
      agentName: 'Main Chain',
      mainChain: true,
      workspaceMain: true,
      workspaceId: conversation.id,
      worktreeBranch: branch,
      systemRole: 'workspace_integrator',
    },
    status: 'done',
    startedAt: ts,
    endedAt: ts,
  });
  try { events.scheduleProjects(); } catch (_) {}
  return block;
}

function activeMainTask(conversationId) {
  const root = mainChainBlock(conversationId);
  if (!root) return null;
  const rows = store.listBlocks(conversationId, { compact: true });
  return rows.find(block => block && block.parentBlockId === root.id && block.kind === 'task'
    && !['done', 'error', 'cancelled'].includes(block.status)) || null;
}

function projectContext(conversationId, extra = {}) {
  const row = store.getConversationRow(conversationId);
  if (!row) throw Object.assign(new Error('workspace not found'), { status: 404 });
  const project = store.getProject(row.project_id);
  if (!project) throw Object.assign(new Error('project not found'), { status: 404 });
  const projects = store.listProjects();
  const conversation = { id: row.id, title: row.title || '', name: row.name || '', projectId: row.project_id };
  const workspace = worktrees.ensureWorkspaceReady(project, conversation, projects);
  if (!workspace?.path) throw Object.assign(new Error(workspace?.error || 'workspace clone unavailable'), { status: 500 });
  const mainBranch = worktrees.ensureProjectMainBranch(project) || project.mainBranch || 'main';
  return { row, project, projects, conversation, workspace, mainBranch, ...extra };
}

function baseVars(ctx) {
  return {
    projectName: ctx.project.name || '',
    projectWorkspace: projectLayout.workspaceDirFor(ctx.project) || '',
    projectMainBranch: ctx.mainBranch || '',
    workspaceId: ctx.conversation.id,
    workspaceTitle: ctx.conversation.title || ctx.conversation.id,
    workspacePath: ctx.workspace.path || '',
    workspaceBranch: ctx.workspace.branch || projectLayout.conversationWorkspaceBranch(ctx.conversation),
    workspaceOrigin: ctx.workspace.origin || '',
  };
}

function allNormalWorkspaces() {
  const out = [];
  for (const project of store.listProjects()) {
    if (project.kind === 'rhsi') continue;
    for (const conv of store.listConversations(project.id)) out.push({ project, conversation: conv });
  }
  return out;
}

function publishGoalsForWorkspace(conversationId) {
  const cid = String(conversationId || '').trim();
  if (!cid) return;
  try {
    const row = store.getConversationRow(cid);
    if (row?.project_id) events.publish({ type: 'goals', projectId: row.project_id, conversationId: cid });
  } catch (_) {}
}

function workspaceChainBlocks(conversationId) {
  const rows = store.listBlocks(conversationId, { includeCompacted: true, compact: true });
  return rows.filter(block => block && block.kind === 'agent' && !block.parentBlockId && !isMainChainBlock(block));
}

function chainHasActiveTasks(conversationId, chainId, blocks) {
  const rows = blocks || store.listBlocks(conversationId, { compact: true });
  const byId = new Map(rows.map(block => [block.id, block]));
  for (const block of rows) {
    if (!block || (block.kind !== 'task' && block.kind !== 'group')) continue;
    if (['done', 'error', 'cancelled'].includes(block.status)) continue;
    let cur = block;
    const seen = new Set();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      if (cur.id === chainId) return true;
      cur = cur.parentBlockId ? byId.get(cur.parentBlockId) : null;
    }
  }
  return false;
}

function chainBranchOf(conversationId, chain) {
  const meta = chain?.inputMeta || {};
  if (meta.worktreeBranch) return String(meta.worktreeBranch).trim();
  if (meta.chainName) return branchNames.chainBranch(meta.chainName);
  if (meta.worktreeId) return worktrees.branchNameFor(meta.worktreeId);
  return '';
}

function createChainMergeRequest(conversationId, chain, options = {}) {
  const cid = String(conversationId || '').trim();
  if (!cid || !chain || isMainChainBlock(chain)) return null;
  const row = store.getConversationRow(cid);
  if (!row) return null;
  const project = store.getProject(row.project_id);
  if (!project || project.kind === 'rhsi') return null;
  const chainBranch = chainBranchOf(cid, chain);
  if (!chainBranch) return null;
  const conversation = { id: row.id, title: row.title || '', name: row.name || '', projectId: row.project_id };
  let info = options.info || null;
  if (!info?.path) info = worktrees.ensureWorkspaceReady(project, conversation, store.listProjects());
  if (!info?.path) return null;
  const chainHead = gitOps.revParse(info.path, `refs/heads/${chainBranch}`) || '';
  if (!chainHead) return null;
  const meta = chain.inputMeta || {};
  const workspaceBranch = info.branch || projectLayout.conversationWorkspaceBranch(conversation);
  const targetBranch = String(meta.activeBundleBranch || '').trim() || workspaceBranch;
  const targetHead = gitOps.revParse(info.path, `refs/heads/${targetBranch}`) || '';
  if (!targetHead) return null;
  // The system decides directly whether there is anything to merge: only a
  // goal branch with actual content changes relative to its requirement /
  // test-bundle branch gets a merge task. Already-integrated or empty-history
  // branches create no task at all.
  if (gitOps.isAncestor(info.path, chainHead, targetHead)) return null;
  if (!gitOps.hasBranchChanges(info.path, targetHead, chainHead)) return null;
  const latest = store.latestRequestForSource(cid, 'merge_chain', chain.id);
  if (!options.force && store.hasOpenRequest(cid, 'merge_chain', chain.id)) return null;
  if (!options.force && latest && latest.sourceHead === chainHead
    && ['done', 'skipped'].includes(latest.status)) return null;
  const chainTitle = String(meta.title || meta.question || meta.agentName || chain.id);
  const request = store.createRequest({
    projectId: project.id,
    workspaceId: cid,
    requestType: 'merge_chain',
    sourceId: chain.id,
    sourceBranch: chainBranch,
    sourceHead: chainHead,
    targetBranch,
    title: `Merge ${chainBranch} into ${targetBranch}`,
    payload: {
      chainId: chain.id,
      chainBranch,
      chainTitle,
      chainHead,
      workspaceHead: targetHead,
      targetBranch,
      requirementId: String(meta.activeRequirementId || '').trim(),
      goalId: String(meta.activeGoalId || '').trim(),
      testBundle: String(meta.activeTestBundle || '').trim(),
    },
  });
  if (request) publishGoalsForWorkspace(cid);
  return request;
}

function checkAndQueueMerges(conversationId, options = {}) {
  const cid = String(conversationId || '').trim();
  if (!cid) return 0;
  const row = store.getConversationRow(cid);
  if (!row) return 0;
  const project = store.getProject(row.project_id);
  if (!project || project.kind === 'rhsi') return 0;
  const conversation = { id: row.id, title: row.title || '', name: row.name || '', projectId: row.project_id };
  let info = null;
  try { info = worktrees.ensureWorkspaceReady(project, conversation, store.listProjects()); } catch (_) { info = null; }
  if (!info?.path) return 0;
  const blocks = store.listBlocks(cid, { includeCompacted: true, compact: true });
  let queued = 0;
  for (const root of workspaceChainBlocks(cid)) {
    if (chainHasActiveTasks(cid, root.id, blocks)) continue;
    if (createChainMergeRequest(cid, root, { ...options, info })) queued += 1;
  }
  if (queued) scheduleHeartbeat(50);
  return queued;
}

function backfillIdleChainRequests() {
  for (const { conversation } of allNormalWorkspaces()) {
    try {
      checkAndQueueMerges(conversation.id);
    } catch (error) {
      console.error(`merge request backfill failed for ${conversation.id}:`, error?.message || error);
    }
  }
}

// Re-check a merge request against the live branch state. Used by the Main
// Chain heartbeat before dispatch so stale queued requests never spawn a task
// when the system sees the chain has no unmerged commits (or is gone).
function inspectMergeRequest(request) {
  if (!request || request.requestType !== 'merge_chain') return { needed: true };
  const cid = String(request.workspaceId || '').trim();
  const row = cid ? store.getConversationRow(cid) : null;
  const project = row ? store.getProject(row.project_id) : null;
  if (!row || !project || project.kind === 'rhsi') return { needed: false, reason: 'Workspace or project no longer exists' };
  const payload = request.payload && typeof request.payload === 'object' ? request.payload : {};
  let info = null;
  try {
    info = worktrees.ensureWorkspaceReady(project, { id: row.id, title: row.title || '', projectId: row.project_id }, store.listProjects());
  } catch (_) { info = null; }
  if (!info?.path) return { needed: false, reason: 'Workspace clone is unavailable' };
  const chain = payload.chainId ? store.getBlock(payload.chainId, { compact: true }) : null;
  const branch = String(payload.chainBranch || (chain ? chainBranchOf(cid, chain) : '') || request.sourceBranch || '').trim();
  if (!branch) return { needed: false, reason: 'Chain branch is missing from the request' };
  const chainHead = gitOps.revParse(info.path, `refs/heads/${branch}`) || '';
  if (!chainHead) return { needed: false, reason: `Chain branch ${branch} no longer exists` };
  const targetBranch = String(payload.targetBranch || request.targetBranch || '').trim();
  const workspaceHead = (targetBranch ? gitOps.revParse(info.path, `refs/heads/${targetBranch}`) : '')
    || gitOps.revParse(info.path, 'HEAD') || '';
  if (!workspaceHead) return { needed: false, reason: 'Target branch is unavailable' };
  if (gitOps.isAncestor(info.path, chainHead, workspaceHead) || !gitOps.hasBranchChanges(info.path, workspaceHead, chainHead)) {
    return { needed: false, reason: `Chain branch ${branch} has no unmerged changes` };
  }
  return { needed: true, chainHead, workspaceHead, branch };
}

function missingChainsForWorkspace(conversationId) {
  const row = store.getConversationRow(conversationId);
  if (!row) return [];
  const project = store.getProject(row.project_id);
  if (!project || project.kind === 'rhsi') return [];
  const conversation = { id: row.id, title: row.title || '', projectId: row.project_id };
  const info = worktrees.ensureWorkspaceReady(project, conversation, store.listProjects());
  if (!info?.path) return [];
  const wsPath = info.path;
  const wsHead = gitOps.revParse(wsPath, 'HEAD');
  if (!wsHead) return [];
  const missing = [];
  for (const root of workspaceChainBlocks(row.id)) {
    const meta = root.inputMeta || {};
    const branch = chainBranchOf(row.id, root);
    if (!branch) continue;
    const tip = gitOps.revParse(wsPath, `refs/heads/${branch}`) || '';
    if (!tip) continue;
    if (gitOps.isAncestor(wsPath, tip, wsHead) || !gitOps.hasBranchChanges(wsPath, wsHead, tip)) continue;
    missing.push({ chainId: root.id, chainBranch: branch, chainTitle: meta.title || meta.agentName || root.id });
  }
  return missing;
}

function workspaceHasActiveTasks(conversationId) {
  const rows = store.listBlocks(conversationId, { compact: true });
  return rows.some(block => (
    block
    && (block.kind === 'task' || block.kind === 'group')
    && !['done', 'error', 'cancelled'].includes(block.status)
  ));
}

function fetchOriginMain(workspacePath, mainBranch) {
  if (!workspacePath || !mainBranch) return '';
  try {
    gitOps.run(workspacePath, ['fetch', 'origin', mainBranch], { timeout: 30000 });
  } catch (_) {}
  return gitOps.revParse(workspacePath, `refs/remotes/origin/${mainBranch}`) || '';
}

// Automatic workspace -> project main publish. The Main Chain heartbeat checks
// whether all project work is finished, every chain is merged into the
// workspace branch, and the workspace branch carries real content changes not
// yet present in main. If so it queues a normal workspace_publish Main Chain
// task (serialized across workspaces of the same project).
function checkAndQueueWorkspacePublish(conversationId, options = {}) {
  const cid = String(conversationId || '').trim();
  if (!cid) return null;
  const row = store.getConversationRow(cid);
  if (!row) return null;
  const project = store.getProject(row.project_id);
  if (!project || project.kind === 'rhsi') return null;
  if (!options.force) {
    const openWork = store.projectOpenWork(project.id);
    if (openWork.hasWork) return null;
    if (workspaceHasActiveTasks(cid)) return null;
  }
  const conversation = { id: row.id, title: row.title || '', projectId: row.project_id };
  let info = null;
  try { info = worktrees.ensureWorkspaceReady(project, conversation, store.listProjects()); } catch (_) { info = null; }
  if (!info?.path) return null;
  const mainBranch = worktrees.ensureProjectMainBranch(project) || project.mainBranch || 'main';
  const workspaceBranch = info.branch || projectLayout.conversationWorkspaceBranch(conversation);
  if (!mainBranch || !workspaceBranch || mainBranch === workspaceBranch) return null;
  const workspaceHead = gitOps.revParse(info.path, 'HEAD') || '';
  if (!workspaceHead) return null;
  const mainHead = fetchOriginMain(info.path, mainBranch);
  if (!mainHead) return null;
  if (gitOps.isAncestor(info.path, workspaceHead, mainHead)) return null;
  if (!gitOps.hasBranchChanges(info.path, mainHead, workspaceHead)) return null;
  let missing = [];
  try { missing = missingChainsForWorkspace(cid); } catch (_) { missing = []; }
  if (missing.length) return null;
  if (!options.force && store.hasOpenRequest(cid, 'workspace_publish')) return null;
  const latest = store.latestRequestForSource(cid, 'workspace_publish', cid);
  if (!options.force && latest && latest.sourceHead === workspaceHead
    && ['done', 'error', 'cancelled', 'skipped'].includes(latest.status)) return null;
  const request = store.createRequest({
    projectId: project.id,
    workspaceId: cid,
    requestType: 'workspace_publish',
    sourceId: cid,
    sourceBranch: workspaceBranch,
    sourceHead: workspaceHead,
    targetBranch: mainBranch,
    title: `Publish workspace to ${mainBranch}`,
    payload: { targetBranch: mainBranch, sourceHead: workspaceHead, mainHead },
  });
  if (request) {
    publishGoalsForWorkspace(cid);
    scheduleHeartbeat(100);
  }
  return request;
}

function projectPublishBusy(projectId, exceptWorkspaceId = '') {
  const pid = String(projectId || '').trim();
  if (!pid) return false;
  for (const conv of store.listConversations(pid)) {
    if (conv.id === exceptWorkspaceId) continue;
    const task = activeMainTask(conv.id);
    const job = String(task?.inputMeta?.mainChainJob || '');
    if (job === 'workspace_publish' || job === 'requirement_merge' || job === 'requirement_main_merge') return true;
  }
  return false;
}

// Claim the next pending requirement merge contribution assigned to this
// workspace. Only one contribution per project can be active; the DB claim
// lock releases only after the Main Chain task finishes or the contribution
// is skipped as no-op, so the heartbeat polls the next workspace afterwards.
function claimRequirementContributionForWorkspace(conversationId) {
  const cid = String(conversationId || '').trim();
  if (!cid) return null;
  const row = store.getConversationRow(cid);
  if (!row) return null;
  const project = store.getProject(row.project_id);
  if (!project || project.kind === 'rhsi') return null;
  if (activeMainTask(cid)) return null;
  if (projectPublishBusy(project.id, cid)) return null;
  if (workspaceHasActiveTasks(cid)) return null;
  if (store.listOpenRequests(cid, 'merge_chain').length) return null;
  const claimed = store.claimRequirementMergeForWorkspace(cid, project.id);
  if (!claimed?.contribution || !claimed.merge) return null;
  const contribution = claimed.contribution;
  const conversation = { id: row.id, title: row.title || '', projectId: row.project_id };
  let info = null;
  try { info = worktrees.ensureWorkspaceReady(project, conversation, store.listProjects()); } catch (_) { info = null; }
  if (!info?.path) {
    store.completeRequirementMergeWorkspace(contribution.id, { status: 'error', error: 'Workspace clone is unavailable' });
    publishGoalsForWorkspace(cid);
    scheduleHeartbeat(150);
    return null;
  }
  const mainBranch = worktrees.ensureProjectMainBranch(project) || project.mainBranch || 'main';
  const mainHead = fetchOriginMain(info.path, mainBranch)
    || gitOps.revParse(info.path, `refs/heads/${mainBranch}`)
    || '';
  if (!mainHead) {
    store.completeRequirementMergeWorkspace(contribution.id, { status: 'error', error: 'Project main branch is unavailable' });
    publishGoalsForWorkspace(cid);
    scheduleHeartbeat(150);
    return null;
  }
  const branches = [];
  for (const branchName of Array.isArray(contribution.branches) ? contribution.branches : []) {
    const branch = String(branchName || '').trim();
    if (!branch) continue;
    const head = gitOps.revParse(info.path, `refs/heads/${branch}`) || '';
    if (!head) continue;
    if (gitOps.isAncestor(info.path, head, mainHead)) continue;
    if (!gitOps.hasBranchChanges(info.path, mainHead, branch)) continue;
    branches.push({ branch, head });
  }
  if (!branches.length) {
    store.completeRequirementMergeWorkspace(contribution.id, { status: 'skipped', error: '' });
    publishGoalsForWorkspace(cid);
    scheduleHeartbeat(150);
    return null;
  }
  store.updateRequirementMergeWorkspace(contribution.id, { branches: branches.map(item => item.branch) });
  const request = store.createRequest({
    projectId: project.id,
    workspaceId: cid,
    requestType: 'requirement_merge',
    sourceId: contribution.requirementId,
    sourceBranch: branches.map(item => item.branch).join(', '),
    sourceHead: branches.map(item => item.head).join(', '),
    targetBranch: mainBranch,
    title: `Merge requirement ${contribution.requirementId} into ${mainBranch}`,
    payload: {
      requirementId: contribution.requirementId,
      mergeId: contribution.mergeId,
      contributionId: contribution.id,
      branches,
      targetBranch: mainBranch,
      mainHead,
    },
  });
  store.updateRequirementMergeWorkspace(contribution.id, { requestId: request.id });
  publishGoalsForWorkspace(cid);
  return request;
}

function triggerWorkspaceInit(conversationId, options = {}) {
  const row = store.getConversationRow(conversationId);
  if (!row) throw Object.assign(new Error('workspace not found'), { status: 404 });
  const project = store.getProject(row.project_id);
  if (!project || project.kind === 'rhsi') throw Object.assign(new Error('project not found'), { status: 404 });
  if (!options.force) {
    const active = activeMainTask(conversationId);
    if (active?.inputMeta?.mainChainJob === 'workspace_init') return active;
    const root = mainChainBlock(conversationId);
    if (root?.inputMeta?.workspaceInitializedAt) return root;
    const open = store.listOpenRequests(conversationId, 'workspace_init');
    if (open.length) return open[0];
  }
  const request = store.createRequest({
    projectId: project.id,
    workspaceId: conversationId,
    requestType: 'workspace_init',
    sourceId: conversationId,
    targetBranch: projectLayout.conversationWorkspaceBranch({ id: conversationId }),
    title: 'Initialize Workspace',
    payload: {},
  });
  scheduleHeartbeat(20);
  return request;
}

function triggerChainMerge(conversationId, chainId, options = {}) {
  const chain = store.getBlock(chainId);
  if (!chain || chain.conversationId !== conversationId) throw Object.assign(new Error('chain block not found'), { status: 404 });
  if (isMainChainBlock(chain)) throw Object.assign(new Error('Main Chain cannot be merged into itself'), { status: 400 });
  const request = createChainMergeRequest(conversationId, chain, { force: options.force === true });
  if (request) scheduleHeartbeat(20);
  return request;
}

function triggerWorkspacePublish(conversationId, targetBranch) {
  const row = store.getConversationRow(conversationId);
  if (!row) throw Object.assign(new Error('workspace not found'), { status: 404 });
  const project = store.getProject(row.project_id);
  if (!project || project.kind === 'rhsi') throw Object.assign(new Error('project not found'), { status: 404 });
  const target = String(targetBranch || '').trim();
  if (!target) throw Object.assign(new Error('Please select a target branch to publish to'), { status: 400 });
  const workspaceBranch = projectLayout.conversationWorkspaceBranch({ id: conversationId });
  if (target === workspaceBranch) throw Object.assign(new Error('Target branch cannot be the workspace branch'), { status: 400 });
  const missing = missingChainsForWorkspace(conversationId);
  if (missing.length) {
    throw Object.assign(new Error(`Merge all chains into the workspace before publishing: ${missing.map(item => item.chainBranch).join(', ')}`), { status: 409 });
  }
  const conversation = { id: row.id, title: row.title || '', projectId: row.project_id };
  const info = worktrees.ensureWorkspaceReady(project, conversation, store.listProjects());
  const sourceHead = info?.path ? gitOps.revParse(info.path, 'HEAD') : '';
  const request = store.createRequest({
    projectId: project.id,
    workspaceId: conversationId,
    requestType: 'workspace_publish',
    sourceId: conversationId,
    sourceBranch: workspaceBranch,
    sourceHead,
    targetBranch: target,
    title: `Publish workspace to ${target}`,
    payload: { targetBranch: target, sourceHead },
  });
  if (request) publishGoalsForWorkspace(conversationId);
  scheduleHeartbeat(20);
  return request;
}

function dispatchRequest(request) {
  const cid = String(request.workspaceId || '').trim();
  const row = store.getConversationRow(cid);
  if (!row) throw new Error('workspace not found');
  const project = store.getProject(row.project_id);
  if (!project || project.kind === 'rhsi') throw new Error('project not found');
  const conversation = { id: row.id, title: row.title || '', projectId: row.project_id };
  const root = ensureMainChain(project, conversation);
  if (!root) throw new Error('Main Chain is unavailable');
  const payload = request.payload && typeof request.payload === 'object' ? request.payload : {};
  const ctx = projectContext(cid, payload);
  const vars = { ...baseVars(ctx) };
  const meta = {
    mainChainRequestId: request.id,
    mainChainJob: request.requestType,
    mainChainJobKey: `${request.requestType}:${request.sourceId || payload.targetBranch || ''}`,
    mainChainJobPayload: payload,
    workspaceMain: true,
    workspaceId: cid,
    featurePrompt: request.requestType,
  };
  let input = '';
  if (request.requestType === 'workspace_init') {
    input = featurePrompts.renderFeaturePrompt('workspace_init', vars);
    meta.title = 'Initialize Workspace';
  } else if (request.requestType === 'merge_chain') {
    const chain = payload.chainId ? store.getBlock(payload.chainId) : null;
    const chainMeta = chain?.inputMeta || {};
    vars.chainId = payload.chainId || chain?.id || request.sourceId || '';
    vars.chainTitle = payload.chainTitle || chainMeta.title || chainMeta.agentName || vars.chainId;
    vars.chainBranch = payload.chainBranch || chainBranchOf(cid, chain) || request.sourceBranch || '';
    vars.workspaceBranch = payload.targetBranch || request.targetBranch || vars.workspaceBranch;
    input = featurePrompts.renderFeaturePrompt('chain_merge', vars);
    meta.title = `Integrate chain ${vars.chainBranch || vars.chainId}`;
  } else if (request.requestType === 'workspace_publish') {
    vars.targetBranch = payload.targetBranch || request.targetBranch || ctx.mainBranch;
    input = featurePrompts.renderFeaturePrompt('workspace_publish', vars);
    meta.title = `Publish workspace to ${vars.targetBranch}`;
    meta.workspaceDirs = [vars.projectWorkspace].filter(Boolean);
  } else if (request.requestType === 'requirement_workspace_merge') {
    const chains = Array.isArray(payload.chains) ? payload.chains : [];
    vars.workspaceBranch = payload.workspaceBranch || request.targetBranch || vars.workspaceBranch;
    vars.requirementId = String(payload.requirementId || request.sourceId || '').trim();
    const raw = vars.requirementId ? store.getRawRequirement(vars.requirementId) : null;
    vars.requirementName = String(payload.requirementName || raw?.name || vars.requirementId).trim();
    vars.requirementTitle = String(raw?.input || payload.requirementTitle || vars.requirementId || '').replace(/\s+/g, ' ').trim().slice(0, 240);
    vars.chains = chains.map(item => `- ${item.branch} @ ${item.worktreePath || vars.workspacePath} (chain ${item.chainId || ''})`).join('\n') || '(none)';
    input = featurePrompts.renderFeaturePrompt('requirement_workspace_merge', vars);
    meta.title = `Merge requirement ${vars.requirementName || vars.requirementId} into workspace`;
    // The Main Chain must enter each chain worktree to sync the workspace
    // branch into it before merging the chain branch back, so those worktree
    // directories must be inside the shell/write sandbox roots for this task.
    const chainWorktreeDirs = chains.map(item => String(item.worktreePath || '').trim()).filter(Boolean);
    meta.workspaceDirs = [...new Set([vars.workspacePath, ...chainWorktreeDirs].filter(Boolean))];
  } else if (request.requestType === 'requirement_main_merge') {
    const branches = Array.isArray(payload.branches) ? payload.branches : [];
    vars.targetBranch = payload.targetBranch || request.targetBranch || ctx.mainBranch;
    vars.requirementId = String(payload.requirementId || '').trim();
    const raw = vars.requirementId ? store.getRawRequirement(vars.requirementId) : null;
    vars.requirementName = String(payload.requirementName || raw?.name || vars.requirementId).trim();
    vars.requirementTitle = String(raw?.input || payload.requirementTitle || vars.requirementId || '').replace(/\s+/g, ' ').trim().slice(0, 240);
    vars.sourceBranches = branches.map(item => (
      `- ${item.branch} @ ${item.workspacePath || ''}${item.head ? ` (${String(item.head).slice(0, 12)})` : ''}`
    )).join('\n') || '(none)';
    input = featurePrompts.renderFeaturePrompt('requirement_main_merge', vars);
    meta.title = `Merge requirement ${vars.requirementName || vars.requirementId} into ${vars.targetBranch}`;
    meta.workspaceDirs = [vars.projectWorkspace].filter(Boolean);
  } else if (request.requestType === 'workspace_main_sync') {
    vars.targetBranch = payload.targetBranch || request.targetBranch || ctx.mainBranch;
    vars.targetHead = String(payload.targetHead || request.sourceHead || '').trim();
    input = featurePrompts.renderFeaturePrompt('workspace_main_sync', vars);
    meta.title = `Sync ${vars.targetBranch} into workspace`;
    meta.workspaceDirs = [vars.workspacePath].filter(Boolean);
  } else if (request.requestType === 'requirement_merge') {
    const branches = Array.isArray(payload.branches) ? payload.branches : [];
    vars.targetBranch = payload.targetBranch || request.targetBranch || ctx.mainBranch;
    vars.requirementId = String(payload.requirementId || request.sourceId || '').trim();
    const raw = vars.requirementId ? store.getRawRequirement(vars.requirementId) : null;
    vars.requirementTitle = String(raw?.input || vars.requirementId || '').replace(/\s+/g, ' ').trim().slice(0, 240);
    vars.sourceBranches = branches.map(item => `- ${item.branch} (${String(item.head || '').slice(0, 12)})`).join('\n') || '(none)';
    input = featurePrompts.renderFeaturePrompt('requirement_merge', vars);
    meta.title = `Merge requirement ${vars.requirementId} into ${vars.targetBranch}`;
    meta.workspaceDirs = [vars.projectWorkspace].filter(Boolean);
  } else {
    throw new Error(`unsupported Main Chain request type: ${request.requestType}`);
  }
  const submit = require('./engine/submit');
  const block = submit.submitBlock({
    conversationId: cid,
    parentBlockId: root.id,
    input,
    agentId: 'orch',
    sender: { kind: 'system', name: 'Main Chain' },
    inputMeta: meta,
  });
  if (!block) throw new Error('Main Chain task was not created');
  store.updateRequest(request.id, {
    status: 'dispatched',
    taskBlockId: block.id,
    startedAt: Date.now(),
    error: '',
  });
  if (request.requestType === 'requirement_workspace_merge' && payload.contributionId) {
    try {
      store.updateRequirementMergeWorkspace(payload.contributionId, {
        status: 'running',
        requestId: request.id,
        taskBlockId: block.id,
        startedAt: Date.now(),
      });
    } catch (_) {}
  }
  if (request.requestType === 'workspace_main_sync' && payload.contributionId) {
    try {
      store.updateRequirementMergeWorkspace(payload.contributionId, {
        syncStatus: 'running',
        syncRequestId: request.id,
        syncTaskBlockId: block.id,
      });
    } catch (_) {}
  }
  publishGoalsForWorkspace(cid);
  try { events.scheduleProjects(); } catch (_) {}
  const nextRoot = store.getBlock(root.id);
  if (nextRoot) {
    const rootMeta = { ...(nextRoot.inputMeta || {}) };
    rootMeta.lastJob = { type: request.requestType, key: meta.mainChainJobKey, blockId: block.id, at: Date.now() };
    store.updateBlock(root.id, { inputMeta: rootMeta });
  }
  return block;
}

function finalizeMainChainTask(block) {
  if (!block || block.kind !== 'task') return null;
  const jobType = String(block.inputMeta?.mainChainJob || '').trim();
  if (!jobType) return null;
  const cid = block.conversationId;
  const root = cid ? mainChainBlock(cid) : null;
  const requestId = String(block.inputMeta?.mainChainRequestId || '').trim();
  const request = requestId ? store.getRequest(requestId) : null;
  if (request && ['done', 'error', 'cancelled'].includes(request.status)) return null;
  const rootMeta = root ? { ...(root.inputMeta || {}) } : {};
  const result = {
    type: jobType,
    status: block.status,
    blockId: block.id,
    at: Date.now(),
    error: block.error || '',
  };
  if (block.status === 'done') {
    if (jobType === 'workspace_init') rootMeta.workspaceInitializedAt = Date.now();
    if (jobType === 'merge_chain') {
      const payload = block.inputMeta?.mainChainJobPayload || {};
      const chain = payload.chainId ? store.getBlock(payload.chainId) : null;
      const row = cid ? store.getConversationRow(cid) : null;
      const project = row ? store.getProject(row.project_id) : null;
      const info = row && project
        ? worktrees.ensureWorkspaceReady(project, { id: row.id, title: row.title || '', projectId: row.project_id }, store.listProjects())
        : null;
      const targetBranch = String(payload.targetBranch || '').trim();
      const wsHead = info?.path
        ? ((targetBranch && gitOps.revParse(info.path, `refs/heads/${targetBranch}`)) || gitOps.revParse(info.path, 'HEAD'))
        : '';
      const tip = info?.path && payload.chainBranch ? gitOps.revParse(info.path, `refs/heads/${payload.chainBranch}`) : '';
      const merged = !!(info?.path && wsHead && tip && gitOps.isAncestor(info.path, tip, wsHead));
      if (!merged) {
        result.status = 'error';
        result.error = `Goal branch ${payload.chainBranch || ''} is not merged into ${payload.targetBranch || 'the target branch'}`;
      } else if (chain) {
        const meta = { ...(chain.inputMeta || {}) };
        meta.mergedIntoWorkspace = { branch: payload.targetBranch || info.branch || '', head: wsHead, at: Date.now(), blockId: block.id };
        store.updateBlock(chain.id, { inputMeta: meta });
        const fresh = store.getBlock(chain.id);
        if (fresh) { try { events.publish({ type: 'block', block: fresh }); } catch (_) {} }
        const nextRoot = store.getBlock(root.id);
        const nm = { ...(nextRoot?.inputMeta || {}) };
        const mergedMap = { ...(nm.mergedChains || {}), [chain.id]: wsHead };
        nm.mergedChains = mergedMap;
        rootMeta.mergedChains = mergedMap;
      }
    }
    if (jobType === 'workspace_publish') {
      const payload = block.inputMeta?.mainChainJobPayload || {};
      const targetBranch = String(payload.targetBranch || request?.targetBranch || '').trim();
      const sourceHead = String(request?.sourceHead || payload.sourceHead || '').trim();
      const row = cid ? store.getConversationRow(cid) : null;
      const project = row ? store.getProject(row.project_id) : null;
      const mainPath = project ? projectLayout.workspaceDirFor(project) : '';
      const targetHead = mainPath && targetBranch ? gitOps.revParse(mainPath, `refs/heads/${targetBranch}`) : '';
      const verified = !!(mainPath && sourceHead && targetHead && gitOps.isAncestor(mainPath, sourceHead, targetHead));
      if (!verified) {
        result.status = 'error';
        result.error = `Workspace branch commit ${sourceHead || '(unknown)'} is not merged into ${targetBranch || 'target branch'}`;
      } else {
        rootMeta.lastPublishedBranch = targetBranch;
        rootMeta.lastPublishedAt = Date.now();
      }
    }
    if (jobType === 'requirement_workspace_merge') {
      const payload = block.inputMeta?.mainChainJobPayload || {};
      const chains = Array.isArray(payload.chains) ? payload.chains : [];
      const row = cid ? store.getConversationRow(cid) : null;
      const project = row ? store.getProject(row.project_id) : null;
      const projects = store.listProjects();
      const conversation = row ? { id: row.id, title: row.title || '', name: row.name || '', projectId: row.project_id } : null;
      const info = row && project ? worktrees.ensureWorkspaceReady(project, conversation, projects) : null;
      const wsBranch = String(payload.workspaceBranch || info?.branch || '').trim();
      const wsHead = info?.path
        ? (gitOps.revParse(info.path, wsBranch ? `refs/heads/${wsBranch}` : 'HEAD') || gitOps.revParse(info.path, 'HEAD') || '')
        : '';
      const missing = [];
      for (const item of chains) {
        const branch = String(item?.branch || '').trim();
        if (!branch) continue;
        const tip = info?.path ? gitOps.revParse(info.path, `refs/heads/${branch}`) : '';
        if (!tip || !wsHead || !gitOps.isAncestor(info.path, tip, wsHead)) missing.push(branch);
      }
      if (!info?.path || !wsHead || missing.length) {
        result.status = 'error';
        result.error = `Chain branches were not merged into ${wsBranch || 'workspace branch'}: ${missing.join(', ') || '(workspace branch unavailable)'}`;
      } else {
        for (const item of chains) {
          const chainId = String(item?.chainId || '').trim();
          if (!chainId) continue;
          const chain = store.getBlock(chainId, { compact: true });
          if (!chain) continue;
          const meta = { ...(chain.inputMeta || {}) };
          const worktreeId = String(meta.worktreeId || item.worktreeId || '').trim();
          const branch = String(item.branch || meta.worktreeBranch || '').trim();
          if (worktreeId && project) {
            try { worktrees.removeWorktreeById(project, projects, worktreeId, branch, cid); } catch (_) {}
          }
          const updated = store.updateBlock(chain.id, {
            inputMeta: {
              ...meta,
              chainStatus: 'merged',
              mergedAt: Date.now(),
              mergedIntoWorkspace: { branch: wsBranch, head: wsHead, at: Date.now(), blockId: block.id },
              worktreeCleaned: true,
            },
          });
          if (updated) { try { events.publish({ type: 'block', block: updated }); } catch (_) {} }
        }
        rootMeta.lastPublishedBranch = wsBranch;
        rootMeta.lastPublishedAt = Date.now();
      }
    }
    if (jobType === 'workspace_main_sync') {
      const payload = block.inputMeta?.mainChainJobPayload || {};
      const row = cid ? store.getConversationRow(cid) : null;
      const project = row ? store.getProject(row.project_id) : null;
      const projects = store.listProjects();
      const conversation = row ? { id: row.id, title: row.title || '', name: row.name || '', projectId: row.project_id } : null;
      const info = row && project ? worktrees.ensureWorkspaceReady(project, conversation, projects) : null;
      const wsBranch = String(info?.branch || projectLayout.conversationWorkspaceBranch(conversation || {}) || '').trim();
      const wsHead = info?.path
        ? (gitOps.revParse(info.path, wsBranch ? `refs/heads/${wsBranch}` : 'HEAD') || gitOps.revParse(info.path, 'HEAD') || '')
        : '';
      const targetBranch = String(payload.targetBranch || request?.targetBranch || '').trim();
      const mainPath = project ? projectLayout.workspaceDirFor(project) : '';
      const targetHead = String(payload.targetHead || '').trim()
        || (mainPath && targetBranch ? gitOps.revParse(mainPath, `refs/heads/${targetBranch}`) : '');
      const synced = !!(info?.path && wsHead && targetHead && gitOps.isAncestor(info.path, targetHead, wsHead));
      if (!synced) {
        result.status = 'error';
        result.error = `Workspace branch ${wsBranch || ''} is not synced with ${targetBranch || 'main'}: missing ${targetHead || '(unknown)'}`;
      } else {
        rootMeta.lastSyncedBranch = targetBranch;
        rootMeta.lastSyncedAt = Date.now();
      }
    }
    if (jobType === 'requirement_merge' || jobType === 'requirement_main_merge') {
      const payload = block.inputMeta?.mainChainJobPayload || {};
      const branches = Array.isArray(payload.branches) ? payload.branches : [];
      const targetBranch = String(payload.targetBranch || request?.targetBranch || '').trim();
      const row = cid ? store.getConversationRow(cid) : null;
      const project = row ? store.getProject(row.project_id) : null;
      const mainPath = project ? projectLayout.workspaceDirFor(project) : '';
      const targetHead = mainPath && targetBranch ? gitOps.revParse(mainPath, `refs/heads/${targetBranch}`) : '';
      const missing = branches.filter(item => {
        if (!item?.branch) return true;
        const head = String(item.head || '').trim();
        return !(mainPath && targetHead && head && gitOps.isAncestor(mainPath, head, targetHead));
      });
      if (missing.length) {
        result.status = 'error';
        result.error = `Requirement branches were not merged into ${targetBranch || 'main'}: ${missing.map(item => item.branch || '(unknown)').join(', ')}`;
      } else {
        rootMeta.lastPublishedBranch = targetBranch;
        rootMeta.lastPublishedAt = Date.now();
      }
    }
  }
  const jobPayload = block.inputMeta?.mainChainJobPayload || {};
  if (jobType === 'requirement_workspace_merge') {
    const contributionId = String(jobPayload.contributionId || '').trim();
    if (contributionId) {
      const done = block.status === 'done' && result.status === 'done';
      try {
        store.completeRequirementMergeWorkspace(contributionId, {
          status: done ? 'done' : 'error',
          error: done ? '' : String(result.error || block.error || 'Workspace chain merge failed'),
        });
      } catch (error) {
        console.error('requirement workspace contribution finalize failed:', error?.message || error);
      }
    }
  }
  if (jobType === 'workspace_main_sync') {
    const contributionId = String(jobPayload.contributionId || '').trim();
    if (contributionId) {
      const done = block.status === 'done' && result.status === 'done';
      try {
        store.updateRequirementMergeWorkspace(contributionId, {
          syncStatus: done ? 'done' : 'error',
          syncError: done ? '' : String(result.error || block.error || 'Workspace sync failed'),
          syncedAt: done ? Date.now() : null,
        });
      } catch (error) {
        console.error('requirement workspace sync finalize failed:', error?.message || error);
      }
    }
  }
  if (root) {
    rootMeta.lastJobResult = result;
    try { store.updateBlock(root.id, { inputMeta: rootMeta }); } catch (_) {}
  }
  if (request) {
    const requestStatus = block.status === 'done' && result.status === 'done'
      ? 'done'
      : (block.status === 'cancelled' ? 'cancelled' : 'error');
    store.updateRequest(request.id, {
      status: requestStatus,
      result: String(block.result || '').slice(0, 4000),
      error: requestStatus === 'done' ? '' : String(result.error || block.error || ''),
      endedAt: Date.now(),
    });
    publishGoalsForWorkspace(cid);
  }
  return result;
}

// Heartbeat scan for one workspace: reconcile finished dispatched requests,
// then dispatch the next pending request as a Main Chain task.
function pump(conversationId) {
  const cid = String(conversationId || '').trim();
  if (!cid || pumping.has(cid)) return;
  pumping.add(cid);
  try {
    const dispatched = store.listRequests(cid, { status: 'dispatched', limit: 200 });
    for (const request of dispatched) {
      const task = request.taskBlockId ? store.getBlock(request.taskBlockId, { compact: true }) : null;
      if (!task) {
        store.updateRequest(request.id, { status: 'pending', taskBlockId: '', startedAt: null });
        continue;
      }
      if (!['done', 'error', 'cancelled'].includes(task.status)) return;
      finalizeMainChainTask(task);
    }
    if (activeMainTask(cid)) return;
    const pending = store.listRequests(cid, { status: 'pending', limit: 50 });
    let next = null;
    for (const request of pending) {
      if (request.requestType === 'merge_chain') {
        const state = inspectMergeRequest(request);
        if (!state.needed) {
          store.updateRequest(request.id, {
            status: 'skipped',
            result: state.reason || 'No unmerged changes',
            error: '',
            endedAt: Date.now(),
          });
          publishGoalsForWorkspace(cid);
          continue;
        }
        const payload = { ...(request.payload || {}), chainHead: state.chainHead, workspaceHead: state.workspaceHead };
        const refreshed = store.updateRequest(request.id, { payload });
        next = refreshed || request;
        break;
      }
      next = request;
      break;
    }
    if (!next) return;
    if ((next.requestType === 'workspace_publish' || next.requestType === 'requirement_merge' || next.requestType === 'requirement_main_merge')
      && projectPublishBusy(next.projectId, cid)) return;
    try {
      dispatchRequest(next);
    } catch (error) {
      const message = String(error?.message || error);
      store.updateRequest(next.id, { status: 'error', error: message, endedAt: Date.now() });
      console.error(`main chain request failed to start for ${cid}:`, message);
    }
  } catch (error) {
    console.error(`main chain heartbeat failed for ${cid}:`, error?.message || error);
  } finally {
    pumping.delete(cid);
  }
}

function heartbeatTick() {
  if (heartbeatRunning) return;
  heartbeatRunning = true;
  try {
    heartbeatBackfilled = true;
    // Advance the exclusive Pull Request pipeline: queue one requirement merge
    // at a time, notify all contributing workspaces at once for chain merges,
    // then run the exclusive main merge and finally sync main to every
    // workspace.
    try { require('./requirement-merge-controller').tick(); } catch (error) {
      console.error('requirement merge controller failed:', error?.message || error);
    }
    for (const { conversation } of allNormalWorkspaces()) {
      pump(conversation.id);
    }
  } catch (error) {
    console.error('main chain heartbeat failed:', error?.message || error);
  } finally {
    heartbeatRunning = false;
  }
}

function scheduleHeartbeat(delay = 100) {
  if (heartbeatSoonTimer) return;
  heartbeatSoonTimer = setTimeout(() => {
    heartbeatSoonTimer = null;
    heartbeatTick();
  }, Math.max(0, Number(delay) || 0));
  try { heartbeatSoonTimer.unref?.(); } catch (_) {}
}

function startHeartbeat() {
  if (heartbeatTimer) return;
  heartbeatTimer = setInterval(heartbeatTick, HEARTBEAT_INTERVAL_MS);
  try { heartbeatTimer.unref?.(); } catch (_) {}
  scheduleHeartbeat(200);
}

function stopHeartbeat() {
  if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
  if (heartbeatSoonTimer) { clearTimeout(heartbeatSoonTimer); heartbeatSoonTimer = null; }
}

function onTaskTerminal(block) {
  if (!block || block.kind !== 'task') return;
  const jobType = String(block.inputMeta?.mainChainJob || '').trim();
  if (jobType) {
    try { finalizeMainChainTask(block); } catch (error) {
      console.error(`main chain task finalize failed for ${block.id}:`, error?.message || error);
    }
    setImmediate(() => pump(block.conversationId));
    scheduleHeartbeat(180);
    return;
  }
  // Work chains finish and leave their worktrees in place; they are merged
  // back into the workspace only when the whole requirement Pull Request runs.
  try { require('./chain-dispatcher').finishChainForTask(block); } catch (error) {
    console.error('chain finish marking failed:', error?.message || error);
  }
  scheduleHeartbeat(200);
}

function ensureAll() {
  let created = 0;
  for (const project of store.listProjects()) {
    if (project.kind === 'rhsi') continue;
    for (const conv of store.listConversations(project.id)) {
      try {
        const had = !!mainChainBlock(conv.id);
        ensureMainChain(project, conv);
        if (!had) created += 1;
      } catch (error) {
        console.error(`main chain ensure failed for ${project.id}/${conv.id}:`, error?.message || error);
      }
    }
  }
  return created;
}

module.exports = {
  HEARTBEAT_INTERVAL_MS,
  ensureMainChain,
  ensureAll,
  mainChainBlock,
  isMainChainBlock,
  checkAndQueueMerges,
  missingChainsForWorkspace,
  triggerWorkspaceInit,
  triggerChainMerge,
  triggerWorkspacePublish,
  onTaskTerminal,
  pump,
  heartbeatTick,
  scheduleHeartbeat,
  startHeartbeat,
  stopHeartbeat,
};
