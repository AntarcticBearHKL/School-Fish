'use strict';

// Storage layout under <dataDir>:
//   agent/_system/<role>/         System Agent template (default prompts/tools for new projects)
//   agent/<project>/<role>/       per-project Agent memory + custom tools (orch / worker)
// Project code itself lives in the project's own directories. When a project
// is created without .git, TMF runs `git init` and creates an initial commit
// (needed as the baseline for per-Agent git worktrees). Existing repositories
// are left untouched. Worktree folders live under <repoRoot>/<project>/<id>.
const fs = require('node:fs');
const path = require('node:path');
const connection = require('./db/connection');
const branchNames = require('./branch-names');

const AGENT_DIR = 'agent';
const SYSTEM_AGENT_DIR = '_system';
const WORKSPACE_BRANCH_PREFIX = 'tmf/';
const LEGACY_WORKSPACE_BRANCH_PREFIX = 'tmf-ws/';

function dataDir() {
  return path.resolve(connection.dataPath(''));
}

function repoRoot() {
  return process.env.TMF_REPO_DIR ? path.resolve(process.env.TMF_REPO_DIR) : path.join(path.resolve(__dirname, '..'), 'repo');
}

function basePaths() {
  const root = dataDir();
  return {
    root,
    agentRoot: path.join(root, AGENT_DIR),
  };
}

function safeFolderName(value, fallback = 'project') {
  let name = String(value || '').trim()
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim();
  if (!name) name = String(fallback || 'project').replace(/[^A-Za-z0-9_-]/g, '_') || 'project';
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(name)) name = `_${name}`;
  return name.slice(0, 80);
}

function orderedProjects(projects) {
  return [...(Array.isArray(projects) ? projects : [])].sort((a, b) => (
    (Number(a.sortOrder) || 0) - (Number(b.sortOrder) || 0)
    || (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0)
    || String(a.id || '').localeCompare(String(b.id || ''))
  ));
}

function folderNameFor(project, projects = []) {
  const base = safeFolderName(project?.name, project?.id || 'project');
  const lower = base.toLowerCase();
  const peers = orderedProjects(projects).filter(item => safeFolderName(item.name, item.id).toLowerCase() === lower);
  const index = peers.findIndex(item => item.id === project?.id);
  const suffix = String(project?.id || '').replace(/[^A-Za-z0-9]/g, '').slice(-4) || String(Math.max(1, index + 1));
  let name = index > 0 ? `${base}-${suffix}` : base;
  // `_system` is reserved for the System Agent template folders.
  if (name.toLowerCase() === SYSTEM_AGENT_DIR) name = `${base}-${suffix}`;
  return name;
}

function workspaceDirFor(project) {
  const directories = Array.isArray(project?.directories) ? project.directories : [];
  for (const raw of directories) {
    const value = String(raw || '').trim();
    if (!value) continue;
    try {
      if (fs.statSync(value).isDirectory()) return path.resolve(value);
    } catch (_) { /* skip missing directories */ }
  }
  return null;
}

// Each project's git worktrees live under <repoRoot>/<project-folder>. A
// workspace (conversation) owns a full working copy under
// <project-folder>/workspaces/<workspace-folder>; chains under that workspace
// get plain git worktrees that only contain repository-tracked files.
function projectRepoDir(project, projects = []) {
  return path.join(repoRoot(), folderNameFor(project, projects));
}

function workspaceFolderName(conversation) {
  const title = String(conversation?.title || '').trim();
  const match = title.match(/^workspace\s+(\d+)$/i);
  if (match) return `workspace-${match[1]}`;
  return safeFolderName(title || conversation?.id, conversation?.id || 'workspace');
}

function conversationWorkspaceDir(project, conversation, projects = []) {
  if (!project || !conversation) return '';
  return path.join(projectRepoDir(project, projects), 'workspaces', workspaceFolderName(conversation));
}

function workspaceNameFor(conversation) {
  let name = String(conversation?.name || '').trim();
  if (!name && conversation?.id) {
    try {
      const { getDb } = require('./db/connection');
      const row = getDb().prepare('SELECT name FROM conversations WHERE id = ?').get(String(conversation.id));
      name = String(row?.name || '').trim();
    } catch (_) { name = ''; }
  }
  return name || String(conversation?.id || '').trim();
}

function conversationWorkspaceBranch(conversation) {
  const name = workspaceNameFor(conversation);
  return name ? branchNames.workspaceBranch(name) : '';
}

function isInternalBranch(branch) {
  const name = String(branch || '');
  return name.startsWith('tmf/') || name.startsWith(LEGACY_WORKSPACE_BRANCH_PREFIX);
}

function gitDirFor(project) {
  const workspace = workspaceDirFor(project);
  return workspace ? path.join(workspace, '.git') : null;
}

function pathsForProject(project, projects = []) {
  const base = basePaths();
  const name = folderNameFor(project, projects);
  return {
    name,
    projectAgentDir: path.join(base.agentRoot, name),
    workspaceDir: workspaceDirFor(project),
    gitDir: gitDirFor(project),
  };
}

function ensureBaseLayout() {
  const base = basePaths();
  fs.mkdirSync(base.agentRoot, { recursive: true });
  return base;
}

function ensureProjectGit(project) {
  let workspace = workspaceDirFor(project);
  if (!workspace) {
    const requested = (Array.isArray(project?.directories) ? project.directories : [])
      .map(value => String(value || '').trim())
      .find(Boolean);
    if (requested) {
      try {
        fs.mkdirSync(path.resolve(requested), { recursive: true });
        workspace = path.resolve(requested);
      } catch (error) {
        console.error(`project directory creation failed for ${requested}:`, error?.message || error);
      }
    }
  }
  if (!workspace) return { workspaceDir: null, gitDir: null, initialized: false };
  const gitDir = path.join(workspace, '.git');
  if (fs.existsSync(gitDir)) return { workspaceDir: workspace, gitDir, initialized: false };
  try {
    const worktrees = require('./worktrees');
    const repo = worktrees.initProjectRepository(workspace);
    return { workspaceDir: workspace, gitDir: repo.gitDir, initialized: true };
  } catch (error) {
    console.error(`project git init failed for ${workspace}:`, error?.message || error);
    return { workspaceDir: workspace, gitDir: null, initialized: false };
  }
}

function ensureProjectLayout(project, projects = []) {
  ensureBaseLayout();
  const paths = pathsForProject(project, projects);
  fs.mkdirSync(paths.projectAgentDir, { recursive: true });
  const git = ensureProjectGit(project);
  let mainBranch = '';
  try { mainBranch = require('./worktrees').ensureProjectMainBranch(project); } catch (_) {}
  return {
    ...paths,
    workspaceDir: git.workspaceDir,
    gitDir: git.gitDir,
    gitInitialized: git.initialized,
    mainBranch,
  };
}

function ensureAllProjectsLayout(projects = []) {
  ensureBaseLayout();
  return (Array.isArray(projects) ? projects : []).map(project => ensureProjectLayout(project, projects));
}

function renameDirIfNeeded(from, to) {
  if (!from || !to || from === to || !fs.existsSync(from) || fs.existsSync(to)) return false;
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.renameSync(from, to);
  return true;
}

function syncProjectLayout(previous, current, projectsBefore = [], projectsAfter = []) {
  ensureBaseLayout();
  if (previous && current) {
    const oldPaths = pathsForProject(previous, projectsBefore);
    const newPaths = pathsForProject(current, projectsAfter);
    renameDirIfNeeded(oldPaths.projectAgentDir, newPaths.projectAgentDir);
    if (previous.name !== current.name) {
      try { require('./worktrees').renameProjectWorktrees(previous, current, projectsBefore, projectsAfter); }
      catch (error) { console.error('project worktree rename failed:', error?.message || error); }
    }
  }
  return ensureProjectLayout(current, projectsAfter);
}

function removeProjectLayout(project, projects = []) {
  if (!project) return false;
  const paths = pathsForProject(project, projects);
  try { require('./worktrees').removeProjectWorktrees(project, projects); }
  catch (error) { console.error('project worktree cleanup failed:', error?.message || error); }
  fs.rmSync(paths.projectAgentDir, { recursive: true, force: true });
  return true;
}

module.exports = {
  AGENT_DIR,
  SYSTEM_AGENT_DIR,
  WORKSPACE_BRANCH_PREFIX,
  LEGACY_WORKSPACE_BRANCH_PREFIX,
  dataDir,
  repoRoot,
  projectRepoDir,
  workspaceFolderName,
  workspaceNameFor,
  conversationWorkspaceDir,
  conversationWorkspaceBranch,
  isInternalBranch,
  basePaths,
  safeFolderName,
  folderNameFor,
  workspaceDirFor,
  gitDirFor,
  pathsForProject,
  ensureBaseLayout,
  ensureProjectGit,
  ensureProjectLayout,
  ensureAllProjectsLayout,
  syncProjectLayout,
  removeProjectLayout,
};
