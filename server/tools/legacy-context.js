'use strict';

const fs = require('node:fs');
const path = require('node:path');

function legacyContext(ctx) {
  const sourceDirs = Array.isArray(ctx?.workspaceDirs) && ctx.workspaceDirs.length
    ? ctx.workspaceDirs
    : Array.isArray(ctx?.allowedDirs)
      ? ctx.allowedDirs
      : [];
  const dirs = sourceDirs
    .map(value => String(value || '').trim())
    .filter(Boolean)
    .map(value => path.resolve(value));
  const existing = dirs.find(dir => {
    try { return fs.statSync(dir).isDirectory(); } catch (_) { return false; }
  });
  const allowedDirs = dirs.length ? dirs : [process.cwd()];
  return {
    ...ctx,
    cwd: existing || allowedDirs[0],
    allowedDirs,
    projectDirs: allowedDirs,
    enforceProjectRoots: true,
    projectId: ctx?.projectId || '',
    sessionId: ctx?.conversationId || ctx?.blockId || '',
    sessionTitle: '',
  };
}

module.exports = { legacyContext };
