'use strict';

const fs = require('node:fs');
const path = require('node:path');

const TMF_DIR = '.tmf';
const IGNORE_TEXT = '*\n';

function isDirectory(target) {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function ensureTmfDir(directory) {
  const raw = String(directory || '').trim();
  if (!raw) return null;
  const root = path.resolve(raw);
  if (!isDirectory(root)) return null;
  const dir = path.join(root, TMF_DIR);
  try {
    const existing = fs.lstatSync(dir);
    if (existing.isSymbolicLink() || !existing.isDirectory()) return null;
  } catch {
    /* not created yet */
  }
  fs.mkdirSync(dir, { recursive: true });
  try {
    const ignore = path.join(dir, '.gitignore');
    if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, IGNORE_TEXT, 'utf8');
  } catch {
    /* best effort */
  }
  return dir;
}

function ensureTmfDirs(directories) {
  const out = [];
  const seen = new Set();
  for (const directory of Array.isArray(directories) ? directories : []) {
    const dir = ensureTmfDir(directory);
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    out.push(dir);
  }
  return out;
}

function firstExistingTmf(directories) {
  for (const directory of Array.isArray(directories) ? directories : []) {
    const dir = ensureTmfDir(directory);
    if (dir) return dir;
  }
  return null;
}

function cacheDir(context, ...parts) {
  let base =
    context?.cacheDir ||
    firstExistingTmf(context?.projectDirs) ||
    firstExistingTmf(context?.allowedDirs);
  if (!base) {
    base = path.join(require('node:os').tmpdir(), 'tmf-cache');
  }
  base = path.resolve(String(base));
  const dir = parts.length > 0 ? path.join(base, ...parts) : base;
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

module.exports = {
  ensureTmfDir,
  ensureTmfDirs,
  cacheDir,
};
