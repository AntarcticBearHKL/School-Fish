'use strict';

// Project long-term memory: a tiny file-based JSON document store.
// Each entry lives in its own JSON file under the project's memory folder:
//   <dataDir>/memory/<project folder>/long-memory/<entryId>.json
// Later tools can build CRUD operations on top of this module.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const store = require('./store');
const projectLayout = require('./project-layout');

const ROOT_DIR = 'long-memory';
const ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;

function httpError(message, status) {
  return Object.assign(new Error(message), { status });
}

function safeEntryId(entryId) {
  const raw = String(entryId || '').trim();
  if (!ID_PATTERN.test(raw)) throw httpError('invalid long-term memory entry id', 400);
  return raw;
}

function newEntryId() {
  return `lm_${crypto.randomUUID().slice(0, 8)}${Date.now().toString(36).slice(-4)}`;
}

function projectDir(projectId) {
  const project = store.getProject(String(projectId || '').trim());
  if (!project) throw httpError('project not found', 404);
  const paths = projectLayout.pathsForProject(project, store.listProjects());
  return path.join(paths.memoryDir, ROOT_DIR);
}

function entryFile(projectId, entryId) {
  return path.join(projectDir(projectId), `${safeEntryId(entryId)}.json`);
}

function normalizeEntry(value, fallbackId = '') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const entry = { ...value };
  if (!entry.id) entry.id = fallbackId;
  if (!ID_PATTERN.test(String(entry.id || ''))) return null;
  return entry;
}

function writeEntryFile(projectId, entry) {
  const dir = projectDir(projectId);
  fs.mkdirSync(dir, { recursive: true });
  const file = entryFile(projectId, entry.id);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(entry, null, 2)}\n`, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (_) {
    fs.copyFileSync(tmp, file);
    try { fs.unlinkSync(tmp); } catch (_) {}
  }
  return entry;
}

function listEntries(projectId) {
  const dir = projectDir(projectId);
  let names = [];
  try { names = fs.readdirSync(dir); } catch (_) { return []; }
  const entries = [];
  for (const name of names) {
    if (!name.endsWith('.json') || name.startsWith('.')) continue;
    try {
      const parsed = normalizeEntry(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')), name.slice(0, -5));
      if (parsed) entries.push(parsed);
    } catch (_) { /* ignore unreadable or half-written JSON files */ }
  }
  entries.sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0) || String(a.id).localeCompare(String(b.id)));
  return entries;
}

function getEntry(projectId, entryId) {
  try {
    return normalizeEntry(JSON.parse(fs.readFileSync(entryFile(projectId, entryId), 'utf8')), String(entryId || '').trim());
  } catch (_) {
    return null;
  }
}

function createEntry(projectId, data = {}) {
  const input = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  const id = input.id ? safeEntryId(input.id) : newEntryId();
  if (getEntry(projectId, id)) throw httpError(`long-term memory entry already exists: ${id}`, 409);
  const ts = Date.now();
  const createdAt = Number.isFinite(Number(input.createdAt)) && Number(input.createdAt) > 0 ? Number(input.createdAt) : ts;
  const entry = { ...input, id, createdAt, updatedAt: ts };
  return writeEntryFile(projectId, entry);
}

function updateEntry(projectId, entryId, patch = {}) {
  const id = safeEntryId(entryId);
  const existing = getEntry(projectId, id);
  if (!existing) throw httpError('long-term memory entry not found', 404);
  const changes = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {};
  const entry = {
    ...existing,
    ...changes,
    id: existing.id,
    createdAt: existing.createdAt || Date.now(),
    updatedAt: Date.now(),
  };
  return writeEntryFile(projectId, entry);
}

function deleteEntry(projectId, entryId) {
  try {
    fs.unlinkSync(entryFile(projectId, entryId));
    return true;
  } catch (_) {
    return false;
  }
}

function clearProject(projectId) {
  try {
    fs.rmSync(projectDir(projectId), { recursive: true, force: true });
    return true;
  } catch (_) {
    return false;
  }
}

module.exports = {
  ROOT_DIR,
  projectDir,
  listEntries,
  getEntry,
  createEntry,
  updateEntry,
  deleteEntry,
  clearProject,
};
