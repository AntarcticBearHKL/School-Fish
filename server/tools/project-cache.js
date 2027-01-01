'use strict';

const fs = require('node:fs');
const path = require('node:path');

const SFH_DIR = '.sfh';
const IGNORE_TEXT = '*\n';

function isDirectory(target) {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function ensureSfhDir(directory) {
  const raw = String(directory || '').trim();
  if (!raw) return null;
  const root = path.resolve(raw);
  if (!isDirectory(root)) return null;
  const dir = path.join(root, SFH_DIR);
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

function ensureSfhDirs(directories) {
  const out = [];
  const seen = new Set();
  for (const directory of Array.isArray(directories) ? directories : []) {
    const dir = ensureSfhDir(directory);
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    out.push(dir);
  }
  return out;
}

function firstExistingSfh(directories) {
  for (const directory of Array.isArray(directories) ? directories : []) {
    const dir = ensureSfhDir(directory);
    if (dir) return dir;
  }
  return null;
}

function cacheDir(context, ...parts) {
  let base =
    context?.cacheDir ||
    firstExistingSfh(context?.projectDirs) ||
    firstExistingSfh(context?.allowedDirs);
  if (!base) {
    base = path.join(require('node:os').tmpdir(), 'sfh-cache');
  }
  base = path.resolve(String(base));
  const dir = parts.length > 0 ? path.join(base, ...parts) : base;
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

module.exports = {
  ensureSfhDir,
  ensureSfhDirs,
  cacheDir,
};
