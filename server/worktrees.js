'use strict';

// Git worktrees for Agent nodes / parallel branches.
//
// Layout under YAH's repo root (default <install>/repo, override YAH_REPO_DIR):
//   repo/<project-folder>/<6-char-id>/
//
// Rules:
//   - Every Agent node owns a worktree + branch (yah/<id>).
//   - A task Block that is the first/only child of its parent continues the
//     parent's worktree ("left subtree" chain stays in one working directory).
//   - Any additional sibling branch (or an explicit forkWorktree/subagent
//     creation) forks a new git branch from the parent worktree's current state
//     and creates a new worktree for it.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const projectLayout = require('./project-layout');
const store = require('./store');
const gitOps = require('./git-ops');

const ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
const ID_LENGTH = 6;
const BRANCH_PREFIX = 'yah/';
const WORKSPACE_BRANCH_PREFIX = projectLayout.WORKSPACE_BRANCH_PREFIX;
const MAX_ID_ATTEMPTS = 256;

function repoRoot() {
  return projectLayout.repoRoot();
}

function projectRepoDir(project, projects = []) {
  return projectLayout.projectRepoDir(project, projects);
}

function worktreePath(project, projects, worktreeId) {
  return path.join(projectRepoDir(project, projects), String(worktreeId || ''));
}

function mergeTargetMeta(meta) {
  const id = String(meta?.mergeTargetWorktreeId || '').trim();
  if (!id) return {};
  return {
    mergeTargetWorktreeId: id,
    mergeTargetBranch: String(meta?.mergeTargetBranch || '').trim() || branchNameFor(id),
  };
}

function branchNameFor(worktreeId) {
  return `${BRANCH_PREFIX}${worktreeId}`;
}

function workspaceBranchFor(conversation) {
  return projectLayout.conversationWorkspaceBranch(conversation);
}

// Remove a directory tree without ever traversing directory junctions /
// symlinks (workspace directories link ignored resources such as node_modules
// from the full project checkout).
function safeRemovePath(target) {
  if (!target) return;
  let stat = null;
  try { stat = fs.lstatSync(target); } catch (_) { return; }
  if (stat.isSymbolicLink()) {
    try { fs.rmdirSync(target); return; } catch (_) {}
    try { fs.unlinkSync(target); return; } catch (_) {}
    try { fs.rmSync(target, { force: true }); } catch (_) {}
    return;
  }
  if (stat.isDirectory()) {
    let entries = [];
    try { entries = fs.readdirSync(target); } catch (_) { entries = []; }
    for (const name of entries) safeRemovePath(path.join(target, name));
    try { fs.rmdirSync(target); } catch (_) {
      try { fs.rmSync(target, { recursive: true, force: true }); } catch (_) {}
    }
    return;
  }
  try { fs.unlinkSync(target); } catch (_) {
    try { fs.rmSync(target, { force: true }); } catch (_) {}
  }
}

function gitNullList(cwd, args) {
  if (!cwd || !fs.existsSync(cwd)) return [];
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60000,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.error || res.status !== 0) return [];
  return String(res.stdout || '').split('\0').map(item => item.trim()).filter(Boolean);
}

function copyPathOver(src, dest) {
  try {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.cpSync(src, dest, { recursive: true, force: true });
  } catch (error) {
    console.error(`workspace resource copy failed: ${src} -> ${dest}:`, error?.message || error);
  }
}

function linkIgnoredDir(src, dest) {
  try {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    try { fs.rmSync(dest, { recursive: true, force: true }); } catch (_) {}
    fs.symlinkSync(src, dest, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (_) {
    copyPathOver(src, dest);
  }
}

// Give a workspace working copy every resource of the full project checkout:
// modified tracked files, untracked source files and ignored resources
// (dependencies, build outputs, local env files). Ignored directories are
// linked so large dependency trees stay available without copying them.
function syncWorkspaceResources(projectRoot, workspaceDir) {
  const sourceRoot = String(projectRoot || '').trim();
  const targetRoot = String(workspaceDir || '').trim();
  if (!sourceRoot || !targetRoot) return;
  if (path.resolve(sourceRoot) === path.resolve(targetRoot)) return;
  if (!fs.existsSync(sourceRoot) || !fs.existsSync(targetRoot)) return;

  // 1. Tracked files that differ from HEAD (staged/unstaged modifications).
  const changed = gitNullList(sourceRoot, ['diff', '--name-only', '-z', 'HEAD']);
  for (const rel of changed) {
    const src = path.join(sourceRoot, rel);
    const dest = path.join(targetRoot, rel);
    if (fs.existsSync(src)) copyPathOver(src, dest);
    else { try { fs.rmSync(dest, { force: true }); } catch (_) {} }
  }

  // 2. Untracked, non-ignored source files (copy into the workspace).
  const untracked = gitNullList(sourceRoot, ['ls-files', '--others', '--exclude-standard', '-z']);
  for (const rel of untracked) {
    const src = path.join(sourceRoot, rel);
    if (!fs.existsSync(src)) continue;
    copyPathOver(src, path.join(targetRoot, rel));
  }

  // 3. Ignored resources: directories are linked (node_modules, build caches),
  // individual files are copied (local.properties, .env, ...).
  const ignored = gitNullList(sourceRoot, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z']);
  for (const raw of ignored) {
    const isDir = raw.endsWith('/');
    const rel = raw.replace(/\/+$/, '');
    if (!rel) continue;
    const src = path.join(sourceRoot, rel);
    if (!fs.existsSync(src)) continue;
    const dest = path.join(targetRoot, rel);
    if (isDir) linkIgnoredDir(src, dest);
    else copyPathOver(src, dest);
  }
}

// A workspace is a full-repository working copy: it has a checkout on its own
// branch plus every ignored/untracked resource of the project so it can build
// and run. Chains created under the workspace fork plain git worktrees from
// this workspace branch and therefore only contain repository-tracked files.
function ensureWorkspaceReady(project, conversation, projects = store.listProjects()) {
  if (!project || !conversation || project.kind === 'rhsi') return null;
  const repo = ensureRepoReady(project);
  const projectRoot = repo.workspaceDir;
  const branch = workspaceBranchFor(conversation);
  const dir = projectLayout.conversationWorkspaceDir(project, conversation, projects);
  if (!branch || !dir) return null;
  const validGit = isValidRepo(projectRoot);
  let created = false;
  if (!fs.existsSync(dir)) {
    const mainBranch = ensureProjectMainBranch(project);
    const mainRef = mainBranch && branchExists(projectRoot, mainBranch) ? mainBranch : 'HEAD';
    try {
      gitArgs(projectRoot, ['worktree', 'prune'], { allowFail: true });
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      if (branchExists(projectRoot, branch)) {
        gitArgs(projectRoot, ['worktree', 'add', dir, branch]);
      } else {
        gitArgs(projectRoot, ['worktree', 'add', '-b', branch, dir, mainRef]);
      }
      created = true;
    } catch (error) {
      console.error(`workspace worktree creation failed for ${conversation.id}:`, error?.message || error);
      return { path: '', branch, workspaceDir: projectRoot, created: false, error: error?.message || String(error) };
    }
  }
  if (created && validGit) {
    syncWorkspaceResources(projectRoot, dir);
    // Freeze the full current source state onto the workspace branch so every
    // chain forked from this workspace starts from the same tracked files.
    try { commitWorktreeSnapshot(dir, `YAH: workspace ${conversation.title || conversation.id} snapshot`); } catch (error) {
      console.error(`workspace snapshot commit failed for ${conversation.id}:`, error?.message || error);
    }
  }
  return { path: dir, branch, workspaceDir: projectRoot, created };
}

function workspaceInfoForConversation(conversationId) {
  const cid = String(conversationId || '').trim();
  if (!cid) return null;
  const convRow = store.getConversationRow(cid);
  if (!convRow) return null;
  const project = store.getProject(convRow.project_id);
  if (!project || project.kind === 'rhsi') return null;
  const conversation = { id: convRow.id, title: convRow.title || '', projectId: convRow.project_id };
  const projects = store.listProjects();
  const info = ensureWorkspaceReady(project, conversation, projects);
  if (!info?.path) return null;
  return { conversationId: cid, branch: info.branch, path: info.path, workspaceDir: info.workspaceDir || projectLayout.workspaceDirFor(project) || '' };
}

// Remove one workspace's full working copy and its internal branch. Safe for
// ignored-resource links (they are removed without touching project files).
function removeConversationWorkspace(conversation, project, projects = store.listProjects()) {
  if (!conversation || !project || project.kind === 'rhsi') return false;
  const dir = projectLayout.conversationWorkspaceDir(project, conversation, projects);
  const branch = workspaceBranchFor(conversation);
  const workspace = projectLayout.workspaceDirFor(project);
  if (dir && fs.existsSync(dir)) safeRemovePath(dir);
  if (workspace && isValidRepo(workspace)) {
    try { gitArgs(workspace, ['worktree', 'prune'], { allowFail: true }); } catch (_) {}
    if (branch && branch.startsWith(WORKSPACE_BRANCH_PREFIX) && branchExists(workspace, branch)) {
      try { gitArgs(workspace, ['branch', '-D', branch], { allowFail: true }); } catch (_) {}
    }
  }
  return true;
}

function gitArgs(cwd, args, options = {}) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: Number(options.timeout) || 60000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0 && !options.allowFail) {
    throw new Error(String(result.stderr || result.stdout || `git ${args[0]} exited ${result.status}`).trim());
  }
  return result;
}

function hasGitDir(workspace) {
  return !!workspace && fs.existsSync(path.join(workspace, '.git'));
}

function isValidRepo(workspace) {
  if (!hasGitDir(workspace)) return false;
  const result = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], {
    cwd: workspace, encoding: 'utf8', windowsHide: true,
  });
  return result.status === 0 && String(result.stdout || '').trim() === 'true';
}

function hasHead(workspace) {
  const result = spawnSync('git', ['rev-parse', '--verify', 'HEAD'], {
    cwd: workspace, encoding: 'utf8', windowsHide: true,
  });
  return result.status === 0;
}

function branchExists(workspace, branch) {
  const result = spawnSync('git', ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], {
    cwd: workspace, encoding: 'utf8', windowsHide: true,
  });
  return result.status === 0;
}

function gitConfigValue(workspace, key) {
  const result = spawnSync('git', ['config', '--get', key], {
    cwd: workspace, encoding: 'utf8', windowsHide: true,
  });
  return result.status === 0 ? String(result.stdout || '').trim() : '';
}

function identityArgs(workspace) {
  const args = [];
  if (!gitConfigValue(workspace, 'user.name')) args.push('-c', 'user.name=YAH');
  if (!gitConfigValue(workspace, 'user.email')) args.push('-c', 'user.email=yah@local');
  return args;
}

function commitAll(workspace, message, options = {}) {
  if (options.add !== false) gitArgs(workspace, ['add', '-A']);
  const args = [...identityArgs(workspace), 'commit'];
  if (options.allowEmpty) args.push('--allow-empty');
  args.push('-m', String(message || 'update'));
  return gitArgs(workspace, args);
}

// Called when a project is first created (no .git yet): git init + initial
// commit. Existing repositories are never touched here.
function initProjectRepository(workspace) {
  gitArgs(workspace, ['init']);
  commitAll(workspace, 'Initial commit', { allowEmpty: true });
  return { workspaceDir: workspace, gitDir: path.join(workspace, '.git'), initialized: true };
}

// Make sure the project's git repository can host worktrees. Existing repos
// with commits are left alone; an existing repo with an unborn HEAD (created
// before initial-commit support) receives a one-time baseline commit.
function ensureRepoReady(project) {
  const workspace = projectLayout.workspaceDirFor(project);
  if (!workspace) throw new Error('project directory not found');
  const gitDir = path.join(workspace, '.git');
  if (!fs.existsSync(gitDir)) {
    initProjectRepository(workspace);
    return { workspaceDir: workspace, gitDir, initialized: true, committed: true };
  }
  if (!isValidRepo(workspace)) throw new Error('project .git is not a valid git repository');
  if (!hasHead(workspace)) {
    commitAll(workspace, 'Initial commit', { allowEmpty: true });
    return { workspaceDir: workspace, gitDir, initialized: false, committed: true };
  }
  return { workspaceDir: workspace, gitDir, initialized: false, committed: false };
}

function randomWorktreeId() {
  const bytes = crypto.randomBytes(ID_LENGTH);
  let id = '';
  for (let i = 0; i < ID_LENGTH; i += 1) id += ID_ALPHABET[bytes[i] % ID_ALPHABET.length];
  return id;
}

function allocateIdentity(project, projects, workspace) {
  const folder = projectRepoDir(project, projects);
  for (let attempt = 0; attempt < MAX_ID_ATTEMPTS; attempt += 1) {
    const id = randomWorktreeId();
    const branch = branchNameFor(id);
    const dir = path.join(folder, id);
    if (fs.existsSync(dir)) continue;
    if (branchExists(workspace, branch)) continue;
    return { id, branch, dir, folder };
  }
  throw new Error('could not allocate a unique 6-character worktree id');
}

function metaFrom(entry) {
  return { worktreeId: entry.worktreeId, worktreeBranch: entry.worktreeBranch };
}

function registerWorktree(project, projects, workspace, options = {}) {
  const baseRef = String(options.baseRef || 'HEAD');
  const ident = allocateIdentity(project, projects, workspace);
  fs.mkdirSync(ident.folder, { recursive: true });
  gitArgs(workspace, ['worktree', 'add', '-b', ident.branch, ident.dir, baseRef]);
  return { worktreeId: ident.id, worktreeBranch: ident.branch, worktreePath: ident.dir };
}

function commitWorktreeSnapshot(cwd, message) {
  if (!cwd || !fs.existsSync(cwd)) return false;
  const status = gitArgs(cwd, ['status', '--porcelain'], { allowFail: true });
  if (status.status !== 0 || !String(status.stdout || '').trim()) return false;
  commitAll(cwd, message || 'YAH: snapshot before branch');
  return true;
}

function ensureWorktreeExists(project, projects, meta) {
  if (!meta?.worktreeId || meta.worktreeCleaned === true) return null;
  const workspace = projectLayout.workspaceDirFor(project);
  if (!workspace || !hasGitDir(workspace)) return null;
  const id = String(meta.worktreeId);
  const branch = String(meta.worktreeBranch || branchNameFor(id));
  const dir = worktreePath(project, projects, id);
  if (fs.existsSync(dir)) {
    // Repair missing/broken branch metadata if needed.
    if (!meta.worktreeBranch) meta.worktreeBranch = branch;
    return dir;
  }
  try {
    gitArgs(workspace, ['worktree', 'prune'], { allowFail: true });
    fs.mkdirSync(projectRepoDir(project, projects), { recursive: true });
    if (branchExists(workspace, branch)) {
      gitArgs(workspace, ['worktree', 'add', dir, branch]);
    } else {
      gitArgs(workspace, ['worktree', 'add', '-b', branch, dir, 'HEAD']);
    }
    return dir;
  } catch (error) {
    console.error(`worktree restore failed for ${id}:`, error?.message || error);
    return null;
  }
}

// The fixed mainline of a project is the branch checked out when the project
// repository is first bound (normally master/main). It is stored on the
// project so later checkouts of other branches in the workspace never change
// which branch worktrees fork from and merge back into.
function ensureProjectMainBranch(project) {
  if (!project) return '';
  const workspace = projectLayout.workspaceDirFor(project);
  if (!workspace || !isValidRepo(workspace)) return '';
  const row = store.getProject(project.id) || project;
  const envEntry = (row.env || []).find(item => String(item?.key || '').trim() === 'YAH_MAIN_BRANCH');
  const desired = String(envEntry?.value || '').trim();
  const stored = String(row.mainBranch || project.mainBranch || '');
  // Project env YAH_MAIN_BRANCH (default main) takes priority when that branch
  // exists; otherwise fall back to the remembered branch/current/main/master.
  if (desired && branchExists(workspace, desired)) {
    if (stored !== desired) {
      try { store.updateProjectMainBranch(project.id, desired); } catch (_) {}
    }
    return desired;
  }
  if (stored && branchExists(workspace, stored)) return stored;
  let branch = gitOps.currentBranch(workspace);
  if (branch && !branchExists(workspace, branch)) branch = '';
  if (!branch && branchExists(workspace, 'main')) branch = 'main';
  if (!branch && branchExists(workspace, 'master')) branch = 'master';
  if (!branch) return '';
  try { store.updateProjectMainBranch(project.id, branch); } catch (_) {}
  return branch;
}

// The canvas root worktree is the Agent root worktree of a conversation. All
// Block/child worktrees in that canvas merge back into this worktree/branch;
// only explicit publishing may touch another project branch.
function canvasWorktreeForBlock(block, project, projects = store.listProjects()) {
  if (!block || !project) return null;
  const conversationId = block.conversationId || '';
  if (!conversationId) return null;
  const blocks = store.listBlocks(conversationId, { includeCompacted: true, compact: true });
  const agent = blocks.find(item => item && item.kind === 'agent' && !item.parentBlockId && item.inputMeta?.worktreeId)
    || blocks.find(item => item && item.kind === 'agent' && item.inputMeta?.worktreeId);
  if (!agent) return null;
  const worktreeId = String(agent.inputMeta.worktreeId || '');
  if (!worktreeId) return null;
  const branch = String(agent.inputMeta.worktreeBranch || branchNameFor(worktreeId));
  let wtPath = worktreePath(project, projects, worktreeId);
  if (!wtPath || !fs.existsSync(wtPath)) {
    try {
      wtPath = ensureWorktreeExists(project, projects, { worktreeId, worktreeBranch: branch }) || wtPath;
    } catch (_) {}
  }
  if (!wtPath) return null;
  return { worktreeId, branch, path: wtPath, agentBlockId: agent.id };
}

function mainBranchFor(project) {
  return ensureProjectMainBranch(project) || 'HEAD';
}

// Each chain (root Agent node) gets a plain git worktree with only tracked
// files. It forks from its workspace's branch when the conversation is a
// normal project workspace, and from the project main branch otherwise.
function createAgentWorktree(project, projects = [], options = {}) {
  const repo = ensureRepoReady(project);
  const mainBranch = ensureProjectMainBranch(project);
  let baseRef = mainBranch && branchExists(repo.workspaceDir, mainBranch) ? mainBranch : 'HEAD';
  const conversationId = String(options.conversationId || '').trim();
  if (conversationId && project.kind !== 'rhsi') {
    const convRow = store.getConversationRow(conversationId);
    if (convRow && convRow.project_id === project.id) {
      const conversation = { id: convRow.id, title: convRow.title || '', projectId: convRow.project_id };
      const info = ensureWorkspaceReady(project, conversation, projects);
      if (info?.branch && branchExists(repo.workspaceDir, info.branch)) baseRef = info.branch;
    }
  }
  return metaFrom(registerWorktree(project, projects, repo.workspaceDir, { baseRef }));
}

// Child chain nodes inherit the parent worktree (so Orchestrators and serial
// tasks all work on the canvas branch). Only explicit fork requests (parallel
// dispatch threads, subagents) fork a new branch from the parent's current state.
function resolveChildWorktree(project, projects = [], options = {}) {
  const parentMeta = options.parentMeta || {};
  const parentId = parentMeta.worktreeId ? String(parentMeta.worktreeId) : '';
  const parentBranch = parentMeta.worktreeBranch ? String(parentMeta.worktreeBranch) : (parentId ? branchNameFor(parentId) : '');
  const fork = options.fork === true;
  if (!fork && parentId) {
    return { worktreeId: parentId, worktreeBranch: parentBranch || branchNameFor(parentId) };
  }
  const repo = ensureRepoReady(project);
  if (!parentId) {
    let baseRef = 'HEAD';
    const conversationId = String(options.conversationId || '').trim();
    if (conversationId && project.kind !== 'rhsi') {
      const convRow = store.getConversationRow(conversationId);
      if (convRow && convRow.project_id === project.id) {
        const conversation = { id: convRow.id, title: convRow.title || '', projectId: convRow.project_id };
        const info = ensureWorkspaceReady(project, conversation, projects);
        if (info?.branch && branchExists(repo.workspaceDir, info.branch)) baseRef = info.branch;
      }
    }
    if (baseRef === 'HEAD') {
      const mainBranch = ensureProjectMainBranch(project);
      if (mainBranch && branchExists(repo.workspaceDir, mainBranch)) baseRef = mainBranch;
    }
    return metaFrom(registerWorktree(project, projects, repo.workspaceDir, { baseRef }));
  }
  const parentDir = ensureWorktreeExists(project, projects, { worktreeId: parentId, worktreeBranch: parentBranch });
  if (parentDir) {
    try {
      commitWorktreeSnapshot(parentDir, `YAH: snapshot before branch from ${parentId}`);
    } catch (error) {
      console.error(`worktree snapshot failed for ${parentId}:`, error?.message || error);
    }
  }
  const baseRef = parentBranch && branchExists(repo.workspaceDir, parentBranch) ? parentBranch : 'HEAD';
  return metaFrom(registerWorktree(project, projects, repo.workspaceDir, { baseRef }));
}

function worktreePathForBlock(block) {
  const meta = block?.inputMeta || {};
  if (!meta.worktreeId) return null;
  const convRow = block.conversationId ? store.getConversationRow(block.conversationId) : null;
  if (!convRow) return null;
  const project = store.getProject(convRow.project_id);
  if (!project) return null;
  const dir = worktreePath(project, store.listProjects(), meta.worktreeId);
  return fs.existsSync(dir) ? dir : null;
}

function metaIfChanged(block, nextMeta) {
  const meta = block.inputMeta || {};
  if (meta.worktreeId === nextMeta.worktreeId && meta.worktreeBranch === nextMeta.worktreeBranch) return false;
  return true;
}

// Backfill every project's existing Agent/task tree so all canvas nodes have
// worktree metadata (Agent nodes own one; branches fork from their parent).
function ensureProjectWorktrees(project, projects = []) {
  let changed = 0;
  const conversations = store.listConversations(project.id);
  for (const conv of conversations) {
    if (project.kind !== 'rhsi') {
      try { ensureWorkspaceReady(project, conv, projects); } catch (error) {
        console.error(`workspace backfill failed for ${project?.id}/${conv.id}:`, error?.message || error);
      }
    }
    const blocks = store.listBlocks(conv.id, { includeCompacted: true, compact: true });
    if (!blocks.length) continue;
    const childrenByParent = new Map();
    for (const block of blocks) {
      if (block.kind === 'agent') continue;
      const key = block.parentBlockId || '';
      if (!childrenByParent.has(key)) childrenByParent.set(key, []);
      childrenByParent.get(key).push(block);
    }
    const visited = new Set();

    const persist = (block, nextMeta) => {
      if (!nextMeta.worktreeId || !metaIfChanged(block, nextMeta)) return;
      const merged = { ...(block.inputMeta || {}), worktreeId: nextMeta.worktreeId, worktreeBranch: nextMeta.worktreeBranch };
      store.updateBlock(block.id, { inputMeta: merged });
      block.inputMeta = merged;
      changed += 1;
    };

    const visit = (block, parentMeta, siblingIndex) => {
      if (!block || visited.has(block.id)) return;
      visited.add(block.id);
      const current = block.inputMeta || {};
      // Merged parallel worktrees are deleted on purpose; never recreate them
      // on restart/backfill.
      if (current.worktreeCleaned === true) return;
      let nextMeta = { worktreeId: current.worktreeId || '', worktreeBranch: current.worktreeBranch || '' };
      if (block.kind === 'agent') {
        if (nextMeta.worktreeId) {
          const dir = ensureWorktreeExists(project, projects, nextMeta);
          if (!dir) {
            try { nextMeta = createAgentWorktree(project, projects, { conversationId: conv.id }); } catch (error) { console.error(`agent worktree backfill failed:`, error?.message || error); }
          } else if (!nextMeta.worktreeBranch) {
            nextMeta.worktreeBranch = branchNameFor(nextMeta.worktreeId);
          }
        } else {
          try { nextMeta = createAgentWorktree(project, projects, { conversationId: conv.id }); } catch (error) { console.error(`agent worktree backfill failed:`, error?.message || error); }
        }
      } else if (block.kind === 'task') {
        if (nextMeta.worktreeId) {
          const dir = ensureWorktreeExists(project, projects, nextMeta);
          if (!dir) nextMeta = { worktreeId: '', worktreeBranch: '' };
          else if (!nextMeta.worktreeBranch) nextMeta.worktreeBranch = branchNameFor(nextMeta.worktreeId);
        }
        if (!nextMeta.worktreeId) {
          try {
            const resolved = resolveChildWorktree(project, projects, {
              parentMeta,
              fork: !parentMeta,
              conversationId: conv.id,
            });
            nextMeta = { worktreeId: resolved.worktreeId, worktreeBranch: resolved.worktreeBranch };
          } catch (error) {
            console.error(`task worktree backfill failed:`, error?.message || error);
          }
        }
      }
      persist(block, nextMeta);
      const effectiveParent = nextMeta.worktreeId ? nextMeta : null;
      const kids = (childrenByParent.get(block.id) || [])
        .filter(k => k.kind === 'task' || k.kind === 'compact')
        .sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0));
      let taskIndex = 0;
      for (const kid of kids) {
        if (kid.kind === 'compact') {
          if (effectiveParent) {
            const merged = { ...(kid.inputMeta || {}), worktreeId: effectiveParent.worktreeId, worktreeBranch: effectiveParent.worktreeBranch };
            if (kid.inputMeta?.worktreeId !== effectiveParent.worktreeId) {
              store.updateBlock(kid.id, { inputMeta: merged });
              changed += 1;
            }
            visited.add(kid.id);
          }
          continue;
        }
        visit(kid, effectiveParent, taskIndex);
        taskIndex += 1;
      }
    };

    const topAgents = blocks.filter(b => b.kind === 'agent' && !b.parentBlockId).sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0));
    for (const agent of topAgents) visit(agent, null, 0);
    // Orphan task blocks (no Agent root) also get a standalone worktree.
    for (const block of blocks.sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0))) {
      if (block.kind === 'task' && !visited.has(block.id)) visit(block, null, 0);
    }
  }
  return changed;
}

function ensureAllProjectWorktrees(projects = []) {
  const list = Array.isArray(projects) ? projects : [];
  let changed = 0;
  for (const project of list) {
    try {
      changed += ensureProjectWorktrees(project, list);
    } catch (error) {
      console.error(`worktree backfill failed for project ${project?.id}:`, error?.message || error);
    }
  }
  return changed;
}

function getBlockWorktree(block) {
  if (!block) return null;
  const convRow = store.getConversationRow(block.conversationId);
  if (!convRow) return null;
  const project = store.getProject(convRow.project_id);
  if (!project) return null;
  const projects = store.listProjects();
  let meta = block.inputMeta || {};
  if (meta.worktreeCleaned === true) return null;
  let dir = meta.worktreeId ? worktreePath(project, projects, meta.worktreeId) : null;
  if (meta.worktreeId && !fs.existsSync(dir)) dir = ensureWorktreeExists(project, projects, meta);
  if (!meta.worktreeId) {
    ensureProjectWorktrees(project, projects);
    const fresh = store.getBlock(block.id);
    meta = fresh?.inputMeta || {};
    dir = meta.worktreeId ? worktreePath(project, projects, meta.worktreeId) : null;
  }
  if (!meta.worktreeId || !dir || !fs.existsSync(dir)) return null;
  return {
    worktreeId: meta.worktreeId,
    branch: meta.worktreeBranch || branchNameFor(meta.worktreeId),
    path: dir,
  };
}

function parseInputMeta(raw) {
  try {
    const value = JSON.parse(raw || '{}');
    return value && typeof value === 'object' ? value : {};
  } catch (_) {
    return {};
  }
}

function conversationWorktreeEntries(conversationId, project, projects = store.listProjects()) {
  const convId = String(conversationId || '').trim();
  if (!convId || !project) return [];
  const blocks = store.listBlocks(convId, { includeCompacted: true, compact: true });
  const entries = new Map();
  for (const block of blocks) {
    const meta = block.inputMeta || {};
    const id = String(meta.worktreeId || '').trim();
    if (!id) continue;
    if (!entries.has(id)) {
      entries.set(id, {
        worktreeId: id,
        branch: String(meta.worktreeBranch || branchNameFor(id)),
        path: worktreePath(project, projects, id),
      });
    }
  }
  if (!entries.size) return [];
  // Never delete a worktree still referenced by another conversation.
  let rows = [];
  try {
    rows = require('./db/connection').getDb().prepare('SELECT input_meta FROM blocks WHERE conversation_id != ?').all(convId);
  } catch (_) {
    rows = [];
  }
  for (const row of rows) {
    const meta = parseInputMeta(row.input_meta);
    for (const value of [meta.worktreeId, meta.mergeTargetWorktreeId, meta.targetWorktreeId]) {
      const id = String(value || '').trim();
      if (id) entries.delete(id);
    }
  }
  return [...entries.values()];
}

function removeWorktreeEntry(project, projects, entry) {
  if (!project || !entry?.worktreeId) return false;
  const folder = projectRepoDir(project, projects);
  const workspace = projectLayout.workspaceDirFor(project);
  const validGit = isValidRepo(workspace);
  const dir = entry.path || path.join(folder, entry.worktreeId);
  if (validGit && fs.existsSync(dir)) {
    spawnSync('git', ['worktree', 'remove', '--force', '--force', dir], {
      cwd: workspace, encoding: 'utf8', windowsHide: true, timeout: 30000,
    });
  }
  if (fs.existsSync(dir)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  }
  if (!fs.existsSync(dir) && validGit) {
    spawnSync('git', ['worktree', 'prune'], { cwd: workspace, encoding: 'utf8', windowsHide: true, timeout: 30000 });
    const branch = String(entry.branch || branchNameFor(entry.worktreeId));
    if (branch.startsWith(BRANCH_PREFIX) && branchExists(workspace, branch)) {
      spawnSync('git', ['branch', '-D', branch], { cwd: workspace, encoding: 'utf8', windowsHide: true, timeout: 30000 });
    }
  }
  try { fs.rmdirSync(folder); } catch (_) {}
  return !fs.existsSync(dir);
}

// Delete one merged worktree directory and its YAH-owned branch. Used when a
// parallel subtask has already merged back into its parent/orchestrator branch.
function removeWorktreeById(project, projects, worktreeId, branch = '') {
  const id = String(worktreeId || '').trim();
  if (!project || !id) return false;
  return removeWorktreeEntry(project, projects, {
    worktreeId: id,
    branch: String(branch || branchNameFor(id)),
    path: worktreePath(project, projects, id),
  });
}

// Delete every worktree directory and YAH-owned branch owned by one canvas.
// Called when the canvas/conversation itself is deleted so its files do not
// remain orphaned under repo/<project>/.
function removeConversationWorktrees(conversationId, project, projects = store.listProjects()) {
  const entries = conversationWorktreeEntries(conversationId, project, projects);
  if (!entries.length) return { removed: [] };
  const removed = [];
  for (const entry of entries) {
    if (removeWorktreeEntry(project, projects, entry)) removed.push(entry);
  }
  return { removed: removed.map(entry => entry.worktreeId) };
}

function moveWorktreeDir(workspace, validGit, from, to) {
  let moved = false;
  if (validGit) {
    const result = spawnSync('git', ['worktree', 'move', from, to], { cwd: workspace, encoding: 'utf8', windowsHide: true, timeout: 30000 });
    moved = result.status === 0;
  }
  if (!moved) {
    // Fallback for locked/cross-device folders: move the directory, then
    // re-link git's administrative files to the new path so the folder stays
    // a valid worktree.
    try {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.renameSync(from, to);
      moved = true;
      if (validGit) spawnSync('git', ['worktree', 'repair', to], { cwd: workspace, encoding: 'utf8', windowsHide: true, timeout: 30000 });
    } catch (_) { moved = false; }
  }
  return moved;
}

function removeProjectWorktrees(project, projects = []) {
  if (!project) return false;
  const folder = projectRepoDir(project, projects);
  if (!fs.existsSync(folder)) return false;
  const workspace = projectLayout.workspaceDirFor(project);
  const validGit = isValidRepo(workspace);
  // Remove full workspace copies first using junction-safe deletion.
  const workspacesFolder = path.join(folder, 'workspaces');
  if (fs.existsSync(workspacesFolder)) {
    let wsNames = [];
    try { wsNames = fs.readdirSync(workspacesFolder, { withFileTypes: true }).filter(e => e.isDirectory() || e.isSymbolicLink()).map(e => e.name); } catch (_) { wsNames = []; }
    for (const name of wsNames) safeRemovePath(path.join(workspacesFolder, name));
    safeRemovePath(workspacesFolder);
  }
  if (validGit) {
    if (fs.existsSync(folder)) {
      let names = [];
      try { names = fs.readdirSync(folder, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name); } catch (_) { names = []; }
      for (const name of names) {
        if (name === 'workspaces') continue;
        const dir = path.join(folder, name);
        spawnSync('git', ['worktree', 'remove', '--force', dir], { cwd: workspace, encoding: 'utf8', windowsHide: true, timeout: 30000 });
        // Remove the YAH-owned branch that belonged to this worktree once it is
        // no longer checked out anywhere (non-YAH branches are never touched).
        if (/^[a-z0-9]{6}$/.test(name) && branchExists(workspace, branchNameFor(name))) {
          spawnSync('git', ['branch', '-D', branchNameFor(name)], { cwd: workspace, encoding: 'utf8', windowsHide: true, timeout: 30000 });
        }
      }
    }
    spawnSync('git', ['worktree', 'prune'], { cwd: workspace, encoding: 'utf8', windowsHide: true, timeout: 30000 });
    // Drop the internal workspace branches of this project's conversations
    // only (several YAH projects may point at the same git repository).
    let conversations = [];
    try { conversations = store.listConversations(project.id); } catch (_) { conversations = []; }
    for (const conv of conversations) {
      const branch = workspaceBranchFor(conv);
      if (!branch) continue;
      if (branchExists(workspace, branch)) {
        spawnSync('git', ['branch', '-D', branch], { cwd: workspace, encoding: 'utf8', windowsHide: true, timeout: 30000 });
      }
    }
  }
  safeRemovePath(folder);
  return true;
}

function renameProjectWorktrees(previous, current, projectsBefore = [], projectsAfter = []) {
  if (!previous || !current) return false;
  const oldFolder = projectRepoDir(previous, projectsBefore);
  const newFolder = projectRepoDir(current, projectsAfter);
  if (oldFolder === newFolder || !fs.existsSync(oldFolder)) return false;
  const workspace = projectLayout.workspaceDirFor(current);
  let entries = [];
  try { entries = fs.readdirSync(oldFolder, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name); } catch (_) { entries = []; }
  if (!entries.length) {
    safeRemovePath(oldFolder);
    return true;
  }
  fs.mkdirSync(newFolder, { recursive: true });
  const validGit = isValidRepo(workspace);
  for (const name of entries) {
    const from = path.join(oldFolder, name);
    const to = path.join(newFolder, name);
    if (name === 'workspaces') {
      let wsNames = [];
      try { wsNames = fs.readdirSync(from, { withFileTypes: true }).filter(e => e.isDirectory() || e.isSymbolicLink()).map(e => e.name); } catch (_) { wsNames = []; }
      fs.mkdirSync(to, { recursive: true });
      for (const wsName of wsNames) {
        const wsFrom = path.join(from, wsName);
        const wsTo = path.join(to, wsName);
        if (!moveWorktreeDir(workspace, validGit, wsFrom, wsTo)) console.error(`workspace rename failed: ${wsFrom} -> ${wsTo}`);
      }
      safeRemovePath(from);
      continue;
    }
    if (!moveWorktreeDir(workspace, validGit, from, to)) console.error(`worktree rename failed: ${from} -> ${to}`);
  }
  if (validGit) spawnSync('git', ['worktree', 'prune'], { cwd: workspace, encoding: 'utf8', windowsHide: true, timeout: 30000 });
  safeRemovePath(oldFolder);
  return true;
}

module.exports = {
  repoRoot,
  projectRepoDir,
  worktreePath,
  branchNameFor,
  workspaceBranchFor,
  mergeTargetMeta,
  initProjectRepository,
  ensureRepoReady,
  ensureProjectMainBranch,
  mainBranchFor,
  ensureWorkspaceReady,
  workspaceInfoForConversation,
  removeConversationWorkspace,
  syncWorkspaceResources,
  safeRemovePath,
  canvasWorktreeForBlock,
  createAgentWorktree,
  resolveChildWorktree,
  ensureWorktreeExists,
  worktreePathForBlock,
  ensureProjectWorktrees,
  ensureAllProjectWorktrees,
  getBlockWorktree,
  conversationWorktreeEntries,
  removeWorktreeById,
  removeConversationWorktrees,
  removeProjectWorktrees,
  renameProjectWorktrees,
  commitWorktreeSnapshot,
};
