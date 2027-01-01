'use strict';

// Frontend design workflow service. Designs are created/iterated through tools
// by the chain that claimed a design goal, reviewed by the user on the canvas
// (HTML preview + change requests + approval), and frozen as an immutable
// design contract once approved. Every participating Block id is recorded so
// other Agents can inspect the actual design work themselves via work_get.
const store = require('./store');
const events = require('./engine/events');

const MAX_HTML_LENGTH = 2000000;

function fail(message, status = 400) {
  throw Object.assign(new Error(message), { status });
}

function cleanHtml(value) {
  const html = String(value == null ? '' : value);
  if (!html.trim()) fail('html is required');
  if (html.length > MAX_HTML_LENGTH) fail(`html is too large (${html.length} chars; maximum ${MAX_HTML_LENGTH})`, 413);
  return html;
}

function chainRootForBlock(blockId) {
  const id = String(blockId || '').trim();
  if (!id) return null;
  try {
    const chain = store.getChain(id, { compact: true });
    return chain.find(block => block && block.kind === 'agent' && !block.parentBlockId)
      || chain.find(block => block && block.kind === 'agent')
      || null;
  } catch (_) {
    return null;
  }
}

function toolContext(ctx) {
  const sourceBlockId = String(ctx?.blockId || '').trim();
  const conversationId = String(ctx?.conversationId || '').trim();
  const sourceBlock = sourceBlockId ? store.getBlock(sourceBlockId, { compact: true }) : null;
  const convId = conversationId || sourceBlock?.conversationId || '';
  const convRow = convId ? store.getConversationRow(convId) : null;
  const projectId = String(ctx?.projectId || convRow?.project_id || '').trim();
  if (!projectId) fail('project context is required', 400);
  if (convRow && convRow.project_id !== projectId) fail('conversation not found in project', 404);
  const chainRoot = chainRootForBlock(sourceBlockId);
  return {
    sourceBlock,
    sourceBlockId,
    convRow,
    conversationId: convId,
    projectId,
    chainRoot,
    chainId: String(chainRoot?.id || '').trim(),
  };
}

function activeClaimedGoals(projectId, chainId) {
  if (!projectId || !chainId) return [];
  return store.listGoals({ projectId, statuses: ['doing'], limit: 500 })
    .filter(goal => goal.claimedByChainId === chainId)
    .sort((a, b) => (Number(b.claimedAt) || 0) - (Number(a.claimedAt) || 0));
}

function designForGoal(goal) {
  if (!goal) return null;
  const direct = store.designForGoal(goal.id);
  if (direct) return store.getDesign(direct.id);
  for (const depId of Array.isArray(goal.dependsOn) ? goal.dependsOn : []) {
    const dep = store.designForGoal(depId);
    if (dep) return store.getDesign(dep.id);
  }
  return null;
}

function designForChain(projectId, chainId) {
  for (const goal of activeClaimedGoals(projectId, chainId)) {
    const design = designForGoal(goal);
    if (design) return design;
  }
  return null;
}

function nodeIdFromAncestors(ctx, block) {
  if (!ctx || !block) return '';
  try {
    const chain = store.getChain(block.id, { compact: true });
    for (let i = chain.length - 1; i >= 0; i -= 1) {
      const id = String(chain[i]?.inputMeta?.designId || '').trim();
      if (id) return id;
    }
  } catch (_) {}
  return '';
}

function designForToolContext(args, ctx, { optional = false } = {}) {
  const context = toolContext(ctx);
  let designId = String(args?.designId || args?.design_id || '').trim();
  if (!designId && args?.goalId) {
    const byGoal = store.getDesignByGoal(String(args.goalId || '').trim());
    if (!byGoal) {
      if (optional) return { context, design: null };
      fail('no design exists for that goal', 404);
    }
    designId = byGoal.id;
  }
  if (!designId && args?.requirementId) {
    const byReq = store.getLatestDesignForRequirement(String(args.requirementId || '').trim());
    if (!byReq) {
      if (optional) return { context, design: null };
      fail('no design exists for that requirement', 404);
    }
    designId = byReq.id;
  }
  if (!designId) designId = String(context.sourceBlock?.inputMeta?.designId || '').trim();
  if (!designId) designId = nodeIdFromAncestors(ctx, context.sourceBlock);
  if (!designId) {
    const chainDesign = designForChain(context.projectId, context.chainId);
    if (chainDesign) designId = chainDesign.id;
  }
  if (!designId && context.chainId) {
    for (const goal of activeClaimedGoals(context.projectId, context.chainId)) {
      if (!goal.rawRequirementId) continue;
      const approved = store.listDesigns({ projectId: context.projectId, requirementId: goal.rawRequirementId, status: 'approved', limit: 1 })[0];
      if (approved) { designId = approved.id; break; }
    }
  }
  if (!designId) {
    if (optional) return { context, design: null };
    fail('designId is required (or call from a task linked to a design / approved design goal)');
  }
  const design = store.getDesign(designId);
  if (!design || design.projectId !== context.projectId) {
    if (optional) return { context, design: null };
    fail('design not found in this project', 404);
  }
  return { context, design };
}

function updateSourceBlockMeta(blockId, design, extra = {}) {
  const id = String(blockId || '').trim();
  if (!id) return null;
  const block = store.getBlock(id);
  if (!block) return null;
  const meta = {
    ...(block.inputMeta || {}),
    designId: design.id,
    designTitle: design.title,
    designGoalId: design.goalId || '',
    designStatus: design.status,
    designVersion: extra.version != null ? Number(extra.version) : design.latestVersion,
    ...(extra.meta || {}),
  };
  const updated = store.updateBlock(id, { inputMeta: meta });
  if (updated) {
    try { events.publish({ type: 'block', block: updated }); } catch (_) {}
  }
  return updated;
}

function syncDesignNodeBlocks(design) {
  if (!design) return;
  const nodes = Array.isArray(design.nodes) ? design.nodes : store.listDesignNodes(design.id);
  for (const node of nodes) {
    if (!node?.nodeId) continue;
    updateSourceBlockMeta(node.nodeId, design, { version: design.latestVersion });
  }
}

function publishDesign(design) {
  if (!design) return;
  const summary = store.getDesignSummary(design.id);
  try {
    events.publish({
      type: 'design',
      projectId: design.projectId,
      conversationId: design.conversationId,
      designId: design.id,
      design: summary,
    });
  } catch (_) {}
  try {
    events.publish({ type: 'goals', projectId: design.projectId, conversationId: design.conversationId });
  } catch (_) {}
  try {
    const board = require('./board');
    board.syncDesignCard(design.id);
  } catch (error) {
    console.error('design board sync failed:', error?.message || error);
  }
}

function toolSummary(design) {
  const summary = store.getDesignSummary(design.id);
  if (!summary) return null;
  return summary;
}

function createFromTool(args, ctx) {
  const context = toolContext(ctx);
  if (!context.sourceBlockId) fail('design_create requires a running Block context');
  if (!context.chainId) fail('Unable to identify the current chain for design_create');
  const goal = activeClaimedGoals(context.projectId, context.chainId).find(item => item.design);
  if (!goal) fail('No claimed design goal on this chain. Claim a design goal (design: true) before calling design_create.');
  if (store.designForGoal(goal.id)) {
    fail('A design already exists for the claimed design goal; call design_update with its designId and baseVersion to add a version', 409);
  }
  const title = String(args?.title || goal.title || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  if (!title) fail('title is required');
  const spec = String(args?.spec ?? args?.description ?? '').trim();
  const html = cleanHtml(args?.html);
  const note = String(args?.note || '').trim();
  const design = store.createDesign({
    projectId: context.projectId,
    conversationId: context.conversationId || context.convRow?.id || '',
    rawRequirementId: goal.rawRequirementId || '',
    goalId: goal.id,
    chainId: context.chainId,
    title,
    spec,
    html,
    note,
    nodeId: context.sourceBlockId,
  });
  try {
    store.updateGoal(goal.id, {
      progress: Math.max(Number(goal.progress) || 0, 35),
      progressNote: `Design v1 "${design.title}" created; waiting for user review and approval`,
    });
  } catch (_) {}
  syncDesignNodeBlocks(design);
  publishDesign(design);
  return {
    ok: true,
    designId: design.id,
    version: 1,
    status: design.status,
    title: design.title,
    nodeId: context.sourceBlockId,
    nodeIds: design.nodeIds,
    design: toolSummary(design),
    message: 'Design v1 created and published to the project canvas. The design goal stays in progress until the user approves the design; do not call complete_goal for it.',
  };
}

function updateFromTool(args, ctx) {
  const context = toolContext(ctx);
  if (!context.sourceBlockId) fail('design_update requires a running Block context');
  if (!context.chainId) fail('Unable to identify the current chain for design_update');
  let designId = String(args?.designId || args?.design_id || '').trim();
  if (!designId) designId = String(context.sourceBlock?.inputMeta?.designId || '').trim() || nodeIdFromAncestors(ctx, context.sourceBlock);
  if (!designId) {
    const chainDesign = designForChain(context.projectId, context.chainId);
    if (chainDesign) designId = chainDesign.id;
  }
  if (!designId) fail('designId is required');
  const design = store.getDesign(designId);
  if (!design || design.projectId !== context.projectId) fail('design not found in this project', 404);
  if (design.chainId && design.chainId !== context.chainId) {
    fail('Only the chain that owns this design can update it; use design_get to read the approved contract');
  }
  if (design.status === 'approved') {
    fail('Design is approved and immutable; implementation must follow the approved contract. Create a new design goal for a new design.', 409);
  }
  const baseVersion = Number(args?.baseVersion);
  if (!Number.isFinite(baseVersion) || baseVersion <= 0) fail('baseVersion is required');
  const html = cleanHtml(args?.html);
  const updated = store.appendDesignVersion(design.id, {
    baseVersion: Math.floor(baseVersion),
    html,
    title: args?.title,
    spec: args?.spec,
    note: args?.note,
    nodeId: context.sourceBlockId,
  });
  const goal = updated.goalId ? store.getGoal(updated.goalId) : null;
  if (goal && goal.status !== 'done' && goal.status !== 'cancelled') {
    try {
      store.updateGoal(goal.id, {
        progress: Math.max(Number(goal.progress) || 0, 65),
        progressNote: `Design v${updated.latestVersion} "${updated.title}" ready; waiting for user review and approval`,
      });
    } catch (_) {}
  }
  syncDesignNodeBlocks(updated);
  publishDesign(updated);
  return {
    ok: true,
    designId: updated.id,
    version: updated.latestVersion,
    status: updated.status,
    title: updated.title,
    nodeId: context.sourceBlockId,
    nodeIds: updated.nodeIds,
    design: toolSummary(updated),
    message: `Design v${updated.latestVersion} published to the project canvas and waiting for user review. The design goal completes only when the user approves the design.`,
  };
}

function getFromTool(args, ctx) {
  const { design } = designForToolContext(args, ctx);
  const includeHtml = args?.includeHtml !== false && args?.include_html !== false;
  const versions = (design.versions || [])
    .slice()
    .sort((a, b) => Number(a.version) - Number(b.version))
    .map(item => ({ version: item.version, note: item.note || '', nodeId: item.nodeId || '', createdAt: item.createdAt || 0 }));
  const metadata = {
    id: design.id,
    projectId: design.projectId,
    conversationId: design.conversationId,
    rawRequirementId: design.rawRequirementId,
    goalId: design.goalId,
    chainId: design.chainId,
    title: design.title,
    spec: design.spec,
    status: design.status,
    latestVersion: design.latestVersion,
    approvedVersion: design.approvedVersion,
    approvedAt: design.approvedAt,
    createdByBlockId: design.createdByBlockId,
    createdAt: design.createdAt,
    updatedAt: design.updatedAt,
    versions,
    comments: design.comments || [],
    nodes: design.nodes || [],
    nodeIds: design.nodeIds || [],
  };
  if (!includeHtml) return { ok: true, ...metadata, htmlIncluded: false };
  const requested = args?.version != null && args.version !== '' ? Number(args.version) : 0;
  const selectedVersion = Number.isFinite(requested) && requested > 0
    ? Math.floor(requested)
    : (design.approvedVersion || design.latestVersion);
  const version = (design.versions || []).find(item => Number(item.version) === selectedVersion)
    || (design.versions || [])[(design.versions || []).length - 1];
  const html = String(version?.html || '');
  const offset = Math.max(0, Math.floor(Number(args?.htmlOffset ?? args?.html_offset) || 0));
  const requestedLimit = Number(args?.htmlLimit ?? args?.html_limit);
  const limit = Number.isFinite(requestedLimit) && requestedLimit > 0
    ? Math.max(1000, Math.min(45000, Math.floor(requestedLimit)))
    : 36000;
  const chunk = html.slice(offset, offset + limit);
  const nextOffset = offset + chunk.length < html.length ? offset + chunk.length : null;
  return {
    ok: true,
    ...metadata,
    htmlIncluded: true,
    htmlVersion: version ? version.version : selectedVersion,
    html: chunk,
    htmlOffset: offset,
    htmlLength: html.length,
    htmlNextOffset: nextOffset,
    htmlComplete: nextOffset == null,
  };
}

function listFromTool(args, ctx) {
  const context = toolContext(ctx);
  const rows = store.listDesigns({
    projectId: context.projectId,
    requirementId: args?.requirementId || args?.requirement_id,
    goalId: args?.goalId || args?.goal_id,
    status: args?.status,
    limit: 200,
  });
  const designs = rows.map(row => {
    const summary = store.getDesignSummary(row.id);
    return {
      id: summary.id,
      title: summary.title,
      status: summary.status,
      goalId: summary.goalId,
      requirementId: summary.rawRequirementId,
      conversationId: summary.conversationId,
      chainId: summary.chainId,
      latestVersion: summary.latestVersion,
      approvedVersion: summary.approvedVersion,
      spec: summary.spec,
      nodeIds: summary.nodeIds,
      nodes: summary.nodes,
      comments: summary.comments,
      pendingRevision: summary.pendingRevision,
      updatedAt: summary.updatedAt,
    };
  });
  return { ok: true, count: designs.length, designs };
}

function addComment(designId, input = {}) {
  const design = store.getDesign(designId);
  if (!design) fail('design not found', 404);
  const body = String(input.body || '').trim();
  if (!body) fail('comment body is required');
  const comment = store.addDesignComment(design.id, {
    body,
    kind: 'comment',
    version: design.latestVersion,
    author: 'user',
  });
  if (!comment) fail('comment could not be saved');
  publishDesign(design);
  return { ok: true, design: store.getDesignSummary(design.id), comment };
}

function approve(designId, input = {}) {
  const current = store.getDesign(designId);
  if (!current) fail('design not found', 404);
  const approved = store.approveDesign(current.id, { version: input.version });
  if (approved.goalId) {
    const goal = store.getGoal(approved.goalId);
    if (goal && goal.status !== 'done' && goal.status !== 'cancelled') {
      try {
        store.completeGoal(goal.id, {
          chainId: approved.chainId || goal.claimedByChainId || '',
          conversationId: approved.conversationId || goal.claimedByConversationId || goal.conversationId || '',
          blockId: approved.createdByBlockId || goal.claimedByBlockId || '',
          note: `Design approved by user at version ${approved.latestVersion}`,
        });
      } catch (error) {
        console.error('design goal completion failed:', error?.message || error);
      }
    }
  }
  syncDesignNodeBlocks(approved);
  publishDesign(approved);
  try { require('./goal-loop').scheduleSoon(500); } catch (_) {}
  return { ok: true, design: store.getDesignSummary(approved.id), nodeIds: approved.nodeIds };
}

function requestRevision(designId, input = {}) {
  const design = store.getDesign(designId);
  if (!design) fail('design not found', 404);
  if (design.status === 'approved') fail('Approved design is immutable and cannot be revised. Create a new design goal instead.', 409);
  const body = String(input.body || input.comment || '').trim();
  if (!body) fail('A change request comment is required');
  const requestedVersion = input.version != null && input.version !== '' ? Number(input.version) : design.latestVersion;
  if (!Number.isFinite(requestedVersion) || Math.floor(requestedVersion) !== design.latestVersion) {
    fail(`Only the latest design version (${design.latestVersion}) can be reviewed for changes`, 409);
  }
  const summary = store.getDesignSummary(design.id);
  if (summary?.pendingRevision) {
    fail(`A design revision task is already running for this design (${summary.pendingRevision.title || summary.pendingRevision.blockId})`, 409);
  }
  let chainRoot = design.chainId ? store.getBlock(design.chainId, { compact: true }) : null;
  if (!chainRoot || chainRoot.kind !== 'agent' || chainRoot.conversationId !== design.conversationId) {
    const blocks = store.listBlocks(design.conversationId, { compact: true });
    chainRoot = blocks.find(block => block.kind === 'agent' && !block.inputMeta?.mainChain && !block.inputMeta?.workspaceMain) || null;
  }
  if (!chainRoot) fail('The design chain is unavailable; cannot start a revision task', 409);
  const comment = store.addDesignComment(design.id, {
    body,
    kind: 'change_request',
    version: design.latestVersion,
    author: 'user',
  });
  store.setDesignStatus(design.id, 'changes_requested');
  const featurePrompts = require('./feature-prompts');
  const prompt = featurePrompts.renderFeaturePrompt('design_revision', {
    designTitle: design.title,
    designId: design.id,
    goalId: design.goalId || '',
    version: design.latestVersion,
    nodeIds: (design.nodeIds || []).join(', ') || '(none)',
    changeRequest: body,
  });
  const submit = require('./engine/submit');
  const block = submit.submitBlock({
    conversationId: design.conversationId,
    parentBlockId: chainRoot.id,
    input: prompt,
    agentId: 'orch',
    sender: { kind: 'user', name: 'User' },
    inputMeta: {
      title: `Revise design: ${design.title}`,
      designId: design.id,
      designTitle: design.title,
      designGoalId: design.goalId || '',
      designRevision: true,
      designStatus: 'changes_requested',
      designVersion: design.latestVersion,
    },
  });
  const linkedComment = comment ? store.updateDesignCommentNode(comment.id, block.id) : null;
  store.addDesignNode(design.id, { nodeId: block.id, role: 'revision_request', version: design.latestVersion });
  const changed = store.getDesign(design.id);
  syncDesignNodeBlocks(changed);
  publishDesign(changed);
  return {
    ok: true,
    design: store.getDesignSummary(design.id),
    comment: linkedComment,
    block,
    nodeId: block.id,
    nodeIds: changed.nodeIds,
  };
}

function preview(designId, version = null) {
  const result = store.getDesignPreview(designId, version);
  if (!result) fail('design not found', 404);
  return result;
}

function getSummary(designId) {
  const summary = store.getDesignSummary(designId);
  if (!summary) fail('design not found', 404);
  return summary;
}

function listForProject(projectId, options = {}) {
  const project = store.getProject(String(projectId || ''));
  if (!project) fail('project not found', 404);
  return store.listDesigns({
    projectId: project.id,
    requirementId: options.requirementId || options.requirement_id,
    goalId: options.goalId || options.goal_id,
    status: options.status,
    limit: options.limit || 100,
  }).map(row => store.getDesignSummary(row.id)).filter(Boolean);
}

module.exports = {
  createFromTool,
  updateFromTool,
  getFromTool,
  listFromTool,
  addComment,
  approve,
  requestRevision,
  preview,
  getSummary,
  listForProject,
  publishDesign,
  syncDesignNodeBlocks,
};
