'use strict';

// Project-level collaboration board: report cards (linked to a Block), human
// annotation notes (which can be sent to the Agent as a new requirement), and
// freehand strokes. Board cards are presentation/reference objects only — they
// never replace or move the source Blocks.
const { getDb, now, newId } = require('./db/connection');
const store = require('./store');
const events = require('./engine/events');

const ITEM_KINDS = new Set(['report', 'note', 'stroke', 'design']);

function publishBoard(projectId) {
  if (projectId) events.publish({ type: 'board', projectId });
}

function parseData(raw) {
  try {
    const value = JSON.parse(raw || '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch (_) {
    return {};
  }
}

function clip(value, max) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function blockTitleOf(block) {
  const meta = block?.inputMeta || {};
  const raw = meta.question || meta.title || String(block?.input || '').split(/\r?\n/).map(line => line.trim()).find(Boolean) || block?.id || '';
  return clip(String(raw).replace(/^#+\s*/, '').replace(/\*\*/g, '').replace(/`/g, ''), 120) || 'Block';
}

function blockBodyOf(block) {
  if (!block) return '';
  const meta = block.inputMeta || {};
  let source = '';
  if (block.status === 'done' && String(block.result || '').trim()) source = block.result;
  else if (String(block.summary || '').trim()) source = block.summary;
  else if (block.status !== 'done' && String(meta.question || '').trim()) source = meta.question;
  else if (String(block.input || '').trim()) source = block.input;
  return clip(String(source || '').replace(/```[\s\S]*?```/g, ' ').replace(/[#*`>|]/g, ' '), 180);
}

function snapshotForBlock(block, convRow) {
  const meta = block?.inputMeta || {};
  const agentId = String(meta.agentId || '');
  return {
    blockId: block?.id || '',
    conversationId: block?.conversationId || convRow?.id || '',
    taskTitle: convRow?.title || '',
    title: blockTitleOf(block),
    body: blockBodyOf(block),
    status: String(block?.status || ''),
    branch: String(meta.worktreeBranch || (meta.worktreeId ? `tmf/${meta.worktreeId}` : '')),
    roleLabel: block?.kind === 'group' ? 'PARALLEL' : agentId === 'orch' ? 'ORCH' : 'WORKER',
    blockKind: block?.kind || 'task',
  };
}

function getRow(id) {
  return getDb().prepare('SELECT * FROM board_items WHERE id = ?').get(String(id || '')) || null;
}

function enrichRow(row) {
  if (!row) return null;
  const data = parseData(row.data);
  if (row.kind === 'report' && row.block_id) {
    const block = store.getBlock(row.block_id);
    if (block) {
      const convRow = store.getConversationRow(block.conversationId);
      data.snapshot = snapshotForBlock(block, convRow);
      data.taskTitle = convRow?.title || data.taskTitle || '';
    }
  }
  if (row.kind === 'design') {
    const designId = String(data.designId || row.block_id || '').trim();
    const design = designId ? store.getDesignSummary(designId) : null;
    if (design) data.design = design;
    data.designId = designId;
  }
  if (row.conversation_id) {
    const convRow = store.getConversationRow(row.conversation_id);
    if (convRow) data.taskTitle = convRow.title || data.taskTitle || '';
  }
  return {
    id: row.id,
    projectId: row.project_id,
    conversationId: row.conversation_id || '',
    blockId: row.block_id || '',
    kind: row.kind,
    data,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function listItems(projectId) {
  const rows = getDb().prepare('SELECT * FROM board_items WHERE project_id = ? ORDER BY created_at ASC, rowid ASC').all(String(projectId || ''));
  return rows.map(enrichRow);
}

function createItem(projectId, payload = {}) {
  const project = store.getProject(String(projectId || ''));
  if (!project) throw Object.assign(new Error('project not found'), { status: 404 });
  const kind = String(payload.kind || 'note');
  if (!ITEM_KINDS.has(kind)) throw Object.assign(new Error('unsupported board item kind'), { status: 400 });
  if (kind === 'design') throw Object.assign(new Error('design windows are created automatically by design tools'), { status: 400 });
  let conversationId = String(payload.conversationId || '').trim();
  let blockId = String(payload.blockId || '').trim();
  const data = payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data) ? { ...payload.data } : {};
  if (kind === 'report') {
    if (!blockId) throw Object.assign(new Error('blockId is required for report card'), { status: 400 });
    const block = store.getBlock(blockId);
    if (!block) throw Object.assign(new Error('block not found'), { status: 404 });
    const convRow = store.getConversationRow(block.conversationId);
    if (!convRow || convRow.project_id !== project.id) throw Object.assign(new Error('block not found in project'), { status: 404 });
    conversationId = block.conversationId;
    data.snapshot = snapshotForBlock(block, convRow);
    data.taskTitle = convRow.title || '';
  } else if (conversationId) {
    const convRow = store.getConversationRow(conversationId);
    if (!convRow || convRow.project_id !== project.id) throw Object.assign(new Error('conversation not found in project'), { status: 404 });
  }
  const id = newId('brd');
  const ts = now();
  getDb().prepare('INSERT INTO board_items (id, project_id, conversation_id, block_id, kind, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    id, project.id, conversationId, blockId, kind, JSON.stringify(data), ts, ts
  );
  publishBoard(project.id);
  return enrichRow(getRow(id));
}

function updateItem(itemId, payload = {}) {
  const row = getRow(itemId);
  if (!row) throw Object.assign(new Error('board item not found'), { status: 404 });
  const current = parseData(row.data);
  const patch = payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data) ? payload.data : {};
  const data = { ...current, ...patch };
  if (row.kind === 'design') data.designId = current.designId || row.block_id || data.designId || '';
  getDb().prepare('UPDATE board_items SET data = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(data), now(), row.id);
  publishBoard(row.project_id);
  return enrichRow(getRow(row.id));
}

function deleteItem(itemId) {
  const row = getRow(itemId);
  if (!row) return false;
  if (row.kind === 'design') throw Object.assign(new Error('Close the design review window instead of deleting the design card'), { status: 400 });
  getDb().prepare('DELETE FROM board_items WHERE id = ?').run(row.id);
  publishBoard(row.project_id);
  return true;
}

// Automatically publish one live design card per design on the canvas.
// Reuses the existing card (keeping its canvas position) when the design gets
// a new version, review comment or approval.
function syncDesignCard(designId, options = {}) {
  const design = store.getDesignSummary(String(designId || '').trim());
  if (!design) return null;
  const db = getDb();
  const existing = db.prepare("SELECT * FROM board_items WHERE project_id = ? AND kind = 'design' AND block_id = ? LIMIT 1")
    .get(design.projectId, design.id);
  const ts = now();
  let rowId = '';
  if (existing) {
    const data = parseData(existing.data);
    data.designId = design.id;
    if (!Number.isFinite(Number(data.width))) data.width = 560;
    db.prepare("UPDATE board_items SET conversation_id = ?, data = ?, updated_at = ? WHERE id = ?")
      .run(design.conversationId || existing.conversation_id || '', JSON.stringify(data), ts, existing.id);
    rowId = existing.id;
  } else {
    const count = Number(db.prepare('SELECT COUNT(*) AS n FROM board_items WHERE project_id = ?').get(design.projectId).n) || 0;
    const offset = (count % 6) * 28;
    const data = {
      designId: design.id,
      x: 48 + offset,
      y: 48 + offset,
      width: 560,
    };
    rowId = newId('brd');
    db.prepare("INSERT INTO board_items (id, project_id, conversation_id, block_id, kind, data, created_at, updated_at) VALUES (?, ?, ?, ?, 'design', ?, ?, ?)")
      .run(rowId, design.projectId, design.conversationId || '', design.id, JSON.stringify(data), ts, ts);
  }
  if (options.publish !== false) publishBoard(design.projectId);
  return enrichRow(getRow(rowId));
}

// Closing a design window removes it from the canvas; the design artifact and
// all its versions stay in Too Many Fish's data storage and can be opened again by a new
// design_review call.
function removeDesignCard(designId, options = {}) {
  const id = String(designId || '').trim();
  if (!id) return false;
  const db = getDb();
  const rows = db.prepare("SELECT id, project_id FROM board_items WHERE kind = 'design' AND block_id = ?").all(id);
  if (!rows.length) return false;
  db.prepare("DELETE FROM board_items WHERE kind = 'design' AND block_id = ?").run(id);
  if (options.publish !== false) {
    for (const projectId of new Set(rows.map(row => row.project_id))) publishBoard(projectId);
  }
  return true;
}

function clearProject(projectId) {
  const pid = String(projectId || '');
  const rows = getDb().prepare('SELECT DISTINCT project_id FROM board_items WHERE project_id = ?').all(pid);
  getDb().prepare('DELETE FROM board_items WHERE project_id = ?').run(pid);
  for (const row of rows) publishBoard(row.project_id);
}

function clearItems(projectId, kinds) {
  const project = store.getProject(String(projectId || ''));
  if (!project) throw Object.assign(new Error('project not found'), { status: 404 });
  const requested = (Array.isArray(kinds) ? kinds : []).map(kind => String(kind || '')).filter(kind => ['report', 'note', 'stroke'].includes(kind));
  if (!requested.length) return 0;
  const marks = requested.map(() => '?').join(',');
  const result = getDb().prepare(`DELETE FROM board_items WHERE project_id = ? AND kind IN (${marks})`).run(project.id, ...requested);
  const changes = Number(result.changes) || 0;
  if (changes) publishBoard(project.id);
  return changes;
}

function clearBlocks(blockIds) {
  const ids = (Array.isArray(blockIds) ? blockIds : []).map(id => String(id || '')).filter(Boolean);
  if (!ids.length) return 0;
  const marks = ids.map(() => '?').join(',');
  const rows = getDb().prepare(`SELECT DISTINCT project_id FROM board_items WHERE kind = 'report' AND block_id IN (${marks})`).all(...ids);
  const result = getDb().prepare(`DELETE FROM board_items WHERE kind = 'report' AND block_id IN (${marks})`).run(...ids);
  for (const row of rows) publishBoard(row.project_id);
  return Number(result.changes) || 0;
}

function clearConversation(conversationId) {
  const cid = String(conversationId || '');
  if (!cid) return 0;
  // Report cards and notes are tied to their source task; freehand strokes
  // are project-level marks and stay on the board.
  const rows = getDb().prepare("SELECT DISTINCT project_id FROM board_items WHERE conversation_id = ? AND kind IN ('report', 'note')").all(cid);
  const result = getDb().prepare("DELETE FROM board_items WHERE conversation_id = ? AND kind IN ('report', 'note')").run(cid);
  for (const row of rows) publishBoard(row.project_id);
  return Number(result.changes) || 0;
}

function tailBlockForConversation(conversationId) {
  const blocks = store.listBlocks(conversationId, { compact: true }).filter(block => block
    && block.kind !== 'agent'
    && block.kind !== 'background'
    && block.kind !== 'compact'
    && !block.inputMeta?.threadGroupId);
  blocks.sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0));
  return blocks[blocks.length - 1] || null;
}

// Human annotation -> new requirement appended to the note's source task chain.
function sendNote(itemId) {
  const row = getRow(itemId);
  if (!row || row.kind !== 'note') throw Object.assign(new Error('note not found'), { status: 404 });
  const data = parseData(row.data);
  const text = String(data.text || '').trim();
  if (!text) throw Object.assign(new Error('note text is empty'), { status: 400 });
  const conversationId = String(row.conversation_id || data.conversationId || '').trim();
  if (!conversationId) throw Object.assign(new Error('note has no target task'), { status: 400 });
  const convRow = store.getConversationRow(conversationId);
  if (!convRow) throw Object.assign(new Error('task not found'), { status: 404 });
  const tail = tailBlockForConversation(conversationId);
  const agent = store.listBlocks(conversationId, { compact: true }).find(block => block.kind === 'agent');
  const parentBlockId = tail?.id || agent?.id || null;
  const block = require('./engine').submitBlock({
    conversationId,
    parentBlockId,
    input: text,
    agentId: 'orch',
    sender: { kind: 'user', name: 'User' },
    inputMeta: { requirement: true, question: text },
  });
  const nextData = { ...data, conversationId, sent: true, sentBlockId: block.id, sentAt: Date.now() };
  getDb().prepare('UPDATE board_items SET data = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(nextData), now(), row.id);
  publishBoard(row.project_id);
  return {
    item: enrichRow(getRow(row.id)),
    block,
    conversation: store.getConversation(conversationId),
    projects: store.listProjects(),
  };
}

module.exports = {
  listItems,
  createItem,
  updateItem,
  deleteItem,
  sendNote,
  clearProject,
  clearItems,
  clearConversation,
  clearBlocks,
  syncDesignCard,
  removeDesignCard,
  snapshotForBlock,
  blockTitleOf,
};
