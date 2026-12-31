'use strict';

// Workspace Main Chain and prompt-driven integration queue.
//
// Every workspace owns one automatic system Agent root ("Main Chain") that
// uses the workspace clone itself (branch yah/ws/<conversationId>). It never
// claims goals and is excluded from chain counts / heartbeat scheduling. The
// coordinator below activates it once per queued job and delivers the job as a
// rendered feature prompt from settings.featurePrompts (with {{variables}})
// instead of executing fixed merge/init logic itself.

const fs = require('node:fs');
const store = require('./store');
const projectLayout = require('./project-layout');
const worktrees = require('./worktrees');
const gitOps = require('./git-ops');
const featurePrompts = require('./feature-prompts');
const events = require('./engine/events');

const queues = new Map();
let pumping = new Set();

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

function queueFor(conversationId) {
  if (!queues.has(conversationId)) queues.set(conversationId, []);
  return queues.get(conversationId);
}

function jobKeyOf(job) {
  const p = job.payload || {};
  return `${job.type}:${p.chainId || p.targetBranch || ''}`;
}

function hasQueuedOrActive(conversationId, type, payload = {}) {
  const key = `${type}:${payload.chainId || payload.targetBranch || ''}`;
  const queued = queueFor(conversationId).some(job => jobKeyOf(job) === key);
  if (queued) return true;
  const root = mainChainBlock(conversationId);
  if (!root) return false;
  const rows = store.listBlocks(conversationId, { compact: true });
  return rows.some(block => block && block.kind === 'task' && block.inputMeta?.mainChainJobKey === key
    && !['done', 'error', 'cancelled'].includes(block.status));
}

function projectContext(conversationId, extra = {}) {
  const row = store.getConversationRow(conversationId);
  if (!row) throw Object.assign(new Error('workspace not found'), { status: 404 });
  const project = store.getProject(row.project_id);
  if (!project) throw Object.assign(new Error('project not found'), { status: 404 });
  const projects = store.listProjects();
  const conversation = { id: row.id, title: row.title || '', projectId: row.project_id };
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

function enqueue(conversationId, type, payload = {}, options = {}) {
  const cid = String(conversationId || '').trim();
  if (!cid) return null;
  if (!options.allowDuplicate && hasQueuedOrActive(cid, type, payload)) return null;
  const job = { type, payload: { ...(payload || {}) }, queuedAt: Date.now(), key: `${type}:${payload.chainId || payload.targetBranch || ''}` };
  queueFor(cid).push(job);
  setImmediate(() => pump(cid));
  return job;
}

function pump(conversationId) {
  const cid = String(conversationId || '').trim();
  if (!cid || pumping.has(cid)) return;
  const queue = queueFor(cid);
  if (!queue.length) return;
  if (activeMainTask(cid)) return;
  pumping.add(cid);
  try {
    const row = store.getConversationRow(cid);
    if (!row) { queues.delete(cid); return; }
    const project = store.getProject(row.project_id);
    if (!project || project.kind === 'rhsi') { queues.delete(cid); return; }
    const conversation = { id: row.id, title: row.title || '', projectId: row.project_id };
    const root = ensureMainChain(project, conversation);
    if (!root) return;
    const job = queue.shift();
    const ctx = projectContext(cid, job.payload);
    const vars = { ...baseVars(ctx) };
    let input = '';
    const meta = {
      mainChainJob: job.type,
      mainChainJobKey: job.key,
      mainChainJobPayload: job.payload,
      workspaceMain: true,
      workspaceId: cid,
      featurePrompt: job.type,
    };
    if (job.type === 'workspace_init') {
      input = featurePrompts.renderFeaturePrompt('workspace_init', vars);
      meta.title = 'Initialize Workspace';
    } else if (job.type === 'merge_chain') {
      const chain = store.getBlock(job.payload.chainId);
      const chainMeta = chain?.inputMeta || {};
      vars.chainId = chain?.id || job.payload.chainId || '';
      vars.chainTitle = chainMeta.title || chainMeta.question || job.payload.chainTitle || vars.chainId;
      vars.chainBranch = job.payload.chainBranch || chainMeta.worktreeBranch
        || (chainMeta.worktreeId ? worktrees.chainBranchFor(cid, chainMeta.worktreeId) : '');
      input = featurePrompts.renderFeaturePrompt('chain_merge', vars);
      meta.title = `Integrate chain ${vars.chainBranch || vars.chainId}`;
    } else if (job.type === 'workspace_publish') {
      vars.targetBranch = job.payload.targetBranch || ctx.mainBranch;
      input = featurePrompts.renderFeaturePrompt('workspace_publish', vars);
      meta.title = `Publish workspace to ${vars.targetBranch}`;
      // Publish prompts may operate on the main project checkout as well as
      // the workspace clone, so allow both directories for this task.
      meta.workspaceDirs = [vars.projectWorkspace].filter(Boolean);
    } else {
      return;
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
    if (block) {
      try { events.scheduleProjects(); } catch (_) {}
      const nextRoot = store.getBlock(root.id);
      if (nextRoot) {
        const rootMeta = { ...(nextRoot.inputMeta || {}) };
        rootMeta.lastJob = { type: job.type, key: job.key, blockId: block.id, at: Date.now() };
        store.updateBlock(root.id, { inputMeta: rootMeta });
      }
    } else {
      queue.unshift(job);
    }
  } catch (error) {
    console.error(`main chain job failed to start for ${cid}:`, error?.message || error);
  } finally {
    pumping.delete(cid);
  }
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
  for (const root of workspaceChainBlocks(conversationId)) {
    if (root.inputMeta?.mergedIntoWorkspace?.head === wsHead) continue;
    const meta = root.inputMeta || {};
    const branch = meta.worktreeBranch
      || (meta.worktreeId ? worktrees.chainBranchFor(conv.id, meta.worktreeId) : '');
    if (!branch) continue;
    const tip = gitOps.revParse(wsPath, `refs/heads/${branch}`) || '';
    if (!tip) continue;
    if (gitOps.isAncestor(wsPath, tip, wsHead)) continue;
    missing.push({ chainId: root.id, chainBranch: branch, chainTitle: meta.title || meta.agentName || root.id });
  }
  return missing;
}

function checkAndQueueMerges(conversationId) {
  const cid = String(conversationId || '').trim();
  if (!cid) return 0;
  const row = store.getConversationRow(cid);
  if (!row) return 0;
  const project = store.getProject(row.project_id);
  if (!project || project.kind === 'rhsi') return 0;
  const blocks = store.listBlocks(cid, { includeCompacted: true, compact: true });
  const missing = missingChainsForWorkspace(cid);
  let queued = 0;
  for (const item of missing) {
    if (chainHasActiveTasks(cid, item.chainId, blocks)) continue;
    const job = enqueue(cid, 'merge_chain', item);
    if (job) queued += 1;
  }
  return queued;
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
    if (root?.inputMeta?.workspaceInitializedAt && !options.force) return root;
  }
  const job = enqueue(conversationId, 'workspace_init', {}, { allowDuplicate: true });
  return job;
}

function triggerChainMerge(conversationId, chainId, options = {}) {
  const chain = store.getBlock(chainId);
  if (!chain || chain.conversationId !== conversationId) throw Object.assign(new Error('chain block not found'), { status: 404 });
  if (isMainChainBlock(chain)) throw Object.assign(new Error('Main Chain cannot be merged into itself'), { status: 400 });
  if (!options.force) {
    const missing = missingChainsForWorkspace(conversationId).find(item => item.chainId === chainId);
    if (!missing) return null;
  }
  const meta = chain.inputMeta || {};
  const chainBranch = meta.worktreeBranch
    || (meta.worktreeId ? worktrees.chainBranchFor(conversationId, meta.worktreeId) : '');
  if (!chainBranch) throw Object.assign(new Error('chain branch not found'), { status: 400 });
  return enqueue(conversationId, 'merge_chain', {
    chainId,
    chainBranch,
    chainTitle: meta.title || meta.agentName || chainId,
  });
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
  return enqueue(conversationId, 'workspace_publish', { targetBranch: target }, { allowDuplicate: true });
}

function onTaskTerminal(block) {
  if (!block || block.kind !== 'task') return;
  const jobType = String(block.inputMeta?.mainChainJob || '').trim();
  if (jobType) {
    const cid = block.conversationId;
    const root = cid ? mainChainBlock(cid) : null;
    if (root) {
      const rootMeta = { ...(root.inputMeta || {}) };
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
          const info = row && project ? worktrees.ensureWorkspaceReady(project, { id: row.id, title: row.title || '', projectId: row.project_id }, store.listProjects()) : null;
          const wsHead = info?.path ? gitOps.revParse(info.path, 'HEAD') : '';
          const tip = info?.path && payload.chainBranch ? gitOps.revParse(info.path, `refs/heads/${payload.chainBranch}`) : '';
          const merged = !!(info?.path && wsHead && tip && gitOps.isAncestor(info.path, tip, wsHead));
          if (!merged) {
            result.status = 'error';
            result.error = `Chain branch ${payload.chainBranch || ''} is not merged into the workspace branch`;
          } else if (chain) {
            const meta = { ...(chain.inputMeta || {}) };
            meta.mergedIntoWorkspace = { branch: info.branch || '', head: wsHead, at: Date.now(), blockId: block.id };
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
          rootMeta.lastPublishedBranch = payload.targetBranch || '';
          rootMeta.lastPublishedAt = Date.now();
        }
      }
      rootMeta.lastJobResult = result;
      try { store.updateBlock(root.id, { inputMeta: rootMeta }); } catch (_) {}
    }
    setImmediate(() => pump(cid));
    return;
  }
  // A normal work-chain task finished: when the chain has no more active
  // tasks and its branch has unmerged commits, queue a chain -> workspace
  // integration prompt for the Main Chain.
  try { checkAndQueueMerges(block.conversationId); } catch (error) {
    console.error('integration check failed:', error?.message || error);
  }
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
};
