'use strict';

// Workspace-confined delete tool. Deletes files/directories only inside the
// current Block workspace/worktree; paths outside, the workspace root itself,
// and .git are rejected. This avoids shell deletion approvals for ordinary
// cleanup inside the workspace.
const fs = require('node:fs');
const path = require('node:path');
const { workspace } = require('./common');

function norm(value) {
  const resolved = path.resolve(String(value || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isInside(root, target) {
  const rel = path.relative(norm(root), norm(target));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function isSamePath(root, target) {
  return norm(root) === norm(target);
}

function realPath(value) {
  try { return fs.realpathSync.native ? fs.realpathSync.native(value) : fs.realpathSync(value); } catch (_) { return ''; }
}

function deletePathsTool() {
  return {
    name: 'delete_paths',
    description: 'Delete files or directories inside the current workspace/worktree. Paths outside the workspace, the workspace root itself, and .git are rejected. Use this instead of shell rm/del/rmdir/Remove-Item for workspace cleanup.',
    parameters: {
      type: 'object',
      properties: {
        paths: {
          type: 'array',
          description: 'Paths to delete (relative to the workspace or absolute paths that resolve inside it)',
          items: { type: 'string' },
        },
      },
      required: ['paths'],
    },
    parallelSafe: false,
    requiresApproval: false,
    timeoutMs: 60000,
    async execute(args, ctx) {
      const rawPaths = Array.isArray(args?.paths) ? args.paths : [];
      if (!rawPaths.length) throw new Error('paths must be a non-empty array');
      const roots = (Array.isArray(ctx?.workspaceDirs) ? ctx.workspaceDirs : [])
        .map(dir => String(dir || '').trim())
        .filter(Boolean)
        .map(dir => path.resolve(dir));
      if (!roots.length) throw new Error('workspace directory is not available');
      const base = workspace(ctx);
      const realRoots = roots.map(root => realPath(root) || root);
      const out = { ok: true, deleted: [], missing: [], rejected: [], errors: [] };
      for (const rawPath of rawPaths) {
        const raw = String(rawPath ?? '').trim();
        if (!raw) {
          out.rejected.push({ path: rawPath, reason: 'empty path' });
          continue;
        }
        const target = path.resolve(base, raw);
        const lexicalRoot = roots.find(root => norm(root) === norm(target) || isInside(root, target));
        if (!lexicalRoot) {
          out.rejected.push({ path: raw, reason: 'path is outside the workspace' });
          continue;
        }
        if (roots.some(root => isSamePath(root, target))) {
          out.rejected.push({ path: raw, reason: 'cannot delete the workspace root itself' });
          continue;
        }
        const relative = path.relative(path.resolve(lexicalRoot), target).replace(/\\/g, '/');
        if (relative === '.git' || relative.startsWith('.git/')) {
          out.rejected.push({ path: raw, reason: 'cannot delete .git' });
          continue;
        }
        const parent = path.dirname(target);
        const realParent = realPath(parent);
        if (!realParent) {
          if (!fs.existsSync(target)) {
            out.missing.push(raw);
            continue;
          }
          out.rejected.push({ path: raw, reason: 'parent directory cannot be resolved safely' });
          continue;
        }
        if (!realRoots.some(root => norm(root) === norm(realParent) || isInside(root, realParent))) {
          out.rejected.push({ path: raw, reason: 'path resolves outside the workspace' });
          continue;
        }
        if (!fs.existsSync(target)) {
          out.missing.push(raw);
          continue;
        }
        try {
          fs.rmSync(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 80 });
          out.deleted.push(raw);
        } catch (error) {
          out.errors.push({ path: raw, error: String(error?.message || error) });
        }
      }
      if (out.rejected.length || out.errors.length) out.ok = false;
      return out;
    },
  };
}

module.exports = { deletePathsTool };
