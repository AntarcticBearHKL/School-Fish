'use strict';

// Workspace-confined path resolution for the read/edit/write tools.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { workspace } = require('./common');

function norm(value) {
  const resolved = path.resolve(String(value || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function insideOrEqual(root, target) {
  const rel = path.relative(norm(root), norm(target));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function expandHome(raw) {
  let value = String(raw || '').trim();
  if (value === '~' || value.startsWith('~/') || value.startsWith('~\\')) {
    value = path.join(os.homedir(), value.slice(1));
  }
  if (/^file:\/\//i.test(value)) {
    try { value = fileURLToPath(value); } catch (_) {}
  }
  return value;
}

function realOrResolved(value) {
  const resolved = path.resolve(String(value || ''));
  try {
    return fs.realpathSync.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
  } catch (_) {
    return resolved;
  }
}

function nearestExistingAncestor(target) {
  let current = path.resolve(String(target || ''));
  while (true) {
    if (fs.existsSync(current)) return current;
    const parent = path.dirname(current);
    if (!parent || parent === current) return current;
    current = parent;
  }
}

function resolveWorkspacePath(ctx, rawPath, { mustExist = false, kind = 'file' } = {}) {
  const raw = expandHome(rawPath);
  if (!raw) throw new Error('path is required');
  const roots = (Array.isArray(ctx?.workspaceDirs) ? ctx.workspaceDirs : [])
    .map(dir => String(dir || '').trim())
    .filter(Boolean)
    .map(dir => path.resolve(dir));
  if (!roots.length) {
    const base = workspace(ctx);
    roots.push(path.resolve(base));
  }
  const base = workspace(ctx);
  const target = path.resolve(base, raw);
  if (!roots.some(root => insideOrEqual(root, target))) {
    throw new Error(`path is outside the workspace: ${raw}`);
  }
  const realRoots = roots.map(realOrResolved);
  const existingForRealCheck = mustExist ? target : nearestExistingAncestor(target);
  if (existingForRealCheck && fs.existsSync(existingForRealCheck)) {
    const realExisting = realOrResolved(existingForRealCheck);
    if (!realRoots.some(root => insideOrEqual(root, realExisting))) {
      throw new Error(`path resolves outside the workspace: ${raw}`);
    }
  }
  const exists = fs.existsSync(target);
  if (mustExist && !exists) {
    const error = new Error(`ENOENT: no such ${kind}: ${raw}`);
    error.code = 'ENOENT';
    throw error;
  }
  if (exists) {
    let stat = null;
    try { stat = fs.lstatSync(target); } catch (_) {}
    if (kind === 'file' && stat && stat.isDirectory()) {
      const error = new Error(`EISDIR: ${raw} is a directory`);
      error.code = 'EISDIR';
      throw error;
    }
  }
  return { absolutePath: target, spelling: String(rawPath || raw), exists };
}

module.exports = { resolveWorkspacePath, insideOrEqual, realOrResolved };
