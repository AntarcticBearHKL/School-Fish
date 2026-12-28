'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { workspace, assertInside } = require('./common');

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
    return {
      summary: text(value.summary, 300) || contentSummary(content, key),
      content,
      category: text(value.category, 80) || inferCategory(key),
      tags: normalizeTags(value.tags).length ? normalizeTags(value.tags) : key.split(/[-_.\s]+/).filter(Boolean).slice(0, 8),
      format: normalizeFormat(value.format) || 'markdown',
      updatedAt: Number(value.updatedAt) || Date.now(),
    };
  }
  const content = contentText(value);
  return {
    summary: contentSummary(content, key),
    content,
    category: inferCategory(key),
    tags: key.split(/[-_.\s]+/).filter(Boolean).slice(0, 8),
    format: typeof value === 'string' ? 'text' : 'json',
    updatedAt: Date.now(),
  };
}

function knowledgeFile(ctx) {
  const root = workspace(ctx);
  assertInside(ctx, root);
  let dir = path.join(root, '.yah');
  try {
    const existing = fs.lstatSync(dir);
    if (existing.isSymbolicLink() || !existing.isDirectory()) dir = path.join(root, '.yah');
  } catch (_) {}
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, 'knowledge.json');
}

function readData(ctx) {
  try {
    const parsed = JSON.parse(fs.readFileSync(knowledgeFile(ctx), 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (_) { return {}; }
}

function writeData(ctx, data) {
  const file = knowledgeFile(ctx);
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  try { fs.renameSync(temp, file); } catch (_) { fs.copyFileSync(temp, file); fs.unlinkSync(temp); }
}

function normalizeKey(value) {
  const key = text(value, 160);
  if (!key) throw new Error('key is required');
  if (/[\u0000-\u001f]/.test(key)) throw new Error('key cannot contain control characters');
  return key;
}

function knowledgeGet(args = {}, ctx) {
  try {
    const data = readData(ctx);
    const key = text(args.key || args.id, 160);
    if (!key) return JSON.stringify({ ok: true, entries: data }, null, 2);
    const entry = data[key] || null;
    return JSON.stringify({ ok: true, key, entry }, null, 2);
  } catch (error) {
    return `tool error: ${error.message}`;
  }
}

function knowledgeUpdate(args = {}, ctx) {
  try {
    const key = normalizeKey(args.key || args.id);
    const data = readData(ctx);
    const entry = normalizeEntry(key, parseValue(args));
    data[key] = entry;
    writeData(ctx, data);
    return JSON.stringify({ ok: true, key, entry }, null, 2);
  } catch (error) {
    return `tool error: ${error.message}`;
  }
}

function knowledgeDelete(args = {}, ctx) {
  try {
    const key = normalizeKey(args.key || args.id);
    const data = readData(ctx);
    const existed = Object.prototype.hasOwnProperty.call(data, key);
    if (existed) {
      delete data[key];
      writeData(ctx, data);
    }
    return JSON.stringify({ ok: true, key, deleted: existed }, null, 2);
  } catch (error) {
    return `tool error: ${error.message}`;
  }
}

module.exports = { knowledgeGet, knowledgeUpdate, knowledgeDelete };
