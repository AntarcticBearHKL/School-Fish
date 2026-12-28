'use strict';

// Read-only commit DAG + deterministic lane assignment for the MergeManager
// Git tree view. Front-end renders these positions with Cytoscape.js (preset
// layout), so the layout itself stays framework-free and unit-testable.
const gitOps = require('./git-ops');

const RECORD_SEP = '\x1e';
const FIELD_SEP = '\x1f';
const MAX_COMMITS = 160;

function assignLanes(commits) {
  const byHash = new Map(commits.map(commit => [commit.hash, commit]));
  const lanes = [];
  let maxLane = -1;
  for (const commit of commits) {
    commit.lane = -1;
  }
  for (const commit of commits) {
    const known = lanes.indexOf(commit.hash);
    let lane = known;
    if (lane === -1) {
      lane = lanes.indexOf(null);
      if (lane === -1) { lane = lanes.length; lanes.push(null); }
    }
    commit.lane = lane;
    if (lane > maxLane) maxLane = lane;
    const parents = commit.parents.filter(parent => byHash.has(parent));
    const first = parents[0] || null;
    lanes[lane] = first && !lanes.some((hash, index) => index !== lane && hash === first) ? first : null;
    for (const parent of parents.slice(1)) {
      if (lanes.includes(parent)) continue;
      let slot = lanes.indexOf(null);
      if (slot === -1) { slot = lanes.length; lanes.push(null); }
      lanes[slot] = parent;
    }
    while (lanes.length && lanes[lanes.length - 1] === null) lanes.pop();
  }
  return maxLane + 1;
}

function collectGraph({ workspace, mainBranch, branches = [] }) {
  const refEntries = [];
  if (mainBranch && gitOps.branchExists(workspace, mainBranch)) {
    refEntries.push({ name: mainBranch, kind: 'main', worktreeId: '', branch: mainBranch });
  }
  const seen = new Set(refEntries.map(entry => entry.branch));
  for (const item of branches) {
    if (!item?.branch || seen.has(item.branch)) continue;
    if (!gitOps.branchExists(workspace, item.branch)) continue;
    seen.add(item.branch);
    refEntries.push({ name: item.branch, kind: 'worktree', worktreeId: item.worktreeId || '', branch: item.branch });
  }
  const mainTip = refEntries.find(entry => entry.kind === 'main')?.branch || '';
  const tips = refEntries.map(entry => {
    const tip = gitOps.revParse(workspace, `refs/heads/${entry.branch}`);
    let uniqueCommits = [];
    if (tip && entry.kind === 'worktree' && mainTip) {
      const uniq = gitOps.run(workspace, ['rev-list', `${mainTip}..refs/heads/${entry.branch}`]);
      uniqueCommits = uniq.ok ? uniq.out.split(/\s+/).filter(Boolean) : [];
    }
    return { ...entry, tip, uniqueCommits };
  });
  const refArgs = refEntries.map(entry => `refs/heads/${entry.branch}`);
  if (!refArgs.length) return { commits: [], branches: tips, laneCount: 0, truncated: false };
  const format = `%H${FIELD_SEP}%P${FIELD_SEP}%an${FIELD_SEP}%at${FIELD_SEP}%s${RECORD_SEP}`;
  const res = gitOps.run(workspace, ['log', '--topo-order', '--date-order', `--max-count=${MAX_COMMITS + 1}`, `--format=${format}`, ...refArgs], { timeout: 30000 });
  if (!res.ok) return { commits: [], branches: tips, laneCount: 0, truncated: false, error: res.text };
  const rows = res.stdout.split(RECORD_SEP).map(part => part.trim()).filter(Boolean).map(part => {
    const fields = part.split(FIELD_SEP);
    return {
      hash: fields[0] || '',
      parents: String(fields[1] || '').split(/\s+/).filter(Boolean),
      author: fields[2] || '',
      time: Number(fields[3]) || 0,
      subject: fields[4] || '',
    };
  }).filter(row => row.hash);
  const truncated = rows.length > MAX_COMMITS;
  const commits = rows.slice(0, MAX_COMMITS);
  const tipsByHash = new Map();
  for (const tip of tips) {
    if (!tip.tip) continue;
    if (!tipsByHash.has(tip.tip)) tipsByHash.set(tip.tip, []);
    tipsByHash.get(tip.tip).push(tip);
  }
  for (const commit of commits) {
    commit.short = commit.hash.slice(0, 7);
    commit.isMerge = commit.parents.length > 1;
    commit.refs = (tipsByHash.get(commit.hash) || []).map(tip => ({
      name: tip.name, kind: tip.kind, worktreeId: tip.worktreeId || '', branch: tip.branch,
    }));
  }
  const laneCount = assignLanes(commits);
  return {
    commits,
    branches: tips,
    laneCount,
    truncated,
  };
}

module.exports = { assignLanes, collectGraph, MAX_COMMITS };
