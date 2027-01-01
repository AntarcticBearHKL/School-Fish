'use strict';

// Block submission and special prompt-only nodes (compact).
// Every conversation starts with an Agent root block; task Blocks are children
// of that Agent node (or children further down a chain). Submitting a Block
// only persists it; it starts immediately when its parent dependency is ready
// and otherwise stays queued until a terminal callback wakes it.
const store = require('../store');
const agents = require('../agents');
const agentScope = require('../agent-scope');
const worktrees = require('../worktrees');
const events = require('./events');
const lifecycle = require('./lifecycle');
const names = require('../names');

// Resolve an Agent inside a project: 'worker' / 'orch' (or a full agent key
// such as 'prj_x.worker') always maps to the owning project's own Agent. When
// there is no project context (legacy/system callers) fall back to the System
// Agent role.
function resolveAgentForProject(projectId, requested, fallbackRole = 'worker') {
  const parsed = agentScope.parseAgentKey(requested);
  const role = parsed?.role || agentScope.normalizeRole(requested, fallbackRole);
  const pid = String(projectId || '').trim();
  if (pid) {
    const projectAgent = agents.getProjectAgent(pid, role);
    if (projectAgent) return projectAgent;
  }
  return agents.getAgent(role) || agents.getAgent(fallbackRole) || agents.getAgent('worker');
}

function createAgentBlock(conversationId, agentId) {
  const convRow = store.getConversationRow(conversationId);
  const agent = resolveAgentForProject(convRow?.project_id || '', agentId, 'worker');
  const config = agents.resolveAgent(agent.id);
  const ts = Date.now();
  let worktreeMeta = {};
  const project = convRow ? store.getProject(convRow.project_id) : null;
  const chainName = names.uniqueChainName(convRow.project_id);
  if (project) {
    try {
      worktreeMeta = worktrees.createAgentWorktree(project, store.listProjects(), { conversationId: convRow.id, chainName });
    } catch (error) {
      console.error(`agent worktree creation failed for ${agent.id}:`, error?.message || error);
    }
  }
  return store.createBlock({
    conversationId,
    parentBlockId: null,
    kind: 'agent',
    input: '',
    skills: config.skills,
    tools: config.tools,
    sender: { kind: 'agent', name: agent.name },
    inputMeta: { agentId: agent.role, agentKey: agent.id, agentName: agent.name, chainName, ...worktreeMeta },
    status: 'done',
    startedAt: ts,
    endedAt: ts,
  });
}

function ensureAgentBlock(conversationId, agentId) {
  const existing = store.getAgentBlock(conversationId);
  if (existing) return existing;
  const created = createAgentBlock(conversationId, agentId || 'worker');
  for (const block of store.listBlocks(conversationId, { compact: true })) {
    // Never reparent other Agent roots (especially the workspace Main Chain)
    // under a newly created work-chain Agent. Only legacy top-level work
    // blocks belong under the Agent root.
    if (block.id === created.id || block.parentBlockId || block.kind === 'agent') continue;
    store.updateBlock(block.id, { parentBlockId: created.id });
  }
  return store.getBlock(created.id);
}

function resolveBlockConfig(input = {}, contextAgentId = 'worker', projectId = '') {
  const explicitAgentId = input.agentId || input.agent || null;
  const agent = resolveAgentForProject(projectId, explicitAgentId || contextAgentId, 'worker');
  const base = agents.resolveAgent(agent.id);
  // Explicit skill lists (used by tests / low-level API) keep their old
  // meaning only when no agent is named. Otherwise the agent's full prompt
  // list — required prompts plus every extra prompt — is frozen into the Block.
  const useExplicitSkills = !explicitAgentId && Array.isArray(input.skills) && input.skills.length > 0;
  const skills = store.validateSkillRefs(useExplicitSkills ? input.skills : base.skills);
  // Built-in tools are global for every Agent; resolveAgent also appends the
  // Agent's own custom Python tools. Explicit input.tools stays an override.
  const tools = Array.isArray(input.tools)
    ? input.tools.map(String)
    : base.tools.map(String);
  return { agentId: agent.role, agentKey: agent.id, agentName: agent.name, skills, tools };
}

// Creating a canvas creates an empty conversation: no Agent root, node or
// worktree exists until the first requirement is actually published. When an
// explicit agentId is passed (for example dropping an Agent onto an empty
// canvas), that Agent root is created immediately.
function createTask(projectId, options = {}) {
  const project = store.getProject(String(projectId || '').trim());
  if (!project) throw Object.assign(new Error('project not found'), { status: 404 });
  const requestedAgentId = typeof options === 'string' ? options : (options?.agentId || '');
  const conv = store.createConversation(project.id, '');
  let workspaceInfo = null;
  if (project.kind !== 'rhsi') {
    try {
      workspaceInfo = worktrees.ensureWorkspaceReady(project, conv, store.listProjects());
    } catch (error) {
      console.error(`workspace creation failed for ${project.id}/${conv.id}:`, error?.message || error);
    }
  }
  if (project.kind !== 'rhsi') {
    try {
      const mainChain = require('../main-chain');
      mainChain.ensureMainChain(project, conv, workspaceInfo);
      mainChain.triggerWorkspaceInit(conv.id);
    } catch (error) {
      console.error(`main chain initialization failed for ${project.id}/${conv.id}:`, error?.message || error);
    }
  }
  let agentBlock = null;
  if (requestedAgentId) {
    const agent = resolveAgentForProject(project.id, requestedAgentId, 'worker');
    agentBlock = createAgentBlock(conv.id, agent.id);
  }
  const conversation = store.getConversation(conv.id);
  events.scheduleProjects();
  return { conversation, agentBlock };
}

// Add another Agent node to an existing conversation canvas (drag an Agent
// from the sidebar into the current canvas). The new Agent is a top-level node
// beside existing Agent roots; it never creates a new conversation/canvas.
function addAgentNode(conversationId, agentId = 'worker') {
  const convId = String(conversationId || '').trim();
  const conv = store.getConversation(convId);
  if (!conv) throw Object.assign(new Error('conversation not found'), { status: 404 });
  const agent = resolveAgentForProject(conv.projectId, agentId, 'worker');
  const block = createAgentBlock(conv.id, agent.id);
  events.publish({ type: 'block', block });
  events.scheduleProjects();
  return { block, conversation: store.getConversation(conv.id), projects: store.listProjects() };
}

function createCompactBlock(input = {}) {
  const conversationId = String(input.conversationId || '').trim();
  const conv = store.getConversation(conversationId);
  if (!conv) throw Object.assign(new Error('conversation not found'), { status: 404 });
  const parentBlockId = String(input.parentBlockId || '').trim();
  if (!parentBlockId) throw Object.assign(new Error('parentBlockId is required'), { status: 400 });
  const parent = store.getBlock(parentBlockId);
  if (!parent || parent.conversationId !== conversationId || parent.compactedInto) {
    throw Object.assign(new Error('parent block not found in conversation'), { status: 400 });
  }
  if (parent.kind === 'agent') throw Object.assign(new Error('agent node cannot be compacted'), { status: 400 });
  const rows = store.normalizeCompactSkills(input.compactSkills || input.skills || input.rows);
  if (!rows.length) throw Object.assign(new Error('compact skills are required'), { status: 400 });
  const ts = Date.now();
  const parentMeta = parent.inputMeta || {};
  const block = store.createBlock({
    conversationId,
    parentBlockId,
    kind: 'compact',
    input: '',
    skills: [],
    tools: [],
    sender: { kind: 'system', name: 'System' },
    compactSkills: rows,
    inputMeta: parentMeta.worktreeId ? { worktreeId: parentMeta.worktreeId, worktreeBranch: parentMeta.worktreeBranch, ...worktrees.mergeTargetMeta(parentMeta) } : {},
    status: 'done',
  });
  store.updateBlock(block.id, { status: 'done', startedAt: ts, endedAt: ts, result: '', process: [], pending: null, compactSkills: rows });
  store.recomputeBlockStats(block.id);
  let archivedBlockIds = [];
  if (Array.isArray(input.sourceBlockIds) && input.sourceBlockIds.length) {
    archivedBlockIds = store.archiveBlocksInto(block.id, input.sourceBlockIds);
  }
  const full = store.getBlock(block.id);
  events.publish({ type: 'block', block: full });
  if (archivedBlockIds.length) {
    events.publish({ type: 'blocks.archived', blockIds: archivedBlockIds, compactId: block.id, conversationId });
  }
  events.scheduleProjects();
  return { block: full, conversation: store.getConversation(conversationId), archivedBlockIds };
}

function submitBlock(input = {}) {
  let conversationId = input.conversationId ? String(input.conversationId) : null;
  let parentBlockId = input.parentBlockId ? String(input.parentBlockId) : null;
  const inputText = String(input.input ?? '').trim();
  if (!inputText) throw Object.assign(new Error('input is required'), { status: 400 });
  let agentBlock = null;
  let projectId = '';
  if (!conversationId) {
    projectId = String(input.projectId || '').trim();
    const project = store.getProject(projectId);
    if (!project) throw Object.assign(new Error('project not found'), { status: 404 });
    if (parentBlockId) throw Object.assign(new Error('parentBlockId requires conversationId'), { status: 400 });
    const created = createTask(projectId, { agentId: 'worker' });
    conversationId = created.conversation.id;
    agentBlock = created.agentBlock;
  } else {
    const conv = store.getConversation(conversationId);
    if (!conv) throw Object.assign(new Error('conversation not found'), { status: 404 });
    const convRow = store.getConversationRow(conversationId);
    projectId = convRow?.project_id || '';
    if (input.inputMeta?.workspaceMain !== true && !input.inputMeta?.mainChainJob) {
      agentBlock = store.getAgentBlock(conversationId) || ensureAgentBlock(conversationId, input.agentId || 'orch');
    }
  }
  if (!parentBlockId && agentBlock) parentBlockId = agentBlock.id;
  // Every new requirement starts with an Orchestrator (orch) node; Worker nodes are
  // only created internally by dispatch_tasks.
  const config = resolveBlockConfig(
    { ...input, agentId: input.agentId || 'orch' },
    agentBlock?.inputMeta?.agentId || 'worker',
    projectId,
  );
  let parentBlock = null;
  if (parentBlockId) {
    parentBlock = store.getBlock(parentBlockId);
    if (!parentBlock || parentBlock.conversationId !== conversationId) {
      throw Object.assign(new Error('parent block not found in conversation'), { status: 400 });
    }
  }
  // Worktree assignment: child chain nodes continue the parent's canvas
  // worktree; only explicit forkWorktree/subagent requests fork a new branch.
  let worktreeMeta = {};
  if (parentBlock && (parentBlock.inputMeta?.workspaceMain === true || parentBlock.inputMeta?.mainChain === true)) {
    worktreeMeta = {
      workspaceId: conversationId,
      workspaceMain: true,
      worktreeBranch: worktrees.workspaceBranchFor({ id: conversationId }),
    };
  } else if (parentBlock) {
    const convRow = store.getConversationRow(conversationId);
    const project = convRow ? store.getProject(convRow.project_id) : null;
    if (project) {
      let parentMeta = parentBlock.inputMeta || {};
      if (!parentMeta.worktreeId) {
        try {
          worktrees.ensureProjectWorktrees(project, store.listProjects());
          parentMeta = store.getBlock(parentBlockId)?.inputMeta || parentMeta;
        } catch (error) {
          console.error('worktree backfill before branch failed:', error?.message || error);
        }
      }
      const fork = input.forkWorktree === true
        || input.forkWorktree === 'true'
        || input.inputMeta?.forkWorktree === true
        || input.inputMeta?.subagent === true;
      try {
        worktreeMeta = worktrees.resolveChildWorktree(project, store.listProjects(), {
          parentMeta,
          fork,
          conversationId,
        });
      } catch (error) {
        console.error('worktree creation for branch failed:', error?.message || error);
      }
    }
  }
  const blockAgent = agents.getAgent(config.agentKey) || null;
  const extraMeta = input.inputMeta && typeof input.inputMeta === 'object' ? input.inputMeta : {};
  // Every user requirement is first stored in the raw-requirement layer. While
  // a goal loop is already active in this conversation it is only added to the
  // raw requirement list (plus a done marker Block for the canvas/requirement
  // rail); the running Orchestrator loop will pick it up on its next round.
  let rawRequirement = null;
  if (extraMeta.requirement === true && projectId) {
    const existingRawId = String(extraMeta.rawRequirementId || '').trim();
    if (existingRawId) {
      const existingRaw = store.getRawRequirement(existingRawId);
      if (existingRaw && existingRaw.projectId === projectId) rawRequirement = existingRaw;
    }
    if (!rawRequirement) {
      rawRequirement = store.createRawRequirement({
        projectId,
        conversationId,
        input: inputText,
        sourceBlockId: '',
      });
    }
    const activeLoop = store.listBlocks(conversationId, { compact: true })
      .some(block => (block.kind === 'task' || block.kind === 'group') && !['done', 'error', 'cancelled'].includes(block.status));
    if (activeLoop) {
      const title = String(extraMeta.title || extraMeta.question || inputText).split(/\r?\n/)[0].trim().slice(0, 80) || 'Raw Requirement';
      const ts = Date.now();
      const marker = store.createBlock({
        conversationId,
        parentBlockId,
        kind: 'task',
        input: inputText,
        skills: [],
        tools: config.tools,
        sender: input.sender || { kind: 'user', name: 'User' },
        status: 'done',
        startedAt: ts,
        endedAt: ts,
        inputMeta: {
          agentId: config.agentId,
          agentKey: config.agentKey || blockAgent?.id || '',
          agentName: blockAgent?.name || config.agentName || config.agentId,
          ...worktrees.mergeTargetMeta(parentBlock?.inputMeta),
          worktreeId: parentBlock?.inputMeta?.worktreeId || '',
          worktreeBranch: parentBlock?.inputMeta?.worktreeBranch || '',
          ...extraMeta,
          requirement: true,
          rawRequirementOnly: true,
          rawRequirementId: rawRequirement.id,
          title,
        },
      });
      const done = store.updateBlock(marker.id, { status: 'done', startedAt: ts, endedAt: ts, result: '' });
      store.updateRawRequirement(rawRequirement.id, { sourceBlockId: done.id });
      events.publish({ type: 'block', block: done });
      events.publish({ type: 'goals', projectId, conversationId });
      events.scheduleProjects();
      return done;
    }
  }
  let queueAfterRequirementId = '';
  if (extraMeta.requirement === true && parentBlock) {
    // Find the requirement root this submission belongs to, then append to
    // the end of that chain's requirement queue (so adding a 3rd while the
    // 2nd is still queued waits for the 2nd, not just the 1st).
    const ancestorChain = store.getChain(parentBlock.id);
    let baseRequirement = null;
    for (let i = ancestorChain.length - 1; i >= 0; i -= 1) {
      if (ancestorChain[i].inputMeta?.requirement === true) {
        baseRequirement = ancestorChain[i];
        break;
      }
    }
    if (baseRequirement) {
      const allBlocks = store.listBlocks(parentBlock.conversationId, { compact: true });
      const queueAfter = new Map();
      for (const item of allBlocks) {
        if (item.kind !== 'task' || item.inputMeta?.requirement !== true) continue;
        const prev = String(item.inputMeta?.queueAfterRequirementId || '').trim();
        if (!prev) continue;
        if (!queueAfter.has(prev)) queueAfter.set(prev, []);
        queueAfter.get(prev).push(item);
      }
      let tail = baseRequirement;
      const seen = new Set([tail.id]);
      while (tail) {
        const next = (queueAfter.get(tail.id) || [])
          .filter(item => !seen.has(item.id))
          .sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0));
        if (!next.length) break;
        tail = next[next.length - 1];
        seen.add(tail.id);
      }
      queueAfterRequirementId = tail.id;
    }
  }
  const taskMeta = {
    agentId: config.agentId,
    agentKey: config.agentKey || blockAgent?.id || '',
    agentName: blockAgent?.name || config.agentName || config.agentId,
    ...worktrees.mergeTargetMeta(parentBlock?.inputMeta),
    ...extraMeta,
    ...(queueAfterRequirementId ? { queueAfterRequirementId } : {}),
    ...(rawRequirement ? { rawRequirementId: rawRequirement.id } : {}),
    ...worktreeMeta,
    ...(input.forkWorktree ? { forkWorktree: true } : {}),
  };
  if (taskMeta.requirement === true && !String(taskMeta.question || '').trim()) taskMeta.question = inputText;
  const block = store.createBlock({
    conversationId,
    parentBlockId,
    kind: 'task',
    input: inputText,
    // Prompts live once on the chain's Agent root; task nodes do not copy them.
    skills: [],
    tools: config.tools,
    sender: input.sender || { kind: 'user', name: 'User' },
    inputMeta: taskMeta,
  });
  if (rawRequirement) {
    try { store.updateRawRequirement(rawRequirement.id, { sourceBlockId: block.id }); } catch (_) {}
  }
  events.publish({ type: 'block', block });
  if (rawRequirement) events.publish({ type: 'goals', projectId, conversationId });
  if (!extraMeta.goalHeartbeat) events.scheduleProjects();
  lifecycle.startIfReady(block.id);
  return block;
}

// Submit a requirement to the project-shared goal board. Every requirement
// automatically receives an open "Analyze Requirement" goal; all chains of all workspaces
// see it on the shared board and the fixed goal controller heartbeats idle
// chains so they can look at the board and claim a goal themselves.
function submitRawRequirement(projectId, conversationId, input, options = {}) {
  const project = store.getProject(String(projectId || '').trim());
  if (!project) throw Object.assign(new Error('project not found'), { status: 404 });
  const text = String(input ?? '').trim();
  if (!text) throw Object.assign(new Error('input is required'), { status: 400 });
  let convId = String(conversationId || '').trim();
  if (convId) {
    const convRow = store.getConversationRow(convId);
    if (!convRow || convRow.project_id !== project.id) throw Object.assign(new Error('task not found in project'), { status: 404 });
  } else {
    const created = createTask(project.id, { agentId: 'orch' });
    convId = created.conversation.id;
  }
  // Ensure the workspace has at least one chain root so the heartbeat
  // controller can wake it to look at the shared board.
  if (!store.getAgentBlock(convId)) ensureAgentBlock(convId, 'orch');
  const rawRequirement = store.createRawRequirement({
    projectId: project.id,
    conversationId: convId,
    input: text,
    sourceBlockId: '',
  });
  events.publish({ type: 'goals', projectId: project.id, conversationId: convId });
  events.scheduleProjects();
  try { require('../goal-loop').scheduleSoon?.(); } catch (_) {}
  return {
    rawRequirement: store.getRawRequirement(rawRequirement.id),
    conversation: store.getConversation(convId),
    block: null,
    projects: store.listProjects(),
  };
}

// A requirement adds a new task Block under the conversation's Agent root.
// Multiple requirements simply run side by side as parallel branches of it.
function createRequirement(projectId, conversationId, input, options = {}) {
  const project = store.getProject(String(projectId || '').trim());
  if (!project) throw Object.assign(new Error('project not found'), { status: 404 });
  const convId = String(conversationId || '').trim();
  if (!convId) throw Object.assign(new Error('conversationId is required'), { status: 400 });
  const conv = store.getConversation(convId);
  if (!conv || conv.projectId !== project.id) throw Object.assign(new Error('task not found in project'), { status: 404 });
  const text = String(input ?? '').trim();
  if (!text) throw Object.assign(new Error('input is required'), { status: 400 });
  const agentBlock = store.getAgentBlock(convId) || ensureAgentBlock(convId, 'orch');
  store.updateConversationRequirement(convId, text);
  store.updateConversationStatus(convId, 'doing');
  events.scheduleProjects();
  const extraMeta = options?.inputMeta && typeof options.inputMeta === 'object' ? options.inputMeta : {};
  const sender = options?.sender && typeof options.sender === 'object' ? options.sender : { kind: 'user', name: 'User' };
  const block = submitBlock({
    conversationId: convId,
    parentBlockId: agentBlock.id,
    input: text,
    agentId: options?.agentId || 'orch',
    sender,
    inputMeta: { requirement: true, ...extraMeta },
  });
  return { conversation: store.getConversation(convId), block, projects: store.listProjects() };
}

// Fork a new independent task (conversation) from a source Block. The new
// conversation gets its own forked worktree/branch snapshot of the source
// block, a visible fork-origin context input, and an Orchestrator root block.
function forkTaskFromBlock(sourceBlockId, inputText) {
  const source = store.getBlock(String(sourceBlockId || '').trim());
  if (!source) throw Object.assign(new Error('source block not found'), { status: 404 });
  if (source.kind === 'agent' || source.kind === 'background') {
    throw Object.assign(new Error('this block cannot be forked'), { status: 400 });
  }
  const sourceConvRow = store.getConversationRow(source.conversationId);
  if (!sourceConvRow) throw Object.assign(new Error('source task not found'), { status: 404 });
  const project = store.getProject(sourceConvRow.project_id);
  if (!project) throw Object.assign(new Error('project not found'), { status: 404 });
  const text = String(inputText ?? '').trim();
  if (!text) throw Object.assign(new Error('input is required'), { status: 400 });

  // Fork a new branch/worktree from the source Block's worktree snapshot.
  let sourceMeta = source.inputMeta || {};
  if (!sourceMeta.worktreeId) {
    try {
      worktrees.ensureProjectWorktrees(project, store.listProjects());
      sourceMeta = store.getBlock(source.id)?.inputMeta || sourceMeta;
    } catch (_) {}
  }
  const title = project.kind === 'rhsi'
    ? (text.split(/\r?\n/)[0].trim().slice(0, 80) || 'Forked Task')
    : '';
  const conv = store.createConversation(project.id, title, { status: 'doing', requirementInput: text });
  let workspaceInfo = null;
  if (project.kind !== 'rhsi') {
    try { workspaceInfo = worktrees.ensureWorkspaceReady(project, conv, store.listProjects()); } catch (error) {
      console.error(`workspace creation for fork failed:`, error?.message || error);
    }
  }
  let worktreeMeta = {};
  const forkChainName = names.uniqueChainName(project.id);
  try {
    worktreeMeta = project.kind === 'rhsi'
      ? worktrees.resolveChildWorktree(project, store.listProjects(), { parentMeta: sourceMeta, fork: true })
      : worktrees.createAgentWorktree(project, store.listProjects(), { conversationId: conv.id, chainName: forkChainName });
  } catch (error) {
    throw Object.assign(new Error(`Failed to create fork worktree: ${error?.message || error}`), { status: 500 });
  }
  if (project.kind !== 'rhsi') {
    try {
      const mainChain = require('../main-chain');
      mainChain.ensureMainChain(project, conv, workspaceInfo);
      mainChain.triggerWorkspaceInit(conv.id);
    } catch (error) {
      console.error(`fork workspace main chain initialization failed:`, error?.message || error);
    }
  }
  const agent = resolveAgentForProject(project.id, 'orch', 'orch');
  const config = agents.resolveAgent(agent.id);
  const ts = Date.now();
  const agentBlock = store.createBlock({
    conversationId: conv.id,
    parentBlockId: null,
    kind: 'agent',
    input: '',
    skills: config.skills,
    tools: config.tools,
    sender: { kind: 'agent', name: agent.name },
    inputMeta: { agentId: agent.role, agentKey: agent.id, agentName: agent.name, chainName: forkChainName, ...worktreeMeta },
    status: 'done',
    startedAt: ts,
    endedAt: ts,
  });
  events.publish({ type: 'block', block: agentBlock });

  const sourceTitle = String(source.inputMeta?.question || source.inputMeta?.title || String(source.input || '').split(/\r?\n/).map(line => line.trim()).find(Boolean) || source.id).slice(0, 120);
  const sourceBranch = String(sourceMeta.worktreeBranch || (sourceMeta.worktreeId ? worktrees.branchNameFor(sourceMeta.worktreeId) : ''));
  const sourceResult = String(source.result || source.summary || '').trim().slice(0, 5000);
  const header = [
    `[Forked from Task] ${sourceConvRow.title || 'Untitled'} · Block: ${sourceTitle} (${source.id})${sourceBranch ? ` · Branch ${sourceBranch}` : ''}`,
    ...(sourceResult ? ['[Source Block Result]', sourceResult] : []),
    '[New Task]',
  ].join('\n');
  const fullInput = `${header}\n${text}`;
  const block = submitBlock({
    conversationId: conv.id,
    parentBlockId: agentBlock.id,
    input: fullInput,
    agentId: 'orch',
    sender: { kind: 'user', name: 'User' },
    inputMeta: {
      requirement: true,
      question: text,
      forkedFrom: {
        conversationId: source.conversationId,
        taskTitle: sourceConvRow.title || '',
        blockId: source.id,
        blockTitle: sourceTitle,
        branch: sourceBranch,
      },
    },
  });
  events.scheduleProjects();
  return {
    conversation: store.getConversation(conv.id),
    block,
    sourceBlockId: source.id,
    sourceConversationId: source.conversationId,
    projects: store.listProjects(),
  };
}

// Bulk workspace/chain setup. Targets are pure worker-chain counts per
// workspace and never include the automatic Main Chain (which always exists
// and does no work). Existing workspaces and worker chains are never removed:
// targets below the current count are ignored, and new workspaces are appended
// with their own worker-chain counts. A call-wide minChains raises every
// workspace to at least that many worker chains.
function configureProjectWorkspaces(projectId, options = {}) {
  const project = store.getProject(String(projectId || '').trim());
  if (!project) throw Object.assign(new Error('project not found'), { status: 404 });
  if (project.kind === 'rhsi') throw Object.assign(new Error('workspaces cannot be configured for this project'), { status: 400 });
  const existingInput = Array.isArray(options.existing) ? options.existing : [];
  const newInput = Array.isArray(options.newWorkspaces) ? options.newWorkspaces : [];
  const rawMin = Number(options.minWorkers ?? options.minChains);
  const minChains = Number.isFinite(rawMin) && rawMin > 0 ? Math.min(100, Math.floor(rawMin)) : 0;

  const conversations = store.listConversations(project.id);
  const convById = new Map(conversations.map(conv => [conv.id, conv]));
  const workerChains = new Map(conversations.map(conv => [conv.id, 0]));
  for (const chain of store.listProjectChains(project.id)) {
    workerChains.set(chain.conversationId, (workerChains.get(chain.conversationId) || 0) + 1);
  }
  const currentWorkers = conv => workerChains.get(conv.id) || 0;

  const desiredWorkers = new Map();
  for (const conv of conversations) {
    desiredWorkers.set(conv.id, Math.max(currentWorkers(conv), minChains));
  }
  for (const item of existingInput) {
    const cid = String(item?.conversationId || item?.id || '').trim();
    if (!cid) continue;
    const conv = convById.get(cid);
    if (!conv) throw Object.assign(new Error('workspace not found in project'), { status: 404 });
    const raw = Number(item?.chains ?? item?.count ?? item?.target);
    if (!Number.isFinite(raw)) continue;
    const target = Math.max(currentWorkers(conv), Math.min(100, Math.floor(raw)));
    desiredWorkers.set(cid, Math.max(desiredWorkers.get(cid) || currentWorkers(conv), target));
  }

  const newWorkerCounts = [];
  for (const item of newInput) {
    const raw = typeof item === 'number' ? item : Number(item?.chains ?? item?.count ?? 1);
    let total = Number.isFinite(raw) ? Math.floor(raw) : 1;
    total = Math.max(0, Math.min(100, total));
    total = Math.max(total, minChains);
    newWorkerCounts.push(total);
  }
  if (newWorkerCounts.length > 100) throw Object.assign(new Error('too many workspaces'), { status: 400 });
  let plannedChains = newWorkerCounts.reduce((sum, count) => sum + count, 0);
  for (const conv of conversations) {
    plannedChains += Math.max(0, (desiredWorkers.get(conv.id) || currentWorkers(conv)) - currentWorkers(conv));
  }
  if (plannedChains > 500) throw Object.assign(new Error('too many chains to create at once'), { status: 400 });

  let chainsAdded = 0;
  const workspaceIds = [];
  for (const conv of conversations) {
    const extras = Math.max(0, (desiredWorkers.get(conv.id) || currentWorkers(conv)) - currentWorkers(conv));
    for (let i = 0; i < extras; i += 1) {
      addAgentNode(conv.id, 'orch');
      chainsAdded += 1;
    }
  }
  for (const total of newWorkerCounts) {
    const created = createTask(project.id, { agentId: total > 0 ? 'orch' : '' });
    workspaceIds.push(created.conversation.id);
    if (total > 0) {
      chainsAdded += 1; // first worker chain created together with the workspace
      for (let i = 1; i < total; i += 1) {
        addAgentNode(created.conversation.id, 'orch');
        chainsAdded += 1;
      }
    }
  }
  if (chainsAdded || workspaceIds.length) events.scheduleProjects();
  return {
    ok: true,
    created: {
      workspaces: workspaceIds.length,
      workspaceIds,
      chains: chainsAdded,
    },
    projects: store.listProjects(),
  };
}

module.exports = {
  resolveBlockConfig,
  createTask,
  createAgentBlock,
  addAgentNode,
  configureProjectWorkspaces,
  createCompactBlock,
  createRequirement,
  submitRawRequirement,
  submitBlock,
  forkTaskFromBlock,
};
