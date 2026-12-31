'use strict';

// Semantic branch naming for requirement work:
//   requirement/test-bundle branch: yah/req/<requirementId>/tb/<testBundle>
//   goal branch:                    yah/req/<req>/tb/<bundle>/goal/<goalId>
//   parallel task branch:           yah/req/<req>/tb/<bundle>/goal/<goalId>/task/<shortId>
// Pending/unassigned chain canvases use yah/pending/<shortId> until a goal is claimed.

function branchSegment(value, fallback = 'general') {
  let text = String(value ?? '').trim().toLowerCase();
  if (!text) return fallback;
  text = text
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  if (!text) return fallback;
  if (text.length > 48) {
    let hash = 0;
    for (let i = 0; i < text.length; i += 1) hash = ((hash * 31) + text.charCodeAt(i)) >>> 0;
    text = `${text.slice(0, 36)}-${hash.toString(36).slice(0, 6)}`;
  }
  return text;
}

function requirementSegment(requirementId) {
  return branchSegment(requirementId, 'unassigned');
}

function bundleBranch(requirementId, testBundle) {
  const req = requirementSegment(requirementId);
  const bundle = branchSegment(testBundle, 'general');
  return `yah/req/${req}/tb/${bundle}`;
}

function goalBranch(requirementId, testBundle, goalId) {
  const goal = branchSegment(goalId, 'goal');
  return `${bundleBranch(requirementId, testBundle)}/goal/${goal}`;
}

function taskBranchPrefix(parentBranch) {
  const branch = String(parentBranch || '').trim();
  const match = /^(yah\/req\/[^/]+\/tb\/[^/]+(?:\/goal\/[^/]+)?)(?:\/task\/[^/]+)?$/.exec(branch);
  if (match) return `${match[1]}/task/`;
  return 'yah/task/';
}

function parseBranch(branch) {
  const value = String(branch || '').trim();
  let match = /^yah\/req\/([^/]+)\/tb\/([^/]+)\/goal\/([^/]+)(?:\/task\/[^/]+)?$/.exec(value);
  if (match) return { kind: 'goal', requirementId: match[1], testBundle: match[2], goalId: match[3] };
  match = /^yah\/req\/([^/]+)\/tb\/([^/]+)(?:\/task\/[^/]+)?$/.exec(value);
  if (match) return { kind: 'bundle', requirementId: match[1], testBundle: match[2], goalId: '' };
  return null;
}

module.exports = {
  branchSegment,
  bundleBranch,
  goalBranch,
  taskBranchPrefix,
  parseBranch,
};
