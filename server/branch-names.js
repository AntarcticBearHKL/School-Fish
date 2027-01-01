'use strict';

// Entity branch naming under tmf/. New work chains get a two-segment branch
// named after their requirement and task goal:
//   work chain:  tmf/<requirementName>/<taskName>
// The automatic Main Chain never owns a worktree branch; workspaces use their
// own workspace branch tmf/<workspaceName>. Legacy flat names remain readable:
//   workspace:   tmf/<workspaceName>
//   chain:       tmf/<chainName>
//   requirement: tmf/<requirementName> (legacy only; never created for new work)
//   goal/task:   tmf/<worktreeId>
// Never create both tmf/<name> and tmf/<name>/<child> in the same repo: Git
// refs cannot hold a file and directory at the same path (D/F conflict).

const PREFIX = 'tmf/';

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

function requirementTaskBranch(requirementName, taskName) {
  const requirement = branchSegment(requirementName, 'requirement');
  const task = branchSegment(taskName, 'task');
  return `${PREFIX}${requirement}/${task}`;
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
  let match = /^tmf\/([a-z0-9._-]+)\/([a-z0-9._-]+)$/.exec(value);
  if (match) return { kind: 'requirement-task', requirementName: match[1], taskName: match[2], name: `${match[1]}/${match[2]}` };
  match = /^tmf\/([a-z]+[0-9]{6})$/.exec(value);
  if (match) return { kind: 'entity', name: match[1] };
  match = /^tmf\/([a-z0-9]{6})$/.exec(value);
  if (match) return { kind: 'task', id: match[1], name: match[1] };
  return null;
}

module.exports = {
  PREFIX,
  branchSegment,
  namedBranch,
  workspaceBranch,
  chainBranch,
  requirementTaskBranch,
  requirementBranch,
  goalBranch,
  taskBranchPrefix,
  taskBranch,
  bundleBranch,
  parseBranch,
};
