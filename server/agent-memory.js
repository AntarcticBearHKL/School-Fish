'use strict';

// Each agent has its own memory folder under <dataDir>/agent/<agentId>/.
// The agent Memory window lists that folder and reads one file at a time.
const fs = require('node:fs');
const path = require('node:path');
const store = require('./store');

const MAX_ENTRIES = 500;
const MAX_READ_BYTES = 512 * 1024;

function safeAgentId(agentId) {
  const id = String(agentId || '').trim();
  if (!/^[A-Za-z0-9._-]+$/.test(id) || id === '.' || id === '..') {
    throw Object.assign(new Error('invalid agent id'), { status: 400 });
  }
  return id;
}

function rootDir(agentId) {
  return path.resolve(store.dataPath('agent'), safeAgentId(agentId));
}

function ensureRoot(agentId) {
  const root = rootDir(agentId);
  fs.mkdirSync(root, { recursive: true });
  return root;
}

function listEntries(agentId) {
  const root = ensureRoot(agentId);
  const entries = [];
  const walk = (dir, top = false) => {
    if (entries.length >= MAX_ENTRIES) return;
    let items = [];
    try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    items.sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) {
      if (entries.length >= MAX_ENTRIES) return;
      if (item.name.startsWith('.')) continue;
      const full = path.join(dir, item.name);
      if (item.isDirectory()) {
        // tools/ holds the agent's Python tools and is shown in the Tools tab.
        if (top && item.name === 'tools') continue;
        walk(full, false);
        continue;
      }
      try {
        const stat = fs.statSync(full);
        entries.push({
          path: path.relative(root, full).split(path.sep).join('/'),
          name: item.name,
          size: stat.size,
          updatedAt: stat.mtimeMs,
        });
      } catch (_) { /* skip unreadable files */ }
    }
  };
  walk(root, true);
  return entries;
}

function readEntry(agentId, relativePath) {
  const raw = String(relativePath || '').replace(/\\/g, '/').trim();
  if (!raw) throw Object.assign(new Error('path is required'), { status: 400 });
  const root = ensureRoot(agentId);
  const target = path.resolve(root, raw);
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw Object.assign(new Error('invalid path'), { status: 400 });
  }
  let stat = null;
  try { stat = fs.statSync(target); } catch (_) { /* handled below */ }
  if (!stat || !stat.isFile()) throw Object.assign(new Error('agent memory file not found'), { status: 404 });
  const content = fs.readFileSync(target, 'utf8').slice(0, MAX_READ_BYTES);
  return {
    path: raw,
    name: path.basename(target),
    size: stat.size,
    updatedAt: stat.mtimeMs,
    content,
  };
}

module.exports = { rootDir, ensureRoot, safeAgentId, listEntries, readEntry };
