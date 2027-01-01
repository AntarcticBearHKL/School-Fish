'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const DB_FILE = 'tmf.db';
const INSTALL_ROOT = path.resolve(__dirname, '..', '..');
let dataDir = null;
let db = null;

function defaultDataDir() {
  if (process.env.TMF_DATA_DIR) return path.resolve(process.env.TMF_DATA_DIR);
  return path.join(INSTALL_ROOT, 'data');
}

function open(dir) {
  close();
  dataDir = path.resolve(String(dir || defaultDataDir()));
  fs.mkdirSync(dataDir, { recursive: true });
  db = new DatabaseSync(path.join(dataDir, DB_FILE));
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  return db;
}

function close() {
  if (!db) return;
  try { db.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch (_) {}
  try { db.close(); } catch (_) {}
  db = null;
}

function getDb() {
  if (!db) throw new Error('database is not initialized');
  return db;
}

function dataPath(name) {
  if (!dataDir) {
    dataDir = path.resolve(defaultDataDir());
    fs.mkdirSync(dataDir, { recursive: true });
  }
  return path.join(dataDir, name);
}

function atomicWrite(filePath, text) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  try { fs.renameSync(tmp, filePath); }
  catch (_) {
    fs.copyFileSync(tmp, filePath);
    try { fs.unlinkSync(tmp); } catch (_) {}
  }
}

function now() { return Date.now(); }
function newId(prefix) { return `${prefix}_${crypto.randomUUID().slice(0, 8)}${Date.now().toString(36).slice(-4)}`; }
function str(value, fallback = '') { return value == null ? fallback : String(value); }
function clip(value, max = 0) { const s = str(value); return max > 0 ? s.slice(0, max) : s; }
function parseJson(value, fallback) {
  if (value === undefined || value === null) return fallback;
  try { return JSON.parse(value); } catch (_) { return fallback; }
}
function parseArray(value, fallback = []) {
  const parsed = parseJson(value, fallback);
  return Array.isArray(parsed) ? parsed : fallback;
}
function parseObject(value, fallback = {}) {
  const parsed = parseJson(value, fallback);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : fallback;
}
function hashContent(content) {
  return crypto.createHash('sha256').update(String(content || '')).digest('hex');
}

/* ---------- settings.json ---------- */
function defaultSettings() {
  return { apiKey: '', reasoningEffort: 'low', githubToken: '' };
}
function normalizeSettings(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  let featurePrompts = source.featurePrompts && typeof source.featurePrompts === 'object' ? source.featurePrompts : {};
  try { featurePrompts = require('../feature-prompts').normalizeFeaturePrompts(featurePrompts); } catch (_) {}
  const next = {
    ...source,
    apiKey: str(source.apiKey ?? source.api_key, ''),
    reasoningEffort: str(source.reasoningEffort, 'low') || 'low',
    githubToken: str(source.githubToken ?? source.github_token, '').trim(),
    featurePrompts,
  };
  // The shell runtime is fixed (bundled Git Bash); drop legacy shell options.
  delete next.shellType;
  delete next.shellPath;
  delete next.shell_type;
  delete next.shell_path;
  return next;
}
function loadSettings() {
  const file = dataPath('settings.json');
  try {
    if (fs.existsSync(file)) return normalizeSettings(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch (_) {}
  return defaultSettings();
}
function saveSettings(next) {
  const normalized = normalizeSettings(next);
  atomicWrite(dataPath('settings.json'), `${JSON.stringify(normalized, null, 2)}\n`);
  return normalized;
}

module.exports = {
  open, close, getDb, dataPath, atomicWrite,
  now, newId, str, clip, parseJson, parseArray, parseObject, hashContent,
  loadSettings, saveSettings,
};
