'use strict';

const fs = require('node:fs');
const path = require('node:path');

const MAX_OUTPUT = 60000;

function text(value) { return value == null ? '' : String(value); }
function workspace(ctx) {
  const harborWorkspace = String(ctx?.harbor?.workspace || '').trim();
  if (harborWorkspace) return harborWorkspace;
  const dirs = Array.isArray(ctx?.workspaceDirs) ? ctx.workspaceDirs : [];
  const first = dirs.find(d => { try { return fs.statSync(d).isDirectory(); } catch (_) { return false; } });
  return first ? path.resolve(first) : process.cwd();
}
function resolvePath(ctx, input) {
  const raw = String(input ?? '').trim();
  if (!raw) throw new Error('path is required');
  const base = workspace(ctx);
  return path.resolve(base, raw);
}
function isInside(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}
function assertInside(ctx, target) {
  const roots = (Array.isArray(ctx?.workspaceDirs) ? ctx.workspaceDirs : []).filter(Boolean).map(d => path.resolve(d));
  if (!roots.length) return;
  const resolved = path.resolve(target);
  if (!roots.some(root => isInside(root, resolved))) {
    throw new Error(`path is outside project directories: ${resolved}`);
  }
}
function truncate(textValue, max = MAX_OUTPUT) {
  const s = String(textValue ?? '');
  if (s.length <= max) return s;
  return `${s.slice(0, max)}\n… [truncated ${s.length - max} chars]`;
}

module.exports = {
  MAX_OUTPUT,
  text,
  workspace,
  resolvePath,
  assertInside,
  truncate,
};
