'use strict';

// Versioned frontend design artifacts and blocking review records. Designs
// live in Too Many Fish's own database (not in the product repository). Every version is
// immutable once written; there is no approval state: a design window is shown
// to the user through the blocking design_review tool and is closed when the
// user finishes reviewing it. The participating Block ids are recorded so any
// Agent can inspect the original design work with work_get.
const { getDb, now, newId, clip } = require('./connection');

const DESIGN_STATUSES = ['open', 'in_review', 'closed'];
const REVIEW_ACTIONS = ['feedback', 'closed'];
const COMMENT_KINDS = ['comment', 'change_request', 'approval'];

function intOrNull(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

function parseJson(value, fallback) {
  if (value == null || value === '') return fallback;
  try {
    return JSON.parse(value);
  } catch (_) {
    return fallback;
  }
}

function designFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    projectId: row.project_id || '',
    conversationId: row.conversation_id || '',
    rawRequirementId: row.raw_requirement_id || '',
    goalId: row.goal_id || '',
    chainId: row.chain_id || '',
    title: row.title || '',
    spec: row.spec || '',
    status: DESIGN_STATUSES.includes(String(row.status || '')) ? String(row.status) : 'open',
    latestVersion: Number(row.latest_version) || 0,
    createdByBlockId: row.created_by_block_id || '',
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
  };
}

function versionFromRow(row, includeHtml = true) {
  if (!row) return null;
  return {
    id: row.id,
    designId: row.design_id || '',
    version: Number(row.version) || 0,
    ...(includeHtml ? { html: row.html || '' } : {}),
    note: row.note || '',
    nodeId: row.node_id || '',
    createdAt: Number(row.created_at) || 0,
  };
}

function commentFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    designId: row.design_id || '',
    version: Number(row.version) || 0,
    nodeId: row.node_id || '',
    author: row.author || 'user',
    kind: row.kind || 'comment',
    body: row.body || '',
    createdAt: Number(row.created_at) || 0,
  };
}

function reviewFromRow(row) {
  if (!row) return null;
  const annotations = parseJson(row.annotations, []);
  return {
    id: row.id,
    designId: row.design_id || '',
    version: Number(row.version) || 0,
    nodeId: row.node_id || '',
    action: row.action === 'closed' ? 'closed' : 'feedback',
    instruction: row.instruction || '',
    annotations: Array.isArray(annotations) ? annotations : [],
    createdAt: Number(row.created_at) || 0,
  };
}

function nodeFromRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id) || 0,
    designId: row.design_id || '',
    nodeId: row.node_id || '',
    role: row.role || '',
    version: Number(row.version) || 0,
    createdAt: Number(row.created_at) || 0,
  };
}

function getDesignRow(id) {
  return getDb().prepare('SELECT * FROM designs WHERE id = ?').get(String(id || '')) || null;
}

function getDesignRowByGoal(goalId) {
  return getDb().prepare('SELECT * FROM designs WHERE goal_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(String(goalId || '')) || null;
}

function listDesignVersions(designId, { includeHtml = true } = {}) {
  const rows = getDb().prepare('SELECT * FROM design_versions WHERE design_id = ? ORDER BY version ASC').all(String(designId || ''));
  return rows.map(row => versionFromRow(row, includeHtml));
}

function listDesignComments(designId) {
  return getDb().prepare('SELECT * FROM design_comments WHERE design_id = ? ORDER BY created_at ASC, rowid ASC').all(String(designId || '')).map(commentFromRow);
}

function listDesignReviews(designId) {
  return getDb().prepare('SELECT * FROM design_reviews WHERE design_id = ? ORDER BY created_at ASC, rowid ASC').all(String(designId || '')).map(reviewFromRow);
}

function listDesignNodes(designId) {
  return getDb().prepare('SELECT * FROM design_nodes WHERE design_id = ? ORDER BY created_at ASC, id ASC').all(String(designId || '')).map(nodeFromRow);
}

function nodeIdsOf(nodes) {
  const out = [];
  const seen = new Set();
  for (const node of nodes || []) {
    const id = String(node?.nodeId || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function activeReviewForDesign(designId) {
  const id = String(designId || '').trim();
  if (!id) return null;
  const rows = getDb().prepare("SELECT id, pending, input_meta FROM blocks WHERE status = 'waiting' AND pending IS NOT NULL").all();
  for (const row of rows) {
    const pending = parseJson(row.pending, null);
    if (!pending || pending.type !== 'design_review') continue;
    if (String(pending.payload?.designId || '') !== id) continue;
    const meta = parseJson(row.input_meta, {});
    return {
      blockId: row.id,
      pendingId: pending.id || '',
      toolCallId: pending.toolCallId || '',
      version: Number(pending.payload?.version) || 0,
      title: meta.title || pending.payload?.title || '',
    };
  }
  return null;
}

function getDesign(id) {
  const design = designFromRow(getDesignRow(id));
  if (!design) return null;
  const versions = listDesignVersions(design.id, { includeHtml: true });
  const comments = listDesignComments(design.id);
  const reviews = listDesignReviews(design.id);
  const nodes = listDesignNodes(design.id);
  const latest = versions[versions.length - 1] || null;
  return {
    ...design,
    versions,
    comments,
    reviews,
    nodes,
    nodeIds: nodeIdsOf(nodes),
    latestHtml: latest ? latest.html : '',
    activeReview: activeReviewForDesign(design.id),
  };
}

function summaryAnnotations(annotations) {
  return (Array.isArray(annotations) ? annotations : []).map(item => {
    if (!item || typeof item !== 'object') return item;
    const { strokes, ...rest } = item;
    // Keep stroke data out of board/SSE payloads; the stored review keeps it.
    return { ...rest, strokeCount: Array.isArray(strokes) ? strokes.length : 0 };
  });
}

function getDesignSummary(id) {
  const design = designFromRow(getDesignRow(id));
  if (!design) return null;
  const nodes = listDesignNodes(design.id);
  const reviews = listDesignReviews(design.id).map(review => ({
    ...review,
    annotations: summaryAnnotations(review.annotations),
  }));
  return {
    ...design,
    comments: listDesignComments(design.id),
    versions: listDesignVersions(design.id, { includeHtml: false }),
    reviews,
    nodes,
    nodeIds: nodeIdsOf(nodes),
    activeReview: activeReviewForDesign(design.id),
  };
}

function getDesignByGoal(goalId) {
  const row = getDesignRowByGoal(goalId);
  return row ? designFromRow(row) : null;
}

function getLatestDesignForRequirement(requirementId) {
  const row = getDb().prepare(`SELECT * FROM designs WHERE raw_requirement_id = ?
    ORDER BY updated_at DESC, created_at DESC, rowid DESC LIMIT 1`).get(String(requirementId || ''));
  return designFromRow(row);
}

function listDesigns(options = {}) {
  const db = getDb();
  const where = [];
  const params = [];
  const projectId = String(options.projectId || '').trim();
  const requirementId = String(options.requirementId || '').trim();
  const goalId = String(options.goalId || '').trim();
  const status = String(options.status || '').trim();
  const limit = Math.max(1, Math.min(500, Number(options.limit) || 100));
  if (projectId) { where.push('project_id = ?'); params.push(projectId); }
  if (requirementId) { where.push('raw_requirement_id = ?'); params.push(requirementId); }
  if (goalId) { where.push('goal_id = ?'); params.push(goalId); }
  if (status && DESIGN_STATUSES.includes(status)) { where.push('status = ?'); params.push(status); }
  const sql = `SELECT * FROM designs${where.length ? ` WHERE ${where.join(' AND ')}` : ''}
    ORDER BY updated_at DESC, created_at DESC, rowid DESC LIMIT ?`;
  return db.prepare(sql).all(...params, limit).map(row => designFromRow(row));
}

function addDesignNode(designId, input = {}) {
  const nodeId = String(input.nodeId || '').trim();
  if (!nodeId) return null;
  const role = String(input.role || 'node').trim() || 'node';
  const version = Math.max(0, Math.floor(Number(input.version) || 0));
  const ts = now();
  getDb().prepare(`INSERT OR IGNORE INTO design_nodes (design_id, node_id, role, version, created_at)
    VALUES (?, ?, ?, ?, ?)`).run(String(designId || ''), nodeId, role, version, ts);
  return getDb().prepare(`SELECT * FROM design_nodes WHERE design_id = ? AND node_id = ? AND role = ? AND version = ?`)
    .get(String(designId || ''), nodeId, role, version);
}

function addDesignComment(designId, input = {}) {
  const design = getDesignRow(designId);
  if (!design) return null;
  const body = clip(String(input.body || '').trim(), 8000);
  if (!body) return null;
  const kind = COMMENT_KINDS.includes(String(input.kind || '')) ? String(input.kind) : 'comment';
  const author = String(input.author || 'user').trim() || 'user';
  const version = Math.max(0, Math.floor(Number(input.version) || 0));
  const nodeId = String(input.nodeId || '').trim();
  const id = newId('dcm');
  const ts = now();
  getDb().prepare(`INSERT INTO design_comments (id, design_id, version, node_id, author, kind, body, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(id, design.id, version, nodeId, author, kind, body, ts);
  return commentFromRow(getDb().prepare('SELECT * FROM design_comments WHERE id = ?').get(id));
}

function addDesignReview(input = {}) {
  const designId = String(input.designId || '').trim();
  const design = designId ? getDesignRow(designId) : null;
  if (!design) return null;
  const id = String(input.id || '').trim() || newId('drv');
  const version = Math.max(0, Math.floor(Number(input.version) || 0));
  const action = REVIEW_ACTIONS.includes(String(input.action || '')) ? String(input.action) : 'feedback';
  const instruction = clip(String(input.instruction || '').trim(), 16000);
  const annotations = Array.isArray(input.annotations) ? input.annotations : [];
  const nodeId = String(input.nodeId || '').trim();
  const ts = now();
  getDb().prepare(`INSERT INTO design_reviews (id, design_id, version, node_id, action, instruction, annotations, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(id, design.id, version, nodeId, action, instruction, JSON.stringify(annotations), ts);
  return reviewFromRow(getDb().prepare('SELECT * FROM design_reviews WHERE id = ?').get(id));
}

function updateDesignCommentNode(commentId, nodeId) {
  const id = String(commentId || '').trim();
  if (!id) return null;
  getDb().prepare('UPDATE design_comments SET node_id = ? WHERE id = ?').run(String(nodeId || ''), id);
  return commentFromRow(getDb().prepare('SELECT * FROM design_comments WHERE id = ?').get(id));
}

function createDesign(input = {}) {
  const projectId = String(input.projectId || '').trim();
  const title = clip(String(input.title || '').replace(/\s+/g, ' ').trim(), 200);
  const html = String(input.html || '');
  if (!projectId) throw Object.assign(new Error('projectId is required'), { status: 400 });
  if (!title) throw Object.assign(new Error('design title is required'), { status: 400 });
  if (!html.trim()) throw Object.assign(new Error('design html is required'), { status: 400 });
  const id = newId('dsn');
  const versionId = newId('dsv');
  const ts = now();
  const spec = clip(String(input.spec || '').trim(), 20000);
  const note = clip(String(input.note || '').trim(), 2000);
  const nodeId = String(input.nodeId || '').trim();
  getDb().prepare(`INSERT INTO designs
      (id, project_id, conversation_id, raw_requirement_id, goal_id, chain_id, title, spec, status, latest_version,
       approved_version, created_by_block_id, approved_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', 1, NULL, ?, NULL, ?, ?)`).run(
    id, projectId, String(input.conversationId || ''), String(input.rawRequirementId || ''),
    String(input.goalId || ''), String(input.chainId || ''), title, spec, nodeId, ts, ts
  );
  getDb().prepare('INSERT INTO design_versions (id, design_id, version, html, note, node_id, created_at) VALUES (?, ?, 1, ?, ?, ?, ?)').run(
    versionId, id, html, note, nodeId, ts
  );
  addDesignNode(id, { nodeId, role: 'create', version: 1 });
  return getDesign(id);
}

function appendDesignVersion(designId, input = {}) {
  const current = designFromRow(getDesignRow(designId));
  if (!current) throw Object.assign(new Error('design not found'), { status: 404 });
  const baseVersion = Number(input.baseVersion);
  if (!Number.isFinite(baseVersion) || baseVersion <= 0) throw Object.assign(new Error('baseVersion is required'), { status: 400 });
  if (Math.floor(baseVersion) !== current.latestVersion) {
    throw Object.assign(new Error(`baseVersion mismatch: current latest version is ${current.latestVersion}`), { status: 409 });
  }
  const html = String(input.html || '');
  if (!html.trim()) throw Object.assign(new Error('design html is required'), { status: 400 });
  const nextVersion = current.latestVersion + 1;
  const nodeId = String(input.nodeId || '').trim();
  const ts = now();
  const title = input.title !== undefined
    ? (clip(String(input.title || '').replace(/\s+/g, ' ').trim(), 200) || current.title)
    : current.title;
  const spec = input.spec !== undefined ? clip(String(input.spec || '').trim(), 20000) : current.spec;
  const note = clip(String(input.note || '').trim(), 2000);
  getDb().prepare(`INSERT INTO design_versions (id, design_id, version, html, note, node_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(newId('dsv'), current.id, nextVersion, html, note, nodeId, ts);
  // A closed design stays closed until the user opens a new review window for
  // it. An open design stays open; an in-review design returns to open while
  // the node prepares the next version.
  const nextStatus = current.status === 'closed' ? 'closed' : 'open';
  getDb().prepare(`UPDATE designs SET title = ?, spec = ?, status = ?, latest_version = ?, updated_at = ? WHERE id = ?`)
    .run(title, spec, nextStatus, nextVersion, ts, current.id);
  addDesignNode(current.id, { nodeId, role: 'update', version: nextVersion });
  return getDesign(current.id);
}

function setDesignStatus(designId, status) {
  const next = String(status || '').trim();
  if (!DESIGN_STATUSES.includes(next)) throw Object.assign(new Error(`invalid design status: ${next}`), { status: 400 });
  const current = getDesignRow(designId);
  if (!current) return null;
  getDb().prepare('UPDATE designs SET status = ?, updated_at = ? WHERE id = ?').run(next, now(), current.id);
  return designFromRow(getDesignRow(current.id));
}

function getDesignPreview(designId, requestedVersion = null) {
  const design = designFromRow(getDesignRow(designId));
  if (!design) return null;
  let version = intOrNull(requestedVersion);
  if (!version) version = design.latestVersion;
  let row = getDb().prepare('SELECT * FROM design_versions WHERE design_id = ? AND version = ?').get(design.id, version);
  if (!row) {
    version = design.latestVersion;
    row = getDb().prepare('SELECT * FROM design_versions WHERE design_id = ? AND version = ?').get(design.id, version);
    if (!row) return null;
  }
  return { design, version: Number(row.version), html: row.html || '' };
}

module.exports = {
  DESIGN_STATUSES,
  REVIEW_ACTIONS,
  COMMENT_KINDS,
  getDesign,
  getDesignSummary,
  getDesignByGoal,
  getLatestDesignForRequirement,
  listDesigns,
  listDesignVersions,
  listDesignComments,
  listDesignReviews,
  listDesignNodes,
  addDesignNode,
  addDesignComment,
  addDesignReview,
  updateDesignCommentNode,
  createDesign,
  appendDesignVersion,
  setDesignStatus,
  getDesignPreview,
  activeReviewForDesign,
};
