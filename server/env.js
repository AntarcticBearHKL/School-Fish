'use strict';

const fs = require('node:fs');
const path = require('node:path');

function isDirectory(dir) {
  try { return fs.statSync(dir).isDirectory(); } catch (_) { return false; }
}

function normalizeEnv(raw) {
  let source = [];
  if (Array.isArray(raw)) source = raw;
  else if (raw && typeof raw === 'object') source = Object.entries(raw).map(([key, value]) => ({ key, value }));
  const out = [];
  const index = new Map();
  for (const item of source) {
    if (!item || typeof item !== 'object') continue;
    const key = String(item.key ?? item.name ?? '').trim().slice(0, 64);
    if (!key) continue;
    const value = String(item.value ?? '').slice(0, 8000);
    if (index.has(key)) {
      out[index.get(key)].value = value;
      continue;
    }
    index.set(key, out.length);
    out.push({ key, value });
  }
  return out;
}

function validateEnv(input) {
  const source = Array.isArray(input)
    ? input
    : input && typeof input === 'object'
      ? Object.entries(input).map(([key, value]) => ({ key, value }))
      : [];
  const out = [];
  const seen = new Set();
  for (const item of source) {
    if (!item || typeof item !== 'object') continue;
    const rawKey = String(item.key ?? item.name ?? '').trim();
    const rawValue = String(item.value ?? '').trim();
    if (!rawKey && !rawValue) continue;
    if (!rawKey) throw Object.assign(new Error('Variable name cannot be empty'), { status: 400 });
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(rawKey)) {
      throw Object.assign(new Error(`Variable name may only contain letters, digits, underscores, dots, or hyphens: ${rawKey}`), { status: 400 });
    }
    if (seen.has(rawKey)) throw Object.assign(new Error(`Duplicate variable name: ${rawKey}`), { status: 400 });
    seen.add(rawKey);
    out.push({ key: rawKey, value: rawValue.slice(0, 8000) });
  }
  return out;
}

function defaultEnvForProject(project) {
  const dirs = (Array.isArray(project?.directories) ? project.directories : [])
    .map(value => String(value || '').trim())
    .filter(Boolean);
  const existing = dirs.find(isDirectory);
  const workspace = existing ? path.resolve(existing) : process.cwd();
  const dirsText = dirs.length ? dirs.join('; ') : workspace;
  return [
    { key: 'project_name', value: String(project?.name || '') },
    { key: 'project_dirs', value: dirsText },
    { key: 'workspace', value: workspace },
    { key: 'platform', value: process.platform },
    // Main development branch used when creating a new canvas worktree.
    // Defaults to main; can be changed to dev or any existing branch.
    { key: 'TMF_MAIN_BRANCH', value: 'main' },
  ];
}

function mergeDefaultEnv(env, project) {
  const current = normalizeEnv(env);
  const seen = new Set(current.map(item => item.key));
  const out = [...current];
  for (const item of defaultEnvForProject(project)) {
    if (seen.has(item.key)) continue;
    seen.add(item.key);
    out.push(item);
  }
  return out;
}

module.exports = { normalizeEnv, validateEnv, defaultEnvForProject, mergeDefaultEnv };
