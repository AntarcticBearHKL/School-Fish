'use strict';

// Flat name-only branches. Every entity branch is a single leaf under sfh/
// using only the entity's own random name (noun + 6 digits):
//   workspace:   sfh/<workspaceName>
//   chain:       sfh/<chainName>
//   requirement: sfh/<requirementName>
//   goal:        sfh/<goalName>
//   task:        sfh/<worktreeId>
// Entity kinds and their ws -> chain -> requirement -> goal relationships are
// stored in the database; names are unique per project, so a branch name maps
// back to exactly one entity. Keeping every branch a leaf also avoids Git
// parent/child ref (D/F) conflicts.

const PREFIX = 'sfh/';

function branchSegment(value, fallback = 'item') {
  let text = String(value ?? '').trim().toLowerCase();
  if (!text) return fallback;
  text = text
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  if (!text) return fallback;
  if (text.length > 64) {
    let hash = 0;
    for (let i = 0; i < text.length; i += 1) hash = ((hash * 31) + text.charCodeAt(i)) >>> 0;
    text = `${text.slice(0, 50)}-${hash.toString(36).slice(0, 6)}`;
  }
  return text;
}

function namedBranch(name, fallback = 'item') {
  return `${PREFIX}${branchSegment(name, fallback)}`;
}

function workspaceBranch(workspaceName) {
  return namedBranch(workspaceName, 'workspace');
}

function chainBranch(chainName) {
  return namedBranch(chainName, 'chain');
}

function requirementBranch(requirementName) {
  return namedBranch(requirementName, 'requirement');
}

function goalBranch(goalName) {
  return namedBranch(goalName, 'goal');
}

function taskBranchPrefix() {
  return PREFIX;
}

function taskBranch(taskId) {
  return `${PREFIX}${branchSegment(taskId, 'task')}`;
}

// Kept as an alias for older callers; requirements have one integration
// branch named after the requirement itself.
function bundleBranch(requirementName) {
  return requirementBranch(requirementName);
}

function parseBranch(branch) {
  const value = String(branch || '').trim();
  let match = /^sfh\/([a-z]+[0-9]{6})$/.exec(value);
  if (match) return { kind: 'entity', name: match[1] };
  match = /^sfh\/([a-z0-9]{6})$/.exec(value);
  if (match) return { kind: 'task', id: match[1], name: match[1] };
  return null;
}

module.exports = {
  PREFIX,
  branchSegment,
  namedBranch,
  workspaceBranch,
  chainBranch,
  requirementBranch,
  goalBranch,
  taskBranchPrefix,
  taskBranch,
  bundleBranch,
  parseBranch,
};
