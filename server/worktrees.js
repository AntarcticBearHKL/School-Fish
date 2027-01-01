'use strict';

// Git worktrees for Agent nodes / parallel branches.
//
// Layout under Too Many Fish's repo root (default <install>/repo, override TMF_REPO_DIR):
//   repo/<project-folder>/<6-char-id>/
//
// Flat name-only branches (all are leaves, so Git never has D/F ref conflicts):
//   - Workspace clone base: tmf/<workspaceName>
//   - Work chain base:      tmf/<chainName>
//   - Requirement:          tmf/<requirementName>
//   - Goal work branch:     tmf/<goalName>
//   - Parallel task branch: tmf/<worktreeId>
// Rules:
//   - A chain canvas keeps one worktree and switches to its goal branch when
//     it claims a goal (see activateChainGoal).
//   - Workspace/chain/requirement/goal relations are stored in the database;
//     branch names are just the entity's own unique name.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const projectLayout = require('./project-layout');
const store = require('./store');
const gitOps = require('./git-ops');
const branchNames = require('./branch-names');
const names = require('./names');

const ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
const ID_LENGTH = 6;
const BRANCH_PREFIX = branchNames.PREFIX;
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

// Legacy flat branch fallback for old metadata only.
function branchNameFor(worktreeId) {
  return branchNames.chainBranch(worktreeId);
}

function chainBranchFor(chainName) {
  const name = String(chainName || '').trim();
  return name ? branchNames.chainBranch(name) : '';
}

function workerBranchFor(workspaceId, chainRootId, worktreeId) {
  return worktreeId ? branchNames.taskBranch(worktreeId) : '';
}

function workspaceBranchFor(conversation) {
  return projectLayout.conversationWorkspaceBranch(conversation);
}

function workspacePathForConversation(project, projects, conversationId) {
  const cid = String(conversationId || '').trim();
  if (!cid || !project) return '';
  const row = store.getConversationRow(cid);
  if (!row || row.project_id !== project.id) return '';
  const conversation = { id: row.id, title: row.title || '', name: row.name || '', projectId: row.project_id };
  return projectLayout.conversationWorkspaceDir(project, conversation, projects);
}

// Chain worktrees are worktrees of their workspace clone when the workspace
// exists; legacy chain worktrees attached to the main project repo fall back
// to the project directory.
function workspaceRepoDirForMeta(meta, project, projects = []) {
  const workspaceId = String(meta?.workspaceId || '').trim();
  if (workspaceId) {
    const dir = workspacePathForConversation(project, projects, workspaceId);
    if (dir && isValidRepo(dir)) return dir;
  }
  const main = projectLayout.workspaceDirFor(project);
  return main && isValidRepo(main) ? main : '';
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

function remoteBranchExists(repoDir, branch) {
  const result = spawnSync('git', ['show-ref', '--verify', '--quiet', `refs/remotes/origin/${branch}`], {
    cwd: repoDir, encoding: 'utf8', windowsHide: true,
  });
  return result.status === 0;
}

// A workspace is an independent git clone with its own .git directory,
// checked out on branch tmf/<workspaceName>. Feature prompts (delivered to
// the workspace Main Chain) initialize the toolchain and dependency
// environment inside this clone; no fixed resource-copy script is used.
// Legacy worktree-based workspaces remain readable and are left in place.
function ensureWorkspaceExcludes(pathToWorkspace) {
  const dir = String(pathToWorkspace || '').trim();
  if (!dir) return;
  try {
    const gitDir = path.join(dir, '.git');
    if (!fs.existsSync(gitDir) || !fs.statSync(gitDir).isDirectory()) return;
    const infoDir = path.join(gitDir, 'info');
    const excludeFile = path.join(infoDir, 'exclude');
    fs.mkdirSync(infoDir, { recursive: true });
    let current = '';
    try { current = fs.readFileSync(excludeFile, 'utf8'); } catch (_) { current = ''; }
    if (!/^\s*\.tmf\/?\s*$/m.test(current)) {
      const next = `${current}${current && !current.endsWith('\n') ? '\n' : ''}.tmf/\n`;
      fs.writeFileSync(excludeFile, next, 'utf8');
    }
  } catch (_) {}
}

function ensureWorkspaceReady(project, conversation, projects = store.listProjects()) {
  if (!project || !conversation || project.kind === 'rhsi') return null;
  const repo = ensureRepoReady(project);
  const projectRoot = repo.workspaceDir;
  const branch = workspaceBranchFor(conversation);
  const dir = projectLayout.conversationWorkspaceDir(project, conversation, projects);
  if (!branch || !dir) return null;
  let created = false;
  if (!fs.existsSync(dir)) {
    const mainBranch = ensureProjectMainBranch(project);
    const mainRef = mainBranch && branchExists(projectRoot, mainBranch) ? mainBranch : 'HEAD';
    try {
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      // Clone the project repository into a fully independent local repo. If
      // the branch already exists in origin, continue that branch; otherwise
      // create a new workspace branch from the current main branch.
      gitArgs(projectRoot, ['clone', '--no-hardlinks', projectRoot, dir], { timeout: 120000 });
      if (remoteBranchExists(dir, branch) || branchExists(dir, branch)) {
        if (remoteBranchExists(dir, branch)) gitArgs(dir, ['checkout', '-B', branch, `origin/${branch}`]);
        else gitArgs(dir, ['checkout', branch]);
      } else {
        const startRef = mainRef === 'HEAD' ? 'HEAD' : (remoteBranchExists(dir, mainRef) ? `origin/${mainRef}` : mainRef);
        gitArgs(dir, ['checkout', '-b', branch, startRef]);
      }
      created = true;
    } catch (error) {
      console.error(`workspace clone creation failed for ${conversation.id}:`, error?.message || error);
      return { path: '', branch, workspaceDir: projectRoot, created: false, error: error?.message || String(error) };
    }
  }
  let origin = '';
  try {
    const res = spawnSync('git', ['remote', 'get-url', 'origin'], { cwd: dir, encoding: 'utf8', windowsHide: true });
    if (res.status === 0) origin = String(res.stdout || '').trim();
  } catch (_) {}
  ensureWorkspaceExcludes(dir);
  return { path: dir, branch, workspaceDir: projectRoot, origin, created, cloned: created };
}

function workspaceInfoForConversation(conversationId) {
  const cid = String(conversationId || '').trim();
  if (!cid) return null;
  const convRow = store.getConversationRow(cid);
  if (!convRow) return null;
  const project = store.getProject(convRow.project_id);
  if (!project || project.kind === 'rhsi') return null;
  const conversation = { id: convRow.id, title: convRow.title || '', name: convRow.name || '', projectId: convRow.project_id };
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
  if (!gitConfigValue(workspace, 'user.name')) args.push('-c', 'user.name=TMF');
  if (!gitConfigValue(workspace, 'user.email')) args.push('-c', 'user.email=tmf@local');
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

function allocateIdentity(project, projects, workspace, branchPrefix = branchNames.taskBranchPrefix(), explicitBranch = '') {
  const folder = projectRepoDir(project, projects);
  const prefix = String(branchPrefix || branchNames.taskBranchPrefix());
  const fixedBranch = String(explicitBranch || '').trim();
  for (let attempt = 0; attempt < MAX_ID_ATTEMPTS; attempt += 1) {
    const id = randomWorktreeId();
    const branch = fixedBranch || `${prefix}${id}`;
    const dir = path.join(folder, id);
    if (fs.existsSync(dir)) continue;
    if (branchExists(workspace, branch) && !fixedBranch) continue;
    return { id, branch, dir, folder };
  }
  throw new Error('could not allocate a unique 6-character worktree id');
}

function metaFrom(entry) {
  return { worktreeId: entry.worktreeId, worktreeBranch: entry.worktreeBranch };
}

function registerWorktree(project, projects, workspace, options = {}) {
  const baseRef = String(options.baseRef || 'HEAD');
  const branchPrefix = String(options.branchPrefix || branchNames.taskBranchPrefix());
  const explicitBranch = String(options.branch || '').trim();
  const ident = allocateIdentity(project, projects, workspace, branchPrefix, explicitBranch);
  fs.mkdirSync(ident.folder, { recursive: true });
  if (explicitBranch && branchExists(workspace, explicitBranch)) {
    gitArgs(workspace, ['worktree', 'add', ident.dir, ident.branch]);
  } else {
    gitArgs(workspace, ['worktree', 'add', '-b', ident.branch, ident.dir, baseRef]);
  }
  return { worktreeId: ident.id, worktreeBranch: ident.branch, worktreePath: ident.dir };
}

function commitWorktreeSnapshot(cwd, message) {
  if (!cwd || !fs.existsSync(cwd)) return false;
  const status = gitArgs(cwd, ['status', '--porcelain'], { allowFail: true });
  if (status.status !== 0 || !String(status.stdout || '').trim()) return false;
  commitAll(cwd, message || 'TMF: snapshot before branch');
  return true;
}

function ensureWorktreeExists(project, projects, meta) {
  if (!meta?.worktreeId || meta.worktreeCleaned === true) return null;
  const id = String(meta.worktreeId);
  const branch = String(meta.worktreeBranch || branchNameFor(id));
  const dir = worktreePath(project, projects, id);
  if (fs.existsSync(dir)) {
    // Repair missing/broken branch metadata if needed.
    if (!meta.worktreeBranch) meta.worktreeBranch = branch;
    return dir;
  }
  const workspace = workspaceRepoDirForMeta(meta, project, projects);
  if (!workspace || !hasGitDir(workspace)) return null;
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
  const envEntry = (row.env || []).find(item => String(item?.key || '').trim() === 'TMF_MAIN_BRANCH');
  const desired = String(envEntry?.value || '').trim();
  const stored = String(row.mainBranch || project.mainBranch || '');
  // Project env TMF_MAIN_BRANCH (default main) takes priority when that branch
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

// Resolve the Agent root of the chain that owns a Block. Each chain has its
// own worktree; do not assume the first Agent root in a conversation.
function chainRootForBlock(block) {
  if (!block) return null;
  if (block.kind === 'agent' && !block.parentBlockId) return block;
  let current = block;
  const seen = new Set();
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    if (current.kind === 'agent' && !current.parentBlockId) return current;
    current = current.parentBlockId ? store.getBlock(current.parentBlockId, { compact: true }) : null;
  }
  return null;
}

function workspaceMainInfoForBlock(block, project, projects = store.listProjects()) {
  if (!block) return null;
  let current = block;
  const seen = new Set();
  let root = null;
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    const meta = current.inputMeta || {};
    if (meta.workspaceMain === true || meta.mainChain === true) { root = current; break; }
    current = current.parentBlockId ? store.getBlock(current.parentBlockId, { compact: true }) : null;
  }
  if (!root) return null;
  const dir = workspacePathForConversation(project, projects, block.conversationId);
  if (!dir || !fs.existsSync(dir)) return null;
  return {
    mainChain: true,
    path: dir,
    branch: projectLayout.conversationWorkspaceBranch({ id: block.conversationId }),
    conversationId: block.conversationId,
  };
}

function chainRootCleaned(meta) {
  const status = String(meta?.chainStatus || '').trim();
  return meta?.worktreeCleaned === true || status === 'merged' || status === 'abandoned';
}

function canvasWorktreeForBlock(block, project, projects = store.listProjects()) {
  if (!block || !project) return null;
  const conversationId = block.conversationId || '';
  if (!conversationId) return null;
  const agent = chainRootForBlock(block);
  if (!agent || agent.inputMeta?.workspaceMain || agent.inputMeta?.mainChain) return null;
  // Cleaned chains keep their chat/block history but never restore a worktree.
  if (chainRootCleaned(agent.inputMeta)) return null;
  const worktreeId = String(agent.inputMeta?.worktreeId || '');
  if (!worktreeId) return null;
  const branch = String(agent.inputMeta.worktreeBranch || branchNameFor(worktreeId));
  let wtPath = worktreePath(project, projects, worktreeId);
  if (!wtPath || !fs.existsSync(wtPath)) {
    try {
      wtPath = ensureWorktreeExists(project, projects, {
        worktreeId,
        worktreeBranch: branch,
        workspaceId: agent.inputMeta.workspaceId || conversationId,
      }) || wtPath;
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
  let repoDir = repo.workspaceDir;
  const conversationId = String(options.conversationId || '').trim();
  const chainName = String(options.chainName || '').trim() || names.uniqueChainName(project.id);
  let workspaceId = '';
  if (conversationId && project.kind !== 'rhsi') {
    const convRow = store.getConversationRow(conversationId);
    if (convRow && convRow.project_id === project.id) {
      workspaceId = convRow.id;
      const conversation = { id: convRow.id, title: convRow.title || '', name: convRow.name || '', projectId: convRow.project_id };
      const info = ensureWorkspaceReady(project, conversation, projects);
      if (info?.path && isValidRepo(info.path)) repoDir = info.path;
      if (info?.branch && branchExists(repoDir, info.branch)) baseRef = info.branch;
    }
  }
  const requirementName = String(options.requirementName || '').trim();
  const taskName = String(options.taskName || '').trim();
  const explicitBranch = String(options.branch || '').trim();
  const branch = explicitBranch
    || (requirementName && taskName
      ? branchNames.requirementTaskBranch(requirementName, taskName)
      : branchNames.chainBranch(chainName));
  const entry = registerWorktree(project, projects, repoDir, { baseRef, branch });
  return {
    ...metaFrom(entry),
    chainName,
    ...(requirementName ? { requirementName } : {}),
    ...(taskName ? { taskName } : {}),
    ...(workspaceId ? { workspaceId, chainRootId: entry.worktreeId } : {}),
  };
}

function ensureBranchAt(repoDir, branch, baseRef) {
  if (!repoDir || !branch) return false;
  if (branchExists(repoDir, branch)) return true;
  const res = gitArgs(repoDir, ['branch', branch, baseRef || 'HEAD'], { allowFail: true });
  return !!res && res.status === 0;
}

// Called when a chain claims a goal. Ensures the requirement branch and goal
// branch exist in the workspace clone and switches the chain worktree onto
// the goal branch so all work for that goal happens on tmf/<goalName>.
function activateChainGoal(project, chainRoot, goal) {
  if (!project || !chainRoot || !goal) return null;
  const block = store.getBlock(chainRoot.id) || chainRoot;
  const meta = { ...(block.inputMeta || {}) };
  const conversationId = String(block.conversationId || meta.workspaceId || '').trim();
  if (!conversationId) return null;
  const convRow = store.getConversationRow(conversationId);
  if (!convRow) return null;
  const conversation = { id: convRow.id, title: convRow.title || '', name: convRow.name || '', projectId: convRow.project_id };
  const projects = store.listProjects();
  const info = ensureWorkspaceReady(project, conversation, projects);
  if (!info?.path) throw new Error('workspace clone is unavailable for goal branch setup');
  const repoDir = info.path;
  const workspaceBranch = info.branch || projectLayout.conversationWorkspaceBranch(conversation) || 'HEAD';
  const requirementId = String(goal.rawRequirementId || 'none').trim() || 'none';
  const rawRequirement = requirementId && requirementId !== 'none' ? store.getRawRequirement(requirementId) : null;
  const requirementName = String(rawRequirement?.name || '').trim() || requirementId;
  const goalName = String(goal.name || '').trim() || String(goal.id || 'goal');
  const goalBranch = branchNames.requirementTaskBranch(requirementName, goalName);
  let worktreeId = String(meta.worktreeId || '').trim();
  if (!worktreeId) {
    const chainName = String(meta.chainName || '').trim() || names.uniqueChainName(project.id);
    meta.chainName = chainName;
    const created = createAgentWorktree(project, projects, {
      conversationId,
      chainName,
      requirementName,
      taskName: goalName,
      branch: goalBranch,
    });
    worktreeId = created.worktreeId;
    meta.worktreeId = created.worktreeId;
    meta.chainRootId = created.chainRootId || created.worktreeId;
    meta.workspaceId = conversationId;
  }
  let wtDir = worktreePath(project, projects, worktreeId);
  if (!wtDir || !fs.existsSync(wtDir)) {
    wtDir = ensureWorktreeExists(project, projects, {
      worktreeId,
      worktreeBranch: goalBranch,
      workspaceId: conversationId,
    }) || '';
  }
  if (!wtDir) throw new Error('chain worktree is unavailable for goal branch setup');
  const current = gitOps.currentBranch(wtDir);
  if (current !== goalBranch) {
    let res = null;
    if (gitOps.branchExists(repoDir, goalBranch)) {
      res = gitArgs(wtDir, ['checkout', goalBranch], { allowFail: true });
    } else {
      // New chains branch from the workspace's current branch directly,
      // never from a shared requirement branch.
      res = gitArgs(wtDir, ['checkout', '-b', goalBranch, workspaceBranch], { allowFail: true });
    }
    if (!res || res.status !== 0) throw new Error(`failed to switch chain worktree to ${goalBranch}`);
  }
  meta.worktreeBranch = goalBranch;
  meta.activeGoalId = String(goal.id || '');
  meta.activeRequirementId = requirementId;
  meta.activeRequirementName = requirementName;
  meta.activeTaskName = goalName;
  meta.activeTestBundle = String(goal.testBundle || '');
  meta.activeBundleBranch = workspaceBranch;
  meta.activeRequirementBranch = workspaceBranch;
  meta.chainStatus = String(meta.chainStatus || 'active');
  meta.workspaceId = conversationId;
  const updated = store.updateBlock(block.id, { inputMeta: meta });
  if (updated) {
    try { eventsPublishBlock(updated); } catch (_) {}
  }
  return {
    worktreeId,
    worktreeBranch: goalBranch,
    bundleBranch: workspaceBranch,
    requirementId,
    requirementName,
    goalName,
    testBundle: String(goal.testBundle || ''),
    workspacePath: repoDir,
  };
}

function eventsPublishBlock(block) {
  try { require('./engine/events').publish({ type: 'block', block }); } catch (_) {}
}

// Child chain nodes inherit the parent worktree (so Orchestrators and serial
// tasks all work on the canvas branch). Only explicit fork requests (parallel
// dispatch threads, subagents) fork a new flat task branch:
// tmf/<worktreeId>.
function resolveChildWorktree(project, projects = [], options = {}) {
  const parentMeta = options.parentMeta || {};
  const parentId = parentMeta.worktreeId ? String(parentMeta.worktreeId) : '';
  const parentBranch = parentMeta.worktreeBranch ? String(parentMeta.worktreeBranch) : (parentId ? branchNameFor(parentId) : '');
  const workspaceId = String(parentMeta.workspaceId || options.conversationId || '').trim();
  const chainRootId = String(parentMeta.chainRootId || (parentId ? parentId : '')).trim();
  const fork = options.fork === true;
  if (!fork && parentId) {
    return {
      worktreeId: parentId,
      worktreeBranch: parentBranch || branchNameFor(parentId),
      ...(workspaceId ? { workspaceId } : {}),
      ...(chainRootId ? { chainRootId } : {}),
    };
  }
  const repo = ensureRepoReady(project);
  if (!parentId) {
    let baseRef = 'HEAD';
    let repoDir = repo.workspaceDir;
    const conversationId = String(options.conversationId || '').trim();
    if (conversationId && project.kind !== 'rhsi') {
      const convRow = store.getConversationRow(conversationId);
      if (convRow && convRow.project_id === project.id) {
        const conversation = { id: convRow.id, title: convRow.title || '', name: convRow.name || '', projectId: convRow.project_id };
        const info = ensureWorkspaceReady(project, conversation, projects);
        if (info?.path && isValidRepo(info.path)) repoDir = info.path;
        if (info?.branch && branchExists(repoDir, info.branch)) baseRef = info.branch;
      }
    }
    if (baseRef === 'HEAD') {
      const mainBranch = ensureProjectMainBranch(project);
      if (mainBranch && branchExists(repoDir, mainBranch)) baseRef = mainBranch;
    }
    const entry = registerWorktree(project, projects, repoDir, {
      baseRef,
      branchPrefix: branchNames.taskBranchPrefix(),
    });
    return {
      ...metaFrom(entry),
      ...(conversationId ? { workspaceId: conversationId, chainRootId: entry.worktreeId } : {}),
    };
  }
  const parentDir = ensureWorktreeExists(project, projects, {
    worktreeId: parentId,
    worktreeBranch: parentBranch,
    ...(workspaceId ? { workspaceId } : {}),
  });
  if (parentDir) {
    try {
      commitWorktreeSnapshot(parentDir, `TMF: snapshot before branch from ${parentId}`);
    } catch (error) {
      console.error(`worktree snapshot failed for ${parentId}:`, error?.message || error);
    }
  }
  let repoDir = '';
  try { repoDir = workspaceRepoDirForMeta({ workspaceId }, project, projects); } catch (_) {}
  if (!repoDir) repoDir = repo.workspaceDir;
  const baseRef = parentBranch && branchExists(repoDir, parentBranch) ? parentBranch : 'HEAD';
  const targetChainRoot = chainRootId || parentId;
  const branchPrefix = branchNames.taskBranchPrefix();
  const entry = registerWorktree(project, projects, repoDir, { baseRef, branchPrefix });
  return {
    ...metaFrom(entry),
    ...(workspaceId ? { workspaceId } : {}),
    ...(targetChainRoot ? { chainRootId: targetChainRoot } : {}),
  };
}

function worktreePathForBlock(block) {
  if (!block) return null;
  const convRow = block.conversationId ? store.getConversationRow(block.conversationId) : null;
  if (!convRow) return null;
  const project = store.getProject(convRow.project_id);
  if (!project) return null;
  const projects = store.listProjects();
  const mainInfo = workspaceMainInfoForBlock(block, project, projects);
  if (mainInfo) return mainInfo.path;
  const meta = block.inputMeta || {};
  if (!meta.worktreeId) return null;
  const dir = worktreePath(project, projects, meta.worktreeId);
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
      if (!nextMeta.worktreeId) return;
      const prev = block.inputMeta || {};
      const merged = { ...prev, worktreeId: nextMeta.worktreeId, worktreeBranch: nextMeta.worktreeBranch };
      if (nextMeta.chainName) merged.chainName = nextMeta.chainName;
      if (prev.worktreeId === merged.worktreeId && prev.worktreeBranch === merged.worktreeBranch && prev.chainName === merged.chainName) return;
      store.updateBlock(block.id, { inputMeta: merged });
      block.inputMeta = merged;
      changed += 1;
    };

    const skipTree = node => {
      if (!node || visited.has(node.id)) return;
      visited.add(node.id);
      for (const kid of childrenByParent.get(node.id) || []) skipTree(kid);
    };
    const visit = (block, parentMeta, siblingIndex) => {
      if (!block || visited.has(block.id)) return;
      const current = block.inputMeta || {};
      // Main Chain and its jobs operate directly on the workspace clone; they
      // never own a separate tmf/<id> worktree.
      if (current.workspaceMain === true || current.mainChain === true || current.mainChainJob) {
        skipTree(block);
        return;
      }
      visited.add(block.id);
      // Merged/abandoned chain worktrees are deleted on purpose. Skip the whole
      // subtree so descendant task blocks are never mistaken for orphan tasks
      // and never recreate their old worktrees/branches on restart/backfill.
      if (block.kind === 'agent' && chainRootCleaned(current)) {
        skipTree(block);
        return;
      }
      if (current.worktreeCleaned === true) {
        skipTree(block);
        return;
      }
      let nextMeta = {
        worktreeId: current.worktreeId || '',
        worktreeBranch: current.worktreeBranch || '',
        chainName: current.chainName || '',
      };
      if (block.kind === 'agent') {
        const chainName = String(nextMeta.chainName || '').trim() || names.uniqueChainName(project.id);
        nextMeta.chainName = chainName;
        if (nextMeta.worktreeId) {
          const dir = ensureWorktreeExists(project, projects, nextMeta);
          if (!dir) {
            try { nextMeta = createAgentWorktree(project, projects, { conversationId: conv.id, chainName }); } catch (error) { console.error(`agent worktree backfill failed:`, error?.message || error); }
          } else if (!nextMeta.worktreeBranch) {
            nextMeta.worktreeBranch = branchNames.chainBranch(chainName);
          }
        } else {
          try { nextMeta = createAgentWorktree(project, projects, { conversationId: conv.id, chainName }); } catch (error) { console.error(`agent worktree backfill failed:`, error?.message || error); }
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
    // Orphan task blocks (no Agent root) also get a standalone worktree, but
    // descendants of a cleaned/merged chain root must never be restored.
    for (const block of blocks.sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0))) {
      if (block.kind !== 'task' || visited.has(block.id)) continue;
      const root = chainRootForBlock(block);
      if (root && chainRootCleaned(root.inputMeta)) {
        skipTree(block);
        continue;
      }
      visit(block, null, 0);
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
  const mainInfo = workspaceMainInfoForBlock(block, project, projects);
  if (mainInfo) {
    return { worktreeId: '', branch: mainInfo.branch, path: mainInfo.path, mainChain: true };
  }
  if (meta.worktreeCleaned === true) return null;
  const ownerRoot = chainRootForBlock(block);
  if (ownerRoot && chainRootCleaned(ownerRoot.inputMeta)) return null;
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
        workspaceId: convId,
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
  const dir = entry.path || path.join(folder, entry.worktreeId);
  const candidates = [];
  const wsDir = workspacePathForConversation(project, projects, entry.workspaceId);
  if (wsDir && isValidRepo(wsDir)) candidates.push(wsDir);
  const mainDir = projectLayout.workspaceDirFor(project);
  if (mainDir && isValidRepo(mainDir) && !candidates.includes(mainDir)) candidates.push(mainDir);
  for (const repoDir of candidates) {
    if (fs.existsSync(dir)) {
      spawnSync('git', ['worktree', 'remove', '--force', '--force', dir], {
        cwd: repoDir, encoding: 'utf8', windowsHide: true, timeout: 30000,
      });
    }
  }
  if (fs.existsSync(dir)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  }
  if (!fs.existsSync(dir)) {
    const branch = String(entry.branch || branchNameFor(entry.worktreeId));
    for (const repoDir of candidates) {
      spawnSync('git', ['worktree', 'prune'], { cwd: repoDir, encoding: 'utf8', windowsHide: true, timeout: 30000 });
      if (branch.startsWith(BRANCH_PREFIX) && branchExists(repoDir, branch)) {
        spawnSync('git', ['branch', '-D', branch], { cwd: repoDir, encoding: 'utf8', windowsHide: true, timeout: 30000 });
      }
    }
  }
  try { fs.rmdirSync(folder); } catch (_) {}
  return !fs.existsSync(dir);
}

// Delete one merged worktree directory and its TMF-owned branch. Used when a
// parallel subtask has already merged back into its parent/orchestrator branch.
function removeWorktreeById(project, projects, worktreeId, branch = '', workspaceId = '') {
  const id = String(worktreeId || '').trim();
  if (!project || !id) return false;
  return removeWorktreeEntry(project, projects, {
    worktreeId: id,
    workspaceId: String(workspaceId || '').trim(),
    branch: String(branch || branchNameFor(id)),
    path: worktreePath(project, projects, id),
  });
}

// Delete every worktree directory and TMF-owned branch owned by one canvas.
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
        if (fs.existsSync(dir)) {
          try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
        }
        // Remove the TMF-owned branch that belonged to this worktree once it is
        // no longer checked out anywhere (non-TMF branches are never touched).
        if (/^[a-z0-9]{6}$/.test(name) && branchExists(workspace, branchNameFor(name))) {
          spawnSync('git', ['branch', '-D', branchNameFor(name)], { cwd: workspace, encoding: 'utf8', windowsHide: true, timeout: 30000 });
        }
      }
    }
    spawnSync('git', ['worktree', 'prune'], { cwd: workspace, encoding: 'utf8', windowsHide: true, timeout: 30000 });
    // Drop the internal workspace branches of this project's conversations
    // only (several TMF projects may point at the same git repository).
    let conversations = [];
    try { conversations = store.listConversations(project.id); } catch (_) { conversations = []; }
    for (const conv of conversations) {
      const branch = workspaceBranchFor(conv);
      if (branch && branchExists(workspace, branch)) {
        spawnSync('git', ['branch', '-D', branch], { cwd: workspace, encoding: 'utf8', windowsHide: true, timeout: 30000 });
      }
      let blocks = [];
      try { blocks = store.listBlocks(conv.id, { includeCompacted: true, compact: true }); } catch (_) { blocks = []; }
      for (const block of blocks) {
        const b = String(block?.inputMeta?.worktreeBranch || '').trim();
        if (!b || !b.startsWith(BRANCH_PREFIX) || !branchExists(workspace, b)) continue;
        spawnSync('git', ['branch', '-D', b], { cwd: workspace, encoding: 'utf8', windowsHide: true, timeout: 30000 });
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
  chainBranchFor,
  workerBranchFor,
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
  activateChainGoal,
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
