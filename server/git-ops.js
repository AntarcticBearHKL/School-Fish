'use strict';

// Small synchronous git helpers shared by the worktree pipeline and publish.
// Every call is fail-soft and
// returns structured results; callers decide whether an error is fatal.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function run(cwd, args, options = {}) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: Number(options.timeout) || 60000,
    maxBuffer: 32 * 1024 * 1024,
  });
  const stdout = String(result.stdout || '');
  const stderr = String(result.stderr || '');
  return {
    ok: !result.error && result.status === 0,
    status: result.status,
    stdout,
    stderr,
    error: result.error || null,
    out: stdout.trim(),
    text: (stderr || stdout).trim(),
  };
}

function currentBranch(cwd) {
  const res = run(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  return res.ok ? res.out : '';
}

function revParse(cwd, ref) {
  const res = run(cwd, ['rev-parse', '--verify', '--quiet', String(ref || '')]);
  return res.ok ? res.out : '';
}

function branchExists(cwd, branch) {
  return run(cwd, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]).ok;
}

function isAncestor(cwd, ancestor, descendant) {
  if (!ancestor || !descendant) return false;
  return run(cwd, ['merge-base', '--is-ancestor', ancestor, descendant]).ok;
}

function mergeBase(cwd, refA, refB) {
  if (!refA || !refB) return '';
  const res = run(cwd, ['merge-base', String(refA), String(refB)]);
  return res.ok ? res.out : '';
}

// True when tipRef introduces an actual tree change relative to the common
// ancestor with baseRef. Used so merge publish tasks are not queued for
// history-only commits whose tree is already identical.
function hasBranchChanges(cwd, baseRef, tipRef) {
  if (!baseRef || !tipRef) return false;
  const base = mergeBase(cwd, baseRef, tipRef);
  if (!base) return true;
  const res = run(cwd, ['diff', '--quiet', base, String(tipRef)]);
  if (res.status === 0) return false;
  if (res.status === 1) return true;
  return !isAncestor(cwd, tipRef, baseRef);
}

// Discard tracked/staged changes while keeping untracked local environment
// files (for example local.properties) in place.
function discardTrackedChanges(cwd) {
  return run(cwd, ['reset', '--hard', 'HEAD']);
}

function aheadBehind(cwd, base, tip) {
  if (!base || !tip) return { ahead: 0, behind: 0 };
  const res = run(cwd, ['rev-list', '--left-right', '--count', `${base}...${tip}`]);
  if (!res.ok) return { ahead: 0, behind: 0 };
  const [left, right] = res.out.split(/\s+/).map(value => Number(value) || 0);
  return { ahead: right || 0, behind: left || 0 };
}

function isDirty(cwd) {
  const res = run(cwd, ['status', '--porcelain']);
  return res.ok && !!res.out;
}

function configValue(cwd, key) {
  const res = run(cwd, ['config', '--get', key]);
  return res.ok ? res.out : '';
}

function identityArgs(cwd) {
  const args = [];
  if (!configValue(cwd, 'user.name')) args.push('-c', 'user.name=TMF');
  if (!configValue(cwd, 'user.email')) args.push('-c', 'user.email=tmf@local');
  return args;
}

function mergeHead(cwd) {
  return revParse(cwd, 'MERGE_HEAD');
}

function unmergedFiles(cwd) {
  const res = run(cwd, ['diff', '--name-only', '--diff-filter=U']);
  return res.ok ? res.out.split(/\r?\n/).map(line => line.trim()).filter(Boolean) : [];
}

function hasStagedChanges(cwd) {
  const res = run(cwd, ['diff', '--cached', '--quiet', '--exit-code']);
  return res.status === 1;
}

// Commit every working-tree change (tracked + untracked, respecting ignores).
function commitAll(cwd, message, options = {}) {
  run(cwd, ['add', '-A']);
  if (!hasStagedChanges(cwd) && !options.allowEmpty) return { committed: false, hash: revParse(cwd, 'HEAD') };
  const args = [...identityArgs(cwd), 'commit', '-m', String(message || 'TMF: update')];
  if (options.allowEmpty && !hasStagedChanges(cwd)) args.splice(args.indexOf('commit') + 1, 0, '--allow-empty');
  const res = run(cwd, args);
  if (!res.ok) return { committed: false, error: res.text || 'git commit failed', hash: revParse(cwd, 'HEAD') };
  return { committed: true, hash: revParse(cwd, 'HEAD'), output: res.out };
}

function mergeInto(cwd, ref, options = {}) {
  const args = [...identityArgs(cwd), 'merge', '--no-edit'];
  if (options.message) args.push('-m', String(options.message));
  args.push(String(ref));
  const res = run(cwd, args, { timeout: options.timeout || 90000 });
  const conflicts = !res.ok ? unmergedFiles(cwd) : [];
  const inMerge = !!mergeHead(cwd);
  if (res.ok) return { ok: true, conflict: false, output: res.out, files: [] };
  if (conflicts.length || inMerge) {
    return { ok: false, conflict: true, files: conflicts, output: res.text };
  }
  return { ok: false, conflict: false, files: [], error: res.text || `git merge exited ${res.status}` };
}

function stageAll(cwd) {
  return run(cwd, ['add', '-A']);
}

function filesWithConflictMarkers(cwd, files) {
  const out = [];
  for (const file of files || []) {
    try {
      const full = path.join(cwd, String(file));
      if (!fs.existsSync(full)) continue;
      const stat = fs.statSync(full);
      if (!stat.isFile() || stat.size > 2 * 1024 * 1024) continue;
      const text = fs.readFileSync(full, 'utf8');
      if (/^<{7}(?:\s|$)/m.test(text) && /^={7}$/m.test(text) && /^>{7}(?:\s|$)/m.test(text)) out.push(String(file));
    } catch (_) { /* unreadable/binary files are left to git's index check */ }
  }
  return out;
}

// Stage the files the user/agent resolved and verify no conflicted index
// entries or leftover conflict markers remain.
function checkResolvedConflicts(cwd) {
  const before = unmergedFiles(cwd);
  stageAll(cwd);
  const stillUnmerged = unmergedFiles(cwd);
  const markers = filesWithConflictMarkers(cwd, [...new Set([...before, ...stillUnmerged])]);
  const unmerged = [...new Set([...stillUnmerged, ...markers])];
  return { ok: unmerged.length === 0, unmerged };
}

function commitMerge(cwd, message) {
  if (!mergeHead(cwd)) return { ok: true, committed: false };
  if (unmergedFiles(cwd).length) return { ok: false, error: 'unresolved conflicts remain', unmerged: unmergedFiles(cwd) };
  run(cwd, ['add', '-A']);
  const args = [...identityArgs(cwd), 'commit', '--no-edit'];
  if (message) args.push('-m', String(message));
  const res = run(cwd, args);
  return res.ok ? { ok: true, committed: true, hash: revParse(cwd, 'HEAD') } : { ok: false, error: res.text || 'git commit failed' };
}

function abortMerge(cwd) {
  if (!mergeHead(cwd)) return { ok: true };
  return { ok: run(cwd, ['merge', '--abort']).ok };
}

// Fast-forward the project's fixed main branch without ever forcing. When the
// branch is checked out in the project workspace we merge --ff-only there
// (updating the working tree too); otherwise we atomically advance the ref
// only if it still points at expectedOld (compare-and-swap).
function fastForwardMain(workspace, branch, targetOid, expectedOld) {
  if (!workspace || !branch || !targetOid) return { ok: false, error: 'main branch or target commit missing' };
  const before = revParse(workspace, `refs/heads/${branch}`);
  if (expectedOld && before !== expectedOld) {
    return { ok: false, moved: true, mainBefore: before, error: 'main branch moved' };
  }
  if (!isAncestor(workspace, before, targetOid)) {
    return { ok: false, moved: false, mainBefore: before, error: 'main cannot be fast-forwarded to the worktree branch' };
  }
  const checkedOut = currentBranch(workspace) === branch;
  if (checkedOut) {
    const res = run(workspace, [...identityArgs(workspace), 'merge', '--ff-only', targetOid], { timeout: 90000 });
    const after = revParse(workspace, `refs/heads/${branch}`);
    if (!res.ok || after !== targetOid) {
      return { ok: false, moved: false, mainBefore: before, mainAfter: after, error: res.text || 'Workspace containing the main branch cannot fast-forward (it may have uncommitted changes)' };
    }
    return { ok: true, mainBefore: before, mainAfter: after, checkedOut: true };
  }
  const res = run(workspace, ['update-ref', `refs/heads/${branch}`, targetOid, before]);
  const after = revParse(workspace, `refs/heads/${branch}`);
  if (!res.ok || after !== targetOid) {
    return { ok: false, moved: after !== before, mainBefore: before, mainAfter: after, error: res.text || 'Failed to update the main branch (it may have been changed by another operation)' };
  }
  return { ok: true, mainBefore: before, mainAfter: after, checkedOut: false };
}

module.exports = {
  run, currentBranch, revParse, branchExists, isAncestor, mergeBase, hasBranchChanges, discardTrackedChanges, aheadBehind, isDirty,
  identityArgs, mergeHead, unmergedFiles, stageAll, checkResolvedConflicts, commitAll, mergeInto, commitMerge, abortMerge, fastForwardMain,
};
