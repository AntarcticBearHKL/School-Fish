'use strict';

const { getDb, now, newId, clip, parseObject } = require('./connection');
const { parseSkillContent } = require('./skills');
const names = require('../names');

const STATUSES = ['inbox', 'doing', 'review', 'done'];

function cleanStatus(value, fallback = 'done') {
  const status = String(value || '').trim();
  return STATUSES.includes(status) ? status : fallback;
}

function conversationFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    projectId: row.project_id,
    title: row.title,
    name: row.name || '',
    status: cleanStatus(row.status),
    requirementInput: row.requirement_input || '',
    rhsiScope: row.rhsi_scope || '',
    rhsiMeta: parseObject(row.rhsi_meta, {}),
    chainLimit: Math.max(1, Number(row.chain_limit) || 3),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function getConversationRow(id) {
  return getDb().prepare('SELECT * FROM conversations WHERE id = ?').get(id);
}

function getConversation(id, options = {}) {
  const row = getConversationRow(id);
  if (!row) return null;
  const db = getDb();
  const blocksRepo = require('./blocks');
  const conv = conversationFromRow(row);
  // Compact by default: terminal Blocks ship without their historical process
  // array (live running/waiting Blocks keep it for streaming UI updates).
  const compact = options.compact !== false;
  const blocks = blocksRepo.listBlocks(id, { compact });
  // A running Block can accumulate a very large transcript. Conversation
  // payloads carry only the recent tail plus its absolute process offset; the
  // stream protocol uses absolute indices, and the detail window still fetches
  // the complete Block through its own endpoint.
  if (compact) {
    // Workspace switching only needs a small live preview tail for running
    // Blocks. Full transcripts stay available from the Block detail endpoint.
    const tailLimit = Math.max(8, Number(options.processTail) || 20);
    for (const block of blocks) {
      if (!block || !['running', 'waiting'].includes(block.status)) continue;
      const process = Array.isArray(block.process) ? block.process : [];
      if (process.length > tailLimit) {
        block.processOffset = process.length - tailLimit;
        block.process = process.slice(-tailLimit);
      }
      block.process = block.process.map(item => {
        if (!item || typeof item !== 'object') return item;
        let copy = item;
        if (typeof copy.text === 'string' && copy.text.length > 3000) {
          copy = { ...copy, text: copy.text.slice(-3000) };
        }
        if (typeof copy.output === 'string' && copy.output.length > 1500) {
          if (copy === item) copy = { ...copy };
          copy.output = copy.output.slice(0, 1500);
        }
        if (copy.kind === 'tool_call' && copy.arguments && typeof copy.arguments === 'object') {
          let argsSize = 0;
          try { argsSize = JSON.stringify(copy.arguments).length; } catch (_) { argsSize = 0; }
          if (argsSize > 2500) {
            const args = copy.arguments;
            const compactArgs = {};
            if (Array.isArray(args.commands)) compactArgs.commands = args.commands.map(value => String(value ?? '').slice(0, 500));
            else if (typeof args.command === 'string') compactArgs.command = args.command.slice(0, 500);
            else compactArgs.preview = String(args.preview || '').slice(0, 500);
            copy = { ...copy, arguments: compactArgs };
          }
        }
        return copy;
      });
    }
  }
  const skillMap = {};
  const wanted = new Map();
  for (const block of blocks) {
    for (const ref of block.skills || []) {
      if (!ref?.id) continue;
      const key = `${ref.id}@${Number(ref.version) || 0}`;
      if (!wanted.has(key)) wanted.set(key, { id: ref.id, version: Number(ref.version) || 0 });
    }
  }
  if (wanted.size) {
    const skillIds = [...new Set([...wanted.values()].map(ref => ref.id))];
    const rows = db.prepare(`SELECT * FROM skill_versions WHERE skill_id IN (${skillIds.map(() => '?').join(',')})`).all(...skillIds);
    for (const version of rows) {
      const key = `${version.skill_id}@${version.version}`;
      if (!wanted.has(key) || skillMap[key]) continue;
      skillMap[key] = {
        id: version.skill_id,
        version: version.version,
        name: version.name,
        description: version.description,
        content: parseSkillContent(version.content),
      };
    }
  }
  return { ...conv, blocks, skillVersions: skillMap };
}

function createConversation(projectId, title = '', options = {}) {
  const db = getDb();
  const ts = now();
  const cid = newId('conv');
  const requestedName = String(options?.name || '').trim();
  const name = requestedName && /^[a-z0-9-]+$/i.test(requestedName) && !names.projectNameTaken(projectId, requestedName)
    ? requestedName
    : names.uniqueWorkspaceName(projectId);
  const requestedTitle = String(title || '').trim();
  const finalTitle = requestedTitle || name;
  const status = cleanStatus(options?.status, 'done');
  const requirementInput = String(options?.requirementInput ?? '');
  const rhsiScope = clip(options?.rhsiScope, 80);
  const rhsiMeta = options?.rhsiMeta && typeof options.rhsiMeta === 'object' ? JSON.stringify(options.rhsiMeta) : '{}';
  const rawLimit = Math.floor(Number(options?.chainLimit));
  const chainLimit = Number.isFinite(rawLimit) ? Math.min(20, Math.max(1, rawLimit)) : 3;
  db.prepare('INSERT INTO conversations (id, project_id, title, name, status, requirement_input, rhsi_scope, rhsi_meta, chain_limit, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    cid, projectId, clip(finalTitle, 200), name, status, requirementInput, rhsiScope, rhsiMeta, chainLimit, ts, ts
  );
  return conversationFromRow(getConversationRow(cid));
}

function updateConversationTitle(id, title) {
  getDb().prepare('UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?').run(clip(title, 200), now(), id);
  return conversationFromRow(getConversationRow(id));
}

// Workspaces in normal projects are auto-named with a random noun + 6 digits
// and can never be renamed by the user. Kept as a helper for legacy callers.
function nextWorkspaceTitle(projectId) {
  return names.uniqueWorkspaceName(projectId);
}

function updateConversationStatus(id, status) {
  getDb().prepare('UPDATE conversations SET status = ?, updated_at = ? WHERE id = ?').run(cleanStatus(status), now(), id);
  return conversationFromRow(getConversationRow(id));
}

function updateConversationRequirement(id, input) {
  getDb().prepare('UPDATE conversations SET requirement_input = ?, updated_at = ? WHERE id = ?').run(String(input ?? ''), now(), id);
  return conversationFromRow(getConversationRow(id));
}

function updateConversationChainLimit(id, chainLimit) {
  const raw = Math.floor(Number(chainLimit));
  const limit = Number.isFinite(raw) ? Math.min(20, Math.max(1, raw)) : 3;
  getDb().prepare('UPDATE conversations SET chain_limit = ?, updated_at = ? WHERE id = ?').run(limit, now(), id);
  return conversationFromRow(getConversationRow(id));
}

function listConversationRows(projectId, status = null) {
  const db = getDb();
  if (projectId && status) {
    return db.prepare('SELECT * FROM conversations WHERE project_id = ? AND status = ? ORDER BY created_at ASC').all(projectId, cleanStatus(status));
  }
  if (projectId) {
    return db.prepare('SELECT * FROM conversations WHERE project_id = ? ORDER BY created_at ASC').all(projectId);
  }
  if (status) {
    return db.prepare('SELECT * FROM conversations WHERE status = ? ORDER BY created_at ASC').all(cleanStatus(status));
  }
  return db.prepare('SELECT * FROM conversations ORDER BY created_at ASC').all();
}

function listConversations(projectId, status = null) {
  return listConversationRows(projectId, status).map(conversationFromRow);
}

function deleteConversation(id) {
  getDb().prepare('DELETE FROM conversations WHERE id = ?').run(id);
}

module.exports = {
  STATUSES, cleanStatus,
  getConversationRow, getConversation, createConversation, updateConversationTitle, nextWorkspaceTitle,
  updateConversationStatus, updateConversationRequirement, updateConversationChainLimit,
  listConversationRows, listConversations, deleteConversation,
};
