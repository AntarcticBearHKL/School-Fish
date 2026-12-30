'use strict';

// Storage layout under <dataDir>:
//   memory/<project>/             short-term project memory (work index lives in SQLite)
//   agent/_system/<role>/         System Agent template (default prompts/tools for new projects)
//   agent/<project>/<role>/       per-project Agent memory + custom tools (orch / worker)
// Project code itself lives in the project's own directories. When a project
// is created without .git, YAH runs `git init` and creates an initial commit
// (needed as the baseline for per-Agent git worktrees). Existing repositories
// are left untouched. Worktree folders live under <repoRoot>/<project>/<id>.
const fs = require('node:fs');
const path = require('node:path');
const connection = require('./db/connection');

const MEMORY_DIR = 'memory';
const AGENT_DIR = 'agent';
const SYSTEM_AGENT_DIR = '_system';

function dataDir() {
  return path.resolve(connection.dataPath(''));
}

function basePaths() {
  const root = dataDir();
  return {
    root,
    memoryRoot: path.join(root, MEMORY_DIR),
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

function gitDirFor(project) {
  const workspace = workspaceDirFor(project);
  return workspace ? path.join(workspace, '.git') : null;
}

function pathsForProject(project, projects = []) {
  const base = basePaths();
  const name = folderNameFor(project, projects);
  return {
    name,
    memoryDir: path.join(base.memoryRoot, name),
    projectAgentDir: path.join(base.agentRoot, name),
    workspaceDir: workspaceDirFor(project),
    gitDir: gitDirFor(project),
  };
}

function ensureBaseLayout() {
  const base = basePaths();
  fs.mkdirSync(base.memoryRoot, { recursive: true });
  fs.mkdirSync(base.agentRoot, { recursive: true });
  return base;
}

function ensureProjectGit(project) {
  const workspace = workspaceDirFor(project);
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
  fs.mkdirSync(paths.memoryDir, { recursive: true });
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
    renameDirIfNeeded(oldPaths.memoryDir, newPaths.memoryDir);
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
  fs.rmSync(paths.memoryDir, { recursive: true, force: true });
  fs.rmSync(paths.projectAgentDir, { recursive: true, force: true });
  return true;
}

module.exports = {
  MEMORY_DIR,
  AGENT_DIR,
  SYSTEM_AGENT_DIR,
  dataDir,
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
