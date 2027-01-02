'use strict';

// Frontend design workflow service. Designs are versioned HTML artifacts in
// Too Many Fish's data storage. A design is reviewed through the blocking `design_review`
// tool in a tab of the right-panel design browser: the user circles content
// with Ctrl+Left drag (Enter adds a screenshot + quote annotation), uses
// Ctrl+Right click for standalone requirements, and Ctrl+Enter sends all
// queued feedback immediately. Sending returns feedback to the paused node,
// closing the tab returns `closed` so the node can continue (for example
// splitting implementation goals). There is no approval gate and no design
// goal. Every participating Block id is recorded so other Agents can inspect
// the actual design work themselves via work_get.
const fs = require('node:fs');
const path = require('node:path');
const store = require('./store');
const events = require('./engine/events');
const { newId } = require('./db/connection');
const { injectDesignScripts } = require('./design-annotate');

const MAX_HTML_LENGTH = 2000000;
const MAX_ANNOTATIONS = 40;
const MAX_INSTRUCTION = 16000;
const MAX_SCREENSHOT_DATA_CHARS = 4500000;
const MAX_STROKE_POINTS = 4000;
const DATA_URL_RE = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\s]+)$/i;
const MIME_BY_EXT = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' };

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

function requirementIdForBlock(block, fallbackChainId = '', projectId = '') {
  const meta = block?.inputMeta || {};
  let rid = String(meta.requirementId || meta.rawRequirementId || meta.activeRequirementId || '').trim();
  if ((!rid || rid === 'none') && meta.activeGoalId) {
    const goal = store.getGoal(String(meta.activeGoalId || ''));
    rid = String(goal?.rawRequirementId || '').trim();
  }
  if (!rid || rid === 'none') {
    for (const goal of activeClaimedGoals(projectId, fallbackChainId)) {
      if (goal.rawRequirementId) { rid = goal.rawRequirementId; break; }
    }
  }
  return rid && rid !== 'none' ? rid : '';
}

function requirementForInput(args, context) {
  const explicit = String(args?.requirementId || args?.requirement_id || '').trim();
  if (explicit) {
    const raw = store.getRawRequirement(explicit);
    if (!raw || raw.projectId !== context.projectId) fail('requirement not found in this project', 404);
    return raw;
  }
  const rid = requirementIdForBlock(context.sourceBlock, context.chainId, context.projectId);
  return rid ? store.getRawRequirement(rid) : null;
}

function designForGoal(goal) {
  if (!goal) return null;
  const direct = store.getDesignByGoal(goal.id);
  if (direct) return store.getDesign(direct.id);
  for (const depId of Array.isArray(goal.dependsOn) ? goal.dependsOn : []) {
    const dep = store.getDesignByGoal(depId);
    if (dep) return store.getDesign(dep.id);
  }
  return null;
}

function designForChain(projectId, chainId) {
  for (const goal of activeClaimedGoals(projectId, chainId)) {
    const design = designForGoal(goal);
    if (design) return design;
    if (goal.rawRequirementId) {
      const byReq = store.getLatestDesignForRequirement(goal.rawRequirementId);
      if (byReq) return store.getDesign(byReq.id);
    }
  }
  if (!projectId || !chainId) return null;
  const owned = store.listDesigns({ projectId, limit: 200 })
    .filter(item => item.chainId === chainId)
    .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
  return owned.length ? store.getDesign(owned[0].id) : null;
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

function designForBlock(args, block, options = {}) {
  const { optional = false } = options;
  const projectId = (() => {
    const convRow = block?.conversationId ? store.getConversationRow(block.conversationId) : null;
    return String(convRow?.project_id || '').trim();
  })();
  const explicitId = String(args?.designId || args?.design_id || '').trim();
  let design = null;
  if (explicitId) {
    design = store.getDesign(explicitId);
    if (!design) {
      if (optional) return null;
      fail('design not found', 404);
    }
  }
  if (!design && args?.requirementId) {
    const byReq = store.getLatestDesignForRequirement(String(args.requirementId || '').trim());
    if (byReq) design = store.getDesign(byReq.id);
  }
  if (!design) design = store.getDesign(String(block?.inputMeta?.designId || '').trim());
  if (!design) {
    const ancestorId = nodeIdFromAncestors({ blockId: block?.id }, block);
    if (ancestorId) design = store.getDesign(ancestorId);
  }
  if (!design && block) {
    const chainRoot = chainRootForBlock(block.id);
    if (chainRoot) design = designForChain(projectId, chainRoot.id);
    if (!design) {
      const rid = requirementIdForBlock(block, chainRoot?.id || '', projectId);
      if (rid) {
        const byReq = store.getLatestDesignForRequirement(rid);
        if (byReq) design = store.getDesign(byReq.id);
      }
    }
  }
  if (!design) {
    if (optional) return null;
    fail('designId is required (or call from a node/task linked to a design)');
  }
  if (projectId && design.projectId !== projectId) {
    if (optional) return null;
    fail('design not found in this project', 404);
  }
  return design;
}

function designForToolContext(args, ctx, { optional = false } = {}) {
  const context = toolContext(ctx);
  const explicitId = String(args?.designId || args?.design_id || '').trim();
  let design = null;
  if (explicitId) {
    design = store.getDesign(explicitId);
    if (!design || design.projectId !== context.projectId) {
      if (optional) return { context, design: null };
      fail('design not found in this project', 404);
    }
  }
  if (!design && args?.requirementId) {
    const byReq = store.getLatestDesignForRequirement(String(args.requirementId || '').trim());
    if (byReq && byReq.projectId === context.projectId) design = store.getDesign(byReq.id);
    else if (!optional) fail('no design exists for that requirement', 404);
  }
  if (!design) design = store.getDesign(String(context.sourceBlock?.inputMeta?.designId || '').trim());
  if (design && design.projectId !== context.projectId) design = null;
  if (!design) {
    const ancestorId = nodeIdFromAncestors(ctx, context.sourceBlock);
    if (ancestorId) {
      const candidate = store.getDesign(ancestorId);
      if (candidate && candidate.projectId === context.projectId) design = candidate;
    }
  }
  if (!design) {
    const chainDesign = designForChain(context.projectId, context.chainId);
    if (chainDesign && chainDesign.projectId === context.projectId) design = chainDesign;
  }
  if (!design) design = designForBlock(args, context.sourceBlock, { optional: true });
  if (!design) {
    if (optional) return { context, design: null };
    fail('designId is required (or call from a task linked to a design or requirement)');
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
  if (!summary) return;
  try {
    events.publish({
      type: 'design',
      projectId: summary.projectId,
      conversationId: summary.conversationId,
      designId: summary.id,
      design: summary,
    });
  } catch (_) {}
  try {
    events.publish({ type: 'goals', projectId: summary.projectId, conversationId: summary.conversationId });
  } catch (_) {}
  try {
    const board = require('./board');
    if (summary.status === 'closed' && !summary.activeReview) {
      board.removeDesignCard(summary.id, { publish: true });
    } else {
      board.syncDesignCard(summary.id);
    }
  } catch (error) {
    console.error('design board sync failed:', error?.message || error);
  }
}

function toolSummary(design) {
  return design ? store.getDesignSummary(design.id) : null;
}

function createFromTool(args, ctx) {
  const context = toolContext(ctx);
  if (!context.sourceBlockId) fail('design_create requires a running Block context');
  if (!context.chainId) fail('Unable to identify the current chain for design_create');
  const raw = requirementForInput(args, context);
  const rawRequirementId = raw?.id || '';
  const explicitTitle = String(args?.title || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  const title = explicitTitle || (raw ? String(raw.input || '').replace(/\s+/g, ' ').trim().slice(0, 80) : '') || 'Design';
  const spec = String(args?.spec ?? args?.description ?? '').trim();
  const html = cleanHtml(args?.html);
  const note = String(args?.note || '').trim();
  const design = store.createDesign({
    projectId: context.projectId,
    conversationId: context.conversationId || context.convRow?.id || '',
    rawRequirementId,
    goalId: '',
    chainId: context.chainId,
    title,
    spec,
    html,
    note,
    nodeId: context.sourceBlockId,
  });
  syncDesignNodeBlocks(design);
  updateSourceBlockMeta(context.sourceBlockId, design, { version: 1 });
  publishDesign(design);
  return {
    ok: true,
    designId: design.id,
    version: 1,
    status: store.getDesignSummary(design.id)?.status || 'open',
    title: design.title,
    requirementId: rawRequirementId,
    nodeId: context.sourceBlockId,
    nodeIds: design.nodeIds,
    design: toolSummary(design),
    message: 'Design v1 created and opened in a new tab of the design browser. Call design_review now to let the user review and annotate it. design_review blocks this node until the user sends feedback or closes the tab; do not paste the HTML into chat.',
  };
}

function updateFromTool(args, ctx) {
  const context = toolContext(ctx);
  if (!context.sourceBlockId) fail('design_update requires a running Block context');
  if (!context.chainId) fail('Unable to identify the current chain for design_update');
  let design = null;
  const explicitId = String(args?.designId || args?.design_id || '').trim();
  if (explicitId) {
    design = store.getDesign(explicitId);
    if (!design || design.projectId !== context.projectId) fail('design not found in this project', 404);
  } else {
    design = designForBlock(args, context.sourceBlock, { optional: true });
  }
  if (!design) fail('designId is required');
  if (design.chainId && design.chainId !== context.chainId) {
    fail('Only the chain that owns this design can update it; use design_get to read the latest design');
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
  syncDesignNodeBlocks(updated);
  updateSourceBlockMeta(context.sourceBlockId, updated, { version: updated.latestVersion });
  publishDesign(updated);
  return {
    ok: true,
    designId: updated.id,
    version: updated.latestVersion,
    status: store.getDesignSummary(updated.id)?.status || updated.status,
    title: updated.title,
    nodeId: context.sourceBlockId,
    nodeIds: updated.nodeIds,
    design: toolSummary(updated),
    message: `Design v${updated.latestVersion} saved and refreshed in the design browser. Call design_review to let the user review this version, or continue your task if the review tab was already closed.`,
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
    chainId: design.chainId,
    title: design.title,
    spec: design.spec,
    status: design.status,
    latestVersion: design.latestVersion,
    createdByBlockId: design.createdByBlockId,
    createdAt: design.createdAt,
    updatedAt: design.updatedAt,
    activeReview: design.activeReview || null,
    versions,
    reviews: (design.reviews || []).map(review => ({
      id: review.id,
      version: review.version,
      nodeId: review.nodeId,
      action: review.action,
      instruction: review.instruction,
      annotations: review.annotations,
      createdAt: review.createdAt,
    })),
    comments: design.comments || [],
    nodes: design.nodes || [],
    nodeIds: design.nodeIds || [],
  };
  if (!includeHtml) return { ok: true, ...metadata, htmlIncluded: false };
  const requested = args?.version != null && args.version !== '' ? Number(args.version) : 0;
  const selectedVersion = Number.isFinite(requested) && requested > 0
    ? Math.floor(requested)
    : design.latestVersion;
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
    status: args?.status,
    limit: 200,
  });
  const designs = rows.map(row => {
    const summary = store.getDesignSummary(row.id);
    if (!summary) return null;
    return {
      id: summary.id,
      title: summary.title,
      status: summary.status,
      requirementId: summary.rawRequirementId,
      conversationId: summary.conversationId,
      chainId: summary.chainId,
      latestVersion: summary.latestVersion,
      spec: summary.spec,
      activeReview: summary.activeReview,
      reviewCount: (summary.reviews || []).length,
      nodeIds: summary.nodeIds,
      nodes: summary.nodes,
      updatedAt: summary.updatedAt,
    };
  }).filter(Boolean);
  return { ok: true, count: designs.length, designs };
}

function sanitizeStrokes(raw) {
  if (!Array.isArray(raw)) return [];
  const strokes = [];
  for (const stroke of raw.slice(0, 80)) {
    if (!Array.isArray(stroke)) continue;
    const points = [];
    for (const point of stroke.slice(0, MAX_STROKE_POINTS)) {
      if (!Array.isArray(point) || point.length < 2) continue;
      const x = Number(point[0]);
      const y = Number(point[1]);
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      points.push([Math.round(x * 10000) / 10000, Math.round(y * 10000) / 10000]);
    }
    if (points.length) strokes.push(points);
  }
  return strokes;
}

function prepareAnnotations(design, reviewId, version, rawAnnotations) {
  const stored = [];
  const forTool = [];
  const images = [];
  const dirRel = `design-reviews/${design.id}`;
  const createdFiles = [];
  let drawIndex = 0;
  for (const raw of rawAnnotations.slice(0, MAX_ANNOTATIONS)) {
    if (!raw || typeof raw !== 'object') continue;
    const type = raw.type === 'draw' ? 'draw' : (raw.type === 'text' ? 'text' : '');
    if (!type) continue;
    const annotationVersion = Number.isFinite(Number(raw.version)) && Number(raw.version) > 0
      ? Math.floor(Number(raw.version))
      : version;
    const comment = String(raw.comment || '').trim().slice(0, 4000);
    if (type === 'text') {
      const selectedText = String(raw.selectedText || raw.text || '').replace(/\s+/g, ' ').trim().slice(0, 600);
      const selector = String(raw.selector || '').trim().slice(0, 600);
      if (!comment && !selectedText) continue;
      const entry = { type: 'text', version: annotationVersion, selectedText, selector, comment };
      stored.push(entry);
      forTool.push(entry);
      continue;
    }
    const strokes = sanitizeStrokes(raw.strokes);
    const selectedText = String(raw.selectedText || raw.text || raw.quote || '').replace(/\s+/g, ' ').trim().slice(0, 600);
    const selector = String(raw.selector || '').trim().slice(0, 600);
    const dataUrl = String(raw.screenshot || '').trim();
    let screenshotRel = '';
    let screenshotUrl = '';
    let mime = '';
    if (dataUrl && dataUrl.length <= MAX_SCREENSHOT_DATA_CHARS) {
      const match = DATA_URL_RE.exec(dataUrl);
      if (match) {
        const ext = match[1].toLowerCase() === 'jpeg' ? 'jpg' : match[1].toLowerCase();
        const base64 = match[2].replace(/\s+/g, '');
        try {
          const bytes = Buffer.from(base64, 'base64');
          if (bytes.length > 0 && bytes.length <= 3500000) {
            drawIndex += 1;
            const fileName = `${reviewId}-draw-${drawIndex}.${ext}`;
            const rel = `${dirRel}/${fileName}`;
            const abs = store.dataPath(rel);
            fs.mkdirSync(path.dirname(abs), { recursive: true });
            fs.writeFileSync(abs, bytes);
            screenshotRel = rel;
            screenshotUrl = `/api/designs/${encodeURIComponent(design.id)}/assets/${encodeURIComponent(fileName)}`;
            mime = MIME_BY_EXT[ext] || 'image/jpeg';
            createdFiles.push(abs);
            images.push({ path: rel, mime, annotationIndex: stored.length });
          }
        } catch (_) {}
      }
    }
    const entry = {
      type: 'draw',
      version: annotationVersion,
      comment,
      ...(selectedText ? { selectedText } : {}),
      ...(selector ? { selector } : {}),
      ...(screenshotRel ? { screenshot: screenshotRel, screenshotUrl } : {}),
      strokes,
    };
    stored.push(entry);
    const toolEntry = {
      type: 'draw',
      version: annotationVersion,
      comment,
      ...(selectedText ? { selectedText } : {}),
      ...(selector ? { selector } : {}),
      ...(screenshotRel ? { screenshot: screenshotRel, screenshotUrl } : { strokes }),
    };
    forTool.push(toolEntry);
  }
  return { stored, forTool, images, createdFiles };
}

function makeReviewPending(args, block, call, pendingId) {
  const context = toolContext({ blockId: block?.id, conversationId: block?.conversationId });
  if (!block?.id) fail('design_review requires a running Block context');
  const design = designForBlock(args || {}, block);
  if (!design || design.projectId !== context.projectId) fail('design not found in this project', 404);
  if (design.chainId && context.chainId && design.chainId !== context.chainId) {
    fail('Only the chain that owns this design can open its review window');
  }
  const requested = Number(args?.version);
  const version = Number.isFinite(requested) && design.versions.some(item => Number(item.version) === Math.floor(requested))
    ? Math.floor(requested)
    : design.latestVersion;
  return {
    id: String(pendingId || '').trim() || newId('pnd'),
    type: 'design_review',
    round: Number(call?.round) || 0,
    toolCallId: String(call?.callId || '').trim(),
    createdAt: Date.now(),
    payload: {
      tool: 'design_review',
      callId: String(call?.callId || '').trim(),
      designId: design.id,
      version,
      title: design.title,
      requirementId: design.rawRequirementId || '',
      blockId: block.id,
    },
  };
}

function onReviewPending(pending) {
  const designId = String(pending?.payload?.designId || '').trim();
  if (!designId) return;
  const design = store.getDesign(designId);
  if (!design) return;
  store.setDesignStatus(design.id, 'in_review');
  store.addDesignNode(design.id, {
    nodeId: String(pending.payload?.blockId || '').trim(),
    role: 'review',
    version: Number(pending.payload?.version) || design.latestVersion,
  });
  const updated = store.getDesign(design.id);
  syncDesignNodeBlocks(updated);
  publishDesign(updated);
}

function resolveReview(pending, block, resolution = {}) {
  const designId = String(pending?.payload?.designId || '').trim();
  const design = store.getDesign(designId);
  if (!design) fail('design not found', 404);
  const action = resolution.action === 'closed' ? 'closed' : 'feedback';
  const instruction = String(resolution.instruction || '').trim().slice(0, MAX_INSTRUCTION);
  const rawAnnotations = Array.isArray(resolution.annotations) ? resolution.annotations : [];
  if (action === 'feedback' && !instruction && !rawAnnotations.length) {
    fail('Design feedback requires an instruction or annotation');
  }
  const requestedVersion = resolution.version != null && resolution.version !== '' ? Number(resolution.version) : 0;
  let version = Number.isFinite(requestedVersion) && requestedVersion > 0 ? Math.floor(requestedVersion) : design.latestVersion;
  if (!design.versions.some(item => Number(item.version) === version)) version = design.latestVersion;
  const reviewId = newId('rvw');
  const prepared = prepareAnnotations(design, reviewId, version, rawAnnotations);
  const review = store.addDesignReview({
    id: reviewId,
    designId: design.id,
    version,
    nodeId: String(block?.id || ''),
    action,
    instruction,
    annotations: prepared.stored,
  });
  store.setDesignStatus(design.id, action === 'closed' ? 'closed' : 'open');
  const result = {
    ok: true,
    designId: design.id,
    action,
    version,
    latestVersion: design.latestVersion,
    instruction,
    annotations: prepared.forTool,
    screenshots: prepared.images.map((image, index) => ({
      index,
      annotationIndex: image.annotationIndex,
      path: image.path,
      mime: image.mime,
    })),
    reviewId,
    message: action === 'closed'
      ? 'User closed the design review window. Apply any final instruction or annotations with design_update if needed, then continue your task (for example split implementation goals and complete the analysis goal). Do not call design_review again unless you have new work to show the user.'
      : `User sent feedback from the design review window. Inspect the annotations and the attached screenshots, apply the changes with design_update (baseVersion ${design.latestVersion}), then call design_review again so the user can review the new version.`,
  };
  return {
    result,
    images: prepared.images.map(image => ({ path: image.path, mime: image.mime })),
    action,
    review,
  };
}

function cancelReviewPending(designId) {
  const design = store.getDesign(String(designId || ''));
  if (!design) return;
  if (design.status === 'in_review') store.setDesignStatus(design.id, 'open');
  publishDesign(store.getDesign(design.id));
}

function afterReviewResolved(designId) {
  const design = store.getDesign(String(designId || ''));
  if (!design) return;
  publishDesign(design);
}

function close(designId) {
  const design = store.getDesign(String(designId || '').trim());
  if (!design) fail('design not found', 404);
  if (design.status !== 'closed') store.setDesignStatus(design.id, 'closed');
  publishDesign(store.getDesign(design.id));
  return { ok: true, design: store.getDesignSummary(design.id) };
}

function preview(designId, version = null, options = {}) {
  const result = store.getDesignPreview(designId, version);
  if (!result) fail('design not found', 404);
  const wantBridge = options.bridge === true || options.annotate === true;
  return {
    ...result,
    html: wantBridge
      ? injectDesignScripts(result.html, { bridge: true, annotate: options.annotate === true })
      : result.html,
  };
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
    status: options.status,
    limit: options.limit || 100,
  }).map(row => store.getDesignSummary(row.id)).filter(Boolean);
}

function assetPath(designId, fileName) {
  const id = String(designId || '').trim();
  const name = String(fileName || '').trim();
  if (!id || !/^[A-Za-z0-9._-]+$/.test(name)) return null;
  if (!/^[A-Za-z0-9._-]+$/.test(id)) return null;
  const abs = store.dataPath(`design-reviews/${id}/${name}`);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return null;
  return { path: abs, mime: MIME_BY_EXT[name.split('.').pop().toLowerCase()] || 'application/octet-stream' };
}

module.exports = {
  createFromTool,
  updateFromTool,
  getFromTool,
  listFromTool,
  makeReviewPending,
  onReviewPending,
  resolveReview,
  cancelReviewPending,
  afterReviewResolved,
  close,
  preview,
  getSummary,
  listForProject,
  assetPath,
  publishDesign,
  syncDesignNodeBlocks,
};
