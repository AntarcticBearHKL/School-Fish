'use strict';

// Versioned frontend design artifacts. Designs live in YAH's own database (not
// in the product repository). Every version is immutable once written; the
// approved version is frozen and implementation goals may rely on it as the
// design contract. The participating Block ids are recorded so any Agent can
// inspect the original design work with work_get.
const { getDb, now, newId, clip } = require('./connection');

const DESIGN_STATUSES = ['in_review', 'changes_requested', 'approved'];
const COMMENT_KINDS = ['comment', 'change_request', 'approval'];

function intOrNull(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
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
    status: row.status || 'in_review',
    latestVersion: Number(row.latest_version) || 0,
    approvedVersion: row.approved_version == null ? null : Number(row.approved_version) || null,
    createdByBlockId: row.created_by_block_id || '',
    approvedAt: row.approved_at == null ? null : Number(row.approved_at) || null,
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

function getDesign(id) {
  const design = designFromRow(getDesignRow(id));
  if (!design) return null;
  const versions = listDesignVersions(design.id, { includeHtml: true });
  const comments = listDesignComments(design.id);
  const nodes = listDesignNodes(design.id);
  const latest = versions[versions.length - 1] || null;
  const approved = design.approvedVersion
    ? versions.find(item => item.version === design.approvedVersion) || null
    : null;
  return {
    ...design,
    versions,
    comments,
    nodes,
    nodeIds: nodeIdsOf(nodes),
    latestHtml: latest ? latest.html : '',
    approvedHtml: approved ? approved.html : '',
    approvedVersion: approved ? approved.version : design.approvedVersion,
  };
}

function activeRevisionBlock(design) {
  if (!design?.id || !design.conversationId) return null;
  try {
    const blocks = require('./blocks').listBlocks(design.conversationId, { compact: true });
    return blocks.find(block => (
      block
      && block.kind === 'task'
      && ['queued', 'running', 'waiting'].includes(String(block.status || ''))
      && String(block.inputMeta?.designId || '') === design.id
      && block.inputMeta?.designRevision === true
    )) || null;
  } catch (_) {
    return null;
  }
}

function getDesignSummary(id) {
  const design = designFromRow(getDesignRow(id));
  if (!design) return null;
  const nodes = listDesignNodes(design.id);
  const activeRevision = activeRevisionBlock(design);
  return {
    ...design,
    comments: listDesignComments(design.id),
    versions: listDesignVersions(design.id, { includeHtml: false }),
    nodes,
    nodeIds: nodeIdsOf(nodes),
    pendingRevision: activeRevision ? {
      blockId: activeRevision.id,
      status: activeRevision.status || '',
      title: activeRevision.inputMeta?.title || '',
    } : null,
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
  const goalId = String(input.goalId || '').trim();
  if (!projectId) throw Object.assign(new Error('projectId is required'), { status: 400 });
  if (!title) throw Object.assign(new Error('design title is required'), { status: 400 });
  if (!html.trim()) throw Object.assign(new Error('design html is required'), { status: 400 });
  if (!goalId) throw Object.assign(new Error('design goalId is required'), { status: 400 });
  const existing = getDesignRowByGoal(goalId);
  if (existing) throw Object.assign(new Error(`A design already exists for this goal (${existing.id}); use design_update to add a version`), { status: 409 });
  const id = newId('dsn');
  const versionId = newId('dsv');
  const ts = now();
  const spec = clip(String(input.spec || '').trim(), 20000);
  const note = clip(String(input.note || '').trim(), 2000);
  const nodeId = String(input.nodeId || '').trim();
  getDb().prepare(`INSERT INTO designs
      (id, project_id, conversation_id, raw_requirement_id, goal_id, chain_id, title, spec, status, latest_version,
       approved_version, created_by_block_id, approved_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'in_review', 1, NULL, ?, NULL, ?, ?)`).run(
    id, projectId, String(input.conversationId || ''), String(input.rawRequirementId || ''), goalId,
    String(input.chainId || ''), title, spec, nodeId, ts, ts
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
  if (current.status === 'approved') {
    throw Object.assign(new Error('Design is approved and immutable; create a new design goal instead of changing the approved contract'), { status: 409 });
  }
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
  getDb().prepare(`UPDATE designs SET title = ?, spec = ?, status = 'in_review', latest_version = ?, updated_at = ? WHERE id = ?`)
    .run(title, spec, nextVersion, ts, current.id);
  addDesignNode(current.id, { nodeId, role: 'update', version: nextVersion });
  return getDesign(current.id);
}

function setDesignStatus(designId, status) {
  const next = String(status || '').trim();
  if (!DESIGN_STATUSES.includes(next)) throw Object.assign(new Error(`invalid design status: ${next}`), { status: 400 });
  const current = getDesignRow(designId);
  if (!current) return null;
  if (current.status === 'approved' && next !== 'approved') {
    throw Object.assign(new Error('Approved design is immutable'), { status: 409 });
  }
  getDb().prepare('UPDATE designs SET status = ?, updated_at = ? WHERE id = ?').run(next, now(), current.id);
  return designFromRow(getDesignRow(current.id));
}

function approveDesign(designId, input = {}) {
  const current = designFromRow(getDesignRow(designId));
  if (!current) throw Object.assign(new Error('design not found'), { status: 404 });
  const requested = input.version != null && input.version !== '' ? Number(input.version) : current.latestVersion;
  if (!Number.isFinite(requested) || Math.floor(requested) <= 0) {
    throw Object.assign(new Error('invalid design version'), { status: 400 });
  }
  const version = Math.floor(requested);
  if (current.status === 'approved') {
    if (version !== current.approvedVersion) {
      throw Object.assign(new Error(`Design is already approved at version ${current.approvedVersion}`), { status: 409 });
    }
    return getDesign(current.id);
  }
  if (version !== current.latestVersion) {
    throw Object.assign(new Error(`Only the latest design version (${current.latestVersion}) can be approved`), { status: 409 });
  }
  const ts = now();
  getDb().prepare(`UPDATE designs SET status = 'approved', approved_version = ?, approved_at = ?, updated_at = ? WHERE id = ?`)
    .run(version, ts, ts, current.id);
  const existingApproval = getDb().prepare(`SELECT id FROM design_comments WHERE design_id = ? AND kind = 'approval' AND version = ? LIMIT 1`)
    .get(current.id, version);
  if (!existingApproval) {
    getDb().prepare(`INSERT INTO design_comments (id, design_id, version, node_id, author, kind, body, created_at)
      VALUES (?, ?, ?, '', 'user', 'approval', ?, ?)`).run(
      newId('dcm'), current.id, version, `Approved design version ${version}`, ts
    );
  }
  return getDesign(current.id);
}

function getDesignPreview(designId, requestedVersion = null) {
  const design = designFromRow(getDesignRow(designId));
  if (!design) return null;
  let version = intOrNull(requestedVersion);
  if (!version) version = design.approvedVersion || design.latestVersion;
  const row = getDb().prepare('SELECT * FROM design_versions WHERE design_id = ? AND version = ?').get(design.id, version);
  if (!row) {
    const fallback = design.approvedVersion || design.latestVersion;
    const fallbackRow = getDb().prepare('SELECT * FROM design_versions WHERE design_id = ? AND version = ?').get(design.id, fallback);
    if (!fallbackRow) return null;
    return { design, version: Number(fallbackRow.version), html: fallbackRow.html || '' };
  }
  return { design, version: Number(row.version), html: row.html || '' };
}

module.exports = {
  DESIGN_STATUSES,
  COMMENT_KINDS,
  getDesign,
  getDesignSummary,
  getDesignByGoal,
  getLatestDesignForRequirement,
  listDesigns,
  listDesignVersions,
  listDesignComments,
  listDesignNodes,
  addDesignNode,
  addDesignComment,
  updateDesignCommentNode,
  createDesign,
  appendDesignVersion,
  setDesignStatus,
  approveDesign,
  getDesignPreview,
};
