'use strict';

// Semantic branch naming for requirement work:
//   requirement/test-bundle branch: yah/req/<requirementId>/tb/<testBundle>
//   goal branch:                    yah/req/<req>/goal/<testBundle>/<goalId>
//   parallel task branch:           yah/req/<req>/task/<testBundle>/<goalId>/<shortId>
//
// Git refs cannot have both a branch `.../tb/foo` and a child branch
// `.../tb/foo/goal/bar` (file/directory conflict), so goal and task branches
// live in sibling namespaces under the requirement id instead of nesting under
// the bundle ref. Pending/unassigned chain canvases use yah/pending/<shortId>.
//
// Legacy nested names (`.../tb/<bundle>/goal/<goalId>[/task/<id>]`) remain
// parseable for older metadata/branches.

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
  const req = requirementSegment(requirementId);
  const bundle = branchSegment(testBundle, 'general');
  const goal = branchSegment(goalId, 'goal');
  return `yah/req/${req}/goal/${bundle}/${goal}`;
}

function taskBranchPrefix(parentBranch) {
  const branch = String(parentBranch || '').trim();
  // Current goal branch: yah/req/<req>/goal/<bundle>/<goal>
  let match = /^yah\/req\/([^/]+)\/goal\/([^/]+)\/([^/]+)$/.exec(branch);
  if (match) return `yah/req/${match[1]}/task/${match[2]}/${match[3]}/`;
  // Current task branch: yah/req/<req>/task/<bundle>/<goal>/<shortId>
  match = /^yah\/req\/([^/]+)\/task\/([^/]+)\/([^/]+)\/[^/]+$/.exec(branch);
  if (match) return `yah/req/${match[1]}/task/${match[2]}/${match[3]}/`;
  // Legacy nested goal or task branch: yah/req/<req>/tb/<bundle>/goal/<goal>[/task/<id>]
  match = /^yah\/req\/([^/]+)\/tb\/([^/]+)\/goal\/([^/]+)(?:\/task\/[^/]+)?$/.exec(branch);
  if (match) return `yah/req/${match[1]}/task/${match[2]}/${match[3]}/`;
  // Legacy nested bundle task branch: yah/req/<req>/tb/<bundle>/task/<id>
  match = /^yah\/req\/([^/]+)\/tb\/([^/]+)(?:\/task\/[^/]+)?$/.exec(branch);
  if (match) return `yah/req/${match[1]}/task/${match[2]}/loose/`;
  return 'yah/task/';
}

function parseBranch(branch) {
  const value = String(branch || '').trim();
  let match = /^yah\/req\/([^/]+)\/goal\/([^/]+)\/([^/]+)$/.exec(value);
  if (match) return { kind: 'goal', requirementId: match[1], testBundle: match[2], goalId: match[3] };
  match = /^yah\/req\/([^/]+)\/task\/([^/]+)\/([^/]+)\/[^/]+$/.exec(value);
  if (match) return { kind: 'task', requirementId: match[1], testBundle: match[2], goalId: match[3] };
  // Legacy nested goal / task branches.
  match = /^yah\/req\/([^/]+)\/tb\/([^/]+)\/goal\/([^/]+)(?:\/task\/[^/]+)?$/.exec(value);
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
