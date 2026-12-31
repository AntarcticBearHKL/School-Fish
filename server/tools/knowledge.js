'use strict';

// Project knowledge tools. Entries are stored in the shared YAH SQLite
// database per project and are visible to every workspace, chain and agent.
// They never write into repository files.
const store = require('../store');

function text(value, limit = 4000) {
  return String(value ?? '').trim().slice(0, limit);
}

function oneLine(value, limit = 180) {
  const plain = String(value ?? '').replace(/\s+/g, ' ').trim();
  return plain.length > limit ? `${plain.slice(0, limit)}…` : plain;
}

function inferCategory(key) {
  const value = String(key || '').toLowerCase();
  if (/(overview|project|readme|intro)/.test(value)) return 'overview';
  if (/(arch|design|structure|layout)/.test(value)) return 'architecture';
  if (/(command|cli|shell|script|build)/.test(value)) return 'commands';
  if (/(convention|style|rule|quirk|workflow|process)/.test(value)) return 'conventions';
  if (/(server|service|runtime|http|deploy)/.test(value)) return 'runtime';
  if (/(status|current|progress|todo)/.test(value)) return 'status';
  if (/(cache|storage|directory|path)/.test(value)) return 'storage';
  return 'general';
}

function normalizeTags(value) {
  const source = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
  return source.map(item => text(item, 60)).filter(Boolean).slice(0, 20);
}

function normalizeFormat(value) {
  const format = text(value, 20).toLowerCase();
  return ['markdown', 'json', 'text'].includes(format) ? format : '';
}

function contentText(value) {
  if (typeof value === 'string') return text(value, 64000);
  try { return text(JSON.stringify(value ?? '', null, 2), 64000); } catch (_) { return text(String(value ?? ''), 64000); }
}

function contentSummary(content, fallback = '') {
  const plain = String(content || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  return oneLine(plain, 120) || fallback;
}

function parseValue(args = {}) {
  if (Object.prototype.hasOwnProperty.call(args, 'data')) return args.data;
  if (['summary', 'content', 'category', 'tags', 'format'].some(key => Object.prototype.hasOwnProperty.call(args, key))) {
    const out = {};
    for (const field of ['summary', 'content', 'category', 'tags', 'format']) {
      if (Object.prototype.hasOwnProperty.call(args, field)) out[field] = args[field];
    }
    return out;
  }
  const raw = args.value;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try { return JSON.parse(trimmed); } catch (_) { return raw; }
    }
  }
  return raw;
}

function normalizeEntry(key, value) {
  if (value && typeof value === 'object' && !Array.isArray(value) && ['summary', 'content', 'value'].some(k => Object.prototype.hasOwnProperty.call(value, k))) {
    const content = contentText(value.content ?? value.value ?? '');
    const tags = normalizeTags(value.tags);
    return {
      summary: text(value.summary, 300) || contentSummary(content, key),
      content,
      category: text(value.category, 80) || inferCategory(key),
      tags: tags.length ? tags : key.split(/[-_.\s]+/).filter(Boolean).slice(0, 8),
      format: normalizeFormat(value.format) || 'markdown',
    };
  }
  const content = contentText(value);
  return {
    summary: contentSummary(content, key),
    content,
    category: inferCategory(key),
    tags: key.split(/[-_.\s]+/).filter(Boolean).slice(0, 8),
    format: typeof value === 'string' ? 'text' : 'json',
  };
}

function normalizeKey(value) {
  const key = text(value, 160);
  if (!key) throw new Error('key is required');
  if (/[\u0000-\u001f]/.test(key)) throw new Error('key cannot contain control characters');
  return key;
}

function resolveProjectId(ctx) {
  let projectId = String(ctx?.projectId || '').trim();
  if (projectId) return projectId;
  const conversationId = String(ctx?.conversationId || '').trim();
  if (conversationId) {
    const row = store.getConversationRow(conversationId);
    if (row?.project_id) return String(row.project_id);
  }
  throw new Error('project context is required for shared project knowledge');
}

function knowledgeGet(args = {}, ctx) {
  try {
    const projectId = resolveProjectId(ctx);
    const key = text(args.key || args.id, 160);
    if (!key) return JSON.stringify({ ok: true, entries: store.getProjectKnowledgeMap(projectId) }, null, 2);
    const entry = store.getProjectKnowledge(projectId, key);
    const publicEntry = entry ? store.publicEntry(entry) : null;
    return JSON.stringify({ ok: true, key, entry: publicEntry }, null, 2);
  } catch (error) {
    return `tool error: ${error.message}`;
  }
}

function knowledgeUpdate(args = {}, ctx) {
  try {
    const projectId = resolveProjectId(ctx);
    const key = normalizeKey(args.key || args.id);
    const entry = normalizeEntry(key, parseValue(args));
    const saved = store.upsertProjectKnowledge({
      projectId,
      key,
      ...entry,
      updatedAt: Date.now(),
      updatedBy: String(ctx?.agentId || '').trim(),
      sourceBlockId: String(ctx?.blockId || '').trim(),
      sourceConversationId: String(ctx?.conversationId || '').trim(),
    });
    return JSON.stringify({ ok: true, key, entry: store.publicEntry(saved) }, null, 2);
  } catch (error) {
    return `tool error: ${error.message}`;
  }
}

function knowledgeDelete(args = {}, ctx) {
  try {
    const projectId = resolveProjectId(ctx);
    const key = normalizeKey(args.key || args.id);
    const deleted = store.deleteProjectKnowledge(projectId, key);
    return JSON.stringify({ ok: true, key, deleted }, null, 2);
  } catch (error) {
    return `tool error: ${error.message}`;
  }
}

module.exports = { knowledgeGet, knowledgeUpdate, knowledgeDelete };
