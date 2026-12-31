'use strict';

// One-time idempotent migration to the unified hierarchical branch names:
//   workspace / Main Chain: yah/ws/<workspaceId>
//   work chain:             yah/ch/<workspaceId>/<chainWorktreeId>
//   worker task:            yah/wk/<workspaceId>/<chainWorktreeId>/<workerWorktreeId>
// Existing legacy branches yah-ws/<id> and yah/<6char> are renamed in place
// and Block inputMeta.worktreeBranch / chainRootId / workspaceId are updated.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const store = require('./store');
const projectLayout = require('./project-layout');
const { getDb } = require('./db/connection');

function git(cwd, args) {
  if (!cwd || !fs.existsSync(cwd)) return { ok: false, status: -1, out: '', text: '' };
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 30000 });
  return {
    ok: !res.error && res.status === 0,
    status: res.status,
    out: String(res.stdout || '').trim(),
    text: String(res.stderr || res.stdout || '').trim(),
  };
}

function branchExists(cwd, branch) {
  if (!cwd || !fs.existsSync(cwd) || !branch) return false;
  return git(cwd, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]).ok;
}

function currentBranch(cwd) {
  if (!cwd || !fs.existsSync(cwd)) return '';
  const res = git(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  return res.ok ? res.out : '';
}

function renameCheckedOutBranch(worktreeDir, oldBranch, newBranch) {
  if (!worktreeDir || !fs.existsSync(worktreeDir) || !oldBranch || oldBranch === newBranch) return false;
  const current = currentBranch(worktreeDir);
  if (current === newBranch) return true;
  if (current === oldBranch) {
    const res = git(worktreeDir, ['branch', '-m', newBranch]);
    if (res.ok) return true;
    // Already exists is fine; keep the target branch name.
    if (branchExists(worktreeDir, newBranch)) return true;
    console.error(`branch migration failed (${oldBranch} -> ${newBranch}) in ${worktreeDir}:`, res.text);
    return false;
  }
  if (branchExists(worktreeDir, oldBranch) && !branchExists(worktreeDir, newBranch)) {
    const res = git(worktreeDir, ['branch', '-m', oldBranch, newBranch]);
    if (res.ok) return true;
    console.error(`branch migration failed (${oldBranch} -> ${newBranch}) in ${worktreeDir}:`, res.text);
  }
  return branchExists(worktreeDir, newBranch);
}

function checkedOutBranches(repoDir) {
  const set = new Set();
  const res = git(repoDir, ['worktree', 'list', '--porcelain']);
  if (!res.ok) return set;
  for (const line of res.out.split(/\r?\n/)) {
    const match = /^branch refs\/heads\/(.+)$/.exec(line.trim());
    if (match) set.add(match[1].trim());
  }
  return set;
}

// Delete legacy flat branches (yah/<6char>, yah-ws/<id>) that are no longer
// checked out anywhere in the repo. Metadata has already been migrated, so any
// remaining legacy branch is an orphan left behind by an old merged worker.
function cleanupLegacyBranches(repoDir, removed) {
  if (!repoDir || !fs.existsSync(repoDir)) return 0;
  const refs = git(repoDir, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']);
  if (!refs.ok) return 0;
  const checkedOut = checkedOutBranches(repoDir);
  let count = 0;
  for (const raw of refs.out.split(/\r?\n/)) {
    const branch = raw.trim();
    if (!branch) continue;
    const legacy = /^yah\/[a-z0-9]{6}$/.test(branch) || branch.startsWith('yah-ws/');
    if (!legacy || checkedOut.has(branch)) continue;
    if (git(repoDir, ['branch', '-D', branch]).ok) {
      count += 1;
      removed.push(branch);
    }
  }
  return count;
}

function migrate() {
  const db = getDb();
  const updateBlockMeta = db.prepare('UPDATE blocks SET input_meta = ? WHERE id = ?');
  let renamedBranches = 0;
  let updatedBlocks = 0;
  const removedLegacyBranches = [];
  const projects = store.listProjects();

  for (const project of projects) {
    if (project.kind === 'rhsi') continue;
    const projects = store.listProjects();
    const projectRoot = projectLayout.workspaceDirFor(project);
    const repoFolder = projectLayout.projectRepoDir(project, projects);
    const cleanupRepos = new Set();
    if (projectRoot) cleanupRepos.add(projectRoot);
    for (const conv of store.listConversations(project.id)) {
      const conversation = { id: conv.id, title: conv.title || '', projectId: project.id };
      const wsDir = projectLayout.conversationWorkspaceDir(project, conversation, projects);
      if (wsDir && fs.existsSync(wsDir)) cleanupRepos.add(wsDir);
      const wsBranch = projectLayout.conversationWorkspaceBranch(conversation);
      const oldWsBranch = `yah-ws/${conv.id}`;
      const branchMap = new Map();
      branchMap.set(oldWsBranch, wsBranch);

      // 1. Workspace branch rename.
      if (wsDir && fs.existsSync(wsDir)) {
        const current = currentBranch(wsDir);
        if (current === oldWsBranch) {
          if (renameCheckedOutBranch(wsDir, oldWsBranch, wsBranch)) renamedBranches += 1;
        } else if (branchExists(wsDir, oldWsBranch) && !branchExists(wsDir, wsBranch)) {
          if (git(wsDir, ['branch', '-m', oldWsBranch, wsBranch]).ok) renamedBranches += 1;
        }
      }

      const blocks = store.listBlocks(conv.id, { includeCompacted: true, compact: true });
      const byId = new Map(blocks.map(block => [block.id, block]));
      const rootAgents = blocks.filter(block => block.kind === 'agent' && !block.parentBlockId
        && !(block.inputMeta?.mainChain || block.inputMeta?.workspaceMain));
      const rootByWorktree = new Map();
      for (const root of rootAgents) {
        const wid = String(root.inputMeta?.worktreeId || '').trim();
        if (!wid) continue;
        const oldBranch = String(root.inputMeta?.worktreeBranch || `yah/${wid}`);
        const semantic = oldBranch.startsWith('yah/req/') || oldBranch.startsWith('yah/pending/') || oldBranch.startsWith('yah/task/');
        const newBranch = semantic ? oldBranch : `yah/ch/${conv.id}/${wid}`;
        rootByWorktree.set(wid, { root, newBranch });
        branchMap.set(oldBranch, newBranch);
        if (semantic) continue;
        const wtDir = path.join(repoFolder, wid);
        if (fs.existsSync(wtDir) && renameCheckedOutBranch(wtDir, oldBranch, newBranch)) renamedBranches += 1;
        else if (branchExists(wsDir, oldBranch) && !branchExists(wsDir, newBranch)) {
          if (git(wsDir, ['branch', '-m', oldBranch, newBranch]).ok) renamedBranches += 1;
        }
      }

      const chainRootOf = block => {
        if (!block) return null;
        if (rootByWorktree.has(String(block.inputMeta?.worktreeId || ''))) return block.inputMeta.worktreeId;
        const explicit = String(block.inputMeta?.chainRootId || '').trim();
        if (explicit) return explicit;
        let cur = block;
        const seen = new Set();
        while (cur && !seen.has(cur.id)) {
          seen.add(cur.id);
          const wid = String(cur.inputMeta?.worktreeId || '').trim();
          if (wid && rootByWorktree.has(wid)) return wid;
          cur = cur.parentBlockId ? byId.get(cur.parentBlockId) : null;
        }
        return '';
      };

      // 2. Worker branch renames (only worktrees that still exist).
      const seenWorktrees = new Set();
      for (const block of blocks) {
        const wid = String(block.inputMeta?.worktreeId || '').trim();
        if (!wid || rootByWorktree.has(wid) || seenWorktrees.has(wid)) continue;
        seenWorktrees.add(wid);
        const chainRootId = chainRootOf(block);
        if (!chainRootId) continue;
        const oldBranch = String(block.inputMeta?.worktreeBranch || `yah/${wid}`);
        if (oldBranch.startsWith('yah/req/') || oldBranch.startsWith('yah/task/') || oldBranch.startsWith('yah/pending/')) continue;
        const newBranch = `yah/wk/${conv.id}/${chainRootId}/${wid}`;
        branchMap.set(oldBranch, newBranch);
        const wtDir = path.join(repoFolder, wid);
        if (fs.existsSync(wtDir) && renameCheckedOutBranch(wtDir, oldBranch, newBranch)) renamedBranches += 1;
      }

      // 3. Metadata update for every Block of the workspace.
      for (const block of blocks) {
        const meta = { ...(block.inputMeta || {}) };
        const before = JSON.stringify(meta);
        const isMain = meta.mainChain === true || meta.workspaceMain === true;
        if (isMain) {
          meta.worktreeBranch = wsBranch;
          meta.workspaceId = conv.id;
        }
        const wid = String(meta.worktreeId || '').trim();
        if (wid) {
          meta.workspaceId = conv.id;
          if (rootByWorktree.has(wid)) {
            meta.worktreeBranch = rootByWorktree.get(wid).newBranch;
            meta.chainRootId = wid;
          } else {
            const chainRootId = chainRootOf(block);
            const currentBranch = String(meta.worktreeBranch || '');
            if (chainRootId && !currentBranch.startsWith('yah/req/') && !currentBranch.startsWith('yah/task/') && !currentBranch.startsWith('yah/pending/')) {
              meta.worktreeBranch = `yah/wk/${conv.id}/${chainRootId}/${wid}`;
              meta.chainRootId = chainRootId;
            } else if (branchMap.has(meta.worktreeBranch)) {
              meta.worktreeBranch = branchMap.get(meta.worktreeBranch);
            }
          }
        } else if (meta.worktreeBranch && branchMap.has(meta.worktreeBranch)) {
          meta.worktreeBranch = branchMap.get(meta.worktreeBranch);
        }
        for (const key of ['mergeTargetBranch', 'mergedBranch', 'targetBranch']) {
          const value = String(meta[key] || '');
          if (value && branchMap.has(value)) meta[key] = branchMap.get(value);
        }
        if (meta.mergedIntoWorkspace && typeof meta.mergedIntoWorkspace === 'object') {
          const branch = String(meta.mergedIntoWorkspace.branch || '');
          if (branch && branchMap.has(branch)) meta.mergedIntoWorkspace.branch = branchMap.get(branch);
        }
        if (meta.forkedFrom && typeof meta.forkedFrom === 'object') {
          const branch = String(meta.forkedFrom.branch || '');
          if (branch && branchMap.has(branch)) meta.forkedFrom.branch = branchMap.get(branch);
        }
        if (JSON.stringify(meta) !== before) {
          updateBlockMeta.run(JSON.stringify(meta), block.id);
          updatedBlocks += 1;
        }
      }
    }
    for (const repoDir of cleanupRepos) cleanupLegacyBranches(repoDir, removedLegacyBranches);
  }
  return { renamedBranches, updatedBlocks, removedLegacyBranches };
}

module.exports = { migrate };
