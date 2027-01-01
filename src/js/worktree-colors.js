'use strict';

/*
 * Macaron palette for canvas edges: every worktree id gets one pastel color,
 * so all edges inside (and entering) the same worktree share a color.
 * - Linear continuation (same worktree id) reuses the color.
 * - Every fork (child with a new worktree id) picks a contrasting hue against
 *   the parent worktree, ancestor worktrees and earlier sibling forks, so
 *   nearby branches never collapse into similar colors.
 */
(function () {
  const SFH = (window.SFH = window.SFH || {});
  const PALETTE = [
    '#f2a7b8', '#f5b08a', '#f1cd6a', '#b9d98e', '#86d6b9', '#7fd3d2',
    '#8cc5ee', '#a8b4ee', '#b3a4e6', '#d6a5e3', '#eb9fc4', '#f29a93',
  ];

  function worktreeIdOf(block) {
    return String(block?.inputMeta?.worktreeId || '').trim();
  }

  function hueOf(hex) {
    const value = String(hex || '').replace('#', '');
    if (value.length !== 6) return 0;
    const r = parseInt(value.slice(0, 2), 16) / 255;
    const g = parseInt(value.slice(2, 4), 16) / 255;
    const b = parseInt(value.slice(4, 6), 16) / 255;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const delta = max - min;
    if (!delta) return 0;
    let hue = max === r ? ((g - b) / delta) % 6 : max === g ? (b - r) / delta + 2 : (r - g) / delta + 4;
    hue *= 60;
    return hue < 0 ? hue + 360 : hue;
  }

  function hueDistance(a, b) {
    const diff = Math.abs(a - b) % 360;
    return diff > 180 ? 360 - diff : diff;
  }

  const HUE_BY_COLOR = new Map(PALETTE.map(color => [color, hueOf(color)]));

  function pickColor(strongHues, weakHues, used) {
    const unused = PALETTE.filter(color => !used.has(color));
    const pool = unused.length ? unused : PALETTE;
    let best = null;
    for (const color of pool) {
      const hue = HUE_BY_COLOR.get(color) || 0;
      let minStrong = 180;
      let strongSum = 0;
      for (const reference of strongHues) {
        const distance = hueDistance(hue, reference);
        if (distance < minStrong) minStrong = distance;
        strongSum += distance;
      }
      const strongAvg = strongHues.length ? strongSum / strongHues.length : 0;
      let weakSum = 0;
      for (const reference of weakHues) weakSum += hueDistance(hue, reference);
      const weakAvg = weakHues.length ? weakSum / weakHues.length : 0;
      // Contrast hue first: maximize the closest strong reference (parent /
      // ancestors / sibling forks), then average distance and overall spread.
      const score = (strongHues.length ? minStrong * 1000 + strongAvg * 10 : 0)
        + weakAvg * 0.5
        + (PALETTE.length - PALETTE.indexOf(color)) * 0.001;
      if (!best || score > best.score) best = { color, score };
    }
    return best ? best.color : PALETTE[0];
  }

  let lastAssignKey = '';
  let lastAssignColors = new Map();
  function assign(blocks) {
    const list = Array.isArray(blocks) ? blocks : [];
    const assignKey = list.map(block => `${block?.id || ''}\u0001${block?.parentBlockId || ''}\u0001${worktreeIdOf(block)}`).join('\u0002');
    if (assignKey === lastAssignKey) return lastAssignColors;
    const byId = new Map(list.map(block => [block.id, block]));
    const colors = new Map();
    const used = new Set();
    const forksByParent = new Map();
    for (const block of list) {
      const wt = worktreeIdOf(block);
      if (!wt || colors.has(wt)) continue;
      const parent = block.parentBlockId ? byId.get(block.parentBlockId) : null;
      const parentWt = parent ? worktreeIdOf(parent) : '';
      const forkFrom = parentWt && parentWt !== wt ? parentWt : '';
      const strongHues = [];
      const strongSeen = new Set();
      const addStrong = color => {
        if (!color || strongSeen.has(color)) return;
        strongSeen.add(color);
        strongHues.push(hueOf(color));
      };
      if (forkFrom) {
        for (const color of forksByParent.get(forkFrom) || []) addStrong(color);
        // Walk the parent chain so a fork also contrasts with ancestor
        // worktrees it branches away from, not only the immediate parent.
        let cursor = parent;
        const guard = new Set();
        while (cursor && !guard.has(cursor.id)) {
          guard.add(cursor.id);
          addStrong(colors.get(worktreeIdOf(cursor)));
          cursor = cursor.parentBlockId ? byId.get(cursor.parentBlockId) : null;
        }
      }
      const weakHues = [...colors.values()].map(hueOf);
      const color = pickColor(strongHues, weakHues, used);
      colors.set(wt, color);
      used.add(color);
      if (forkFrom) {
        if (!forksByParent.has(forkFrom)) forksByParent.set(forkFrom, []);
        forksByParent.get(forkFrom).push(color);
      }
    }
    lastAssignKey = assignKey;
    lastAssignColors = colors;
    return colors;
  }

  function edgeColor(edge, byId, colors) {
    const to = byId?.get?.(edge?.to);
    const from = byId?.get?.(edge?.from);
    const id = worktreeIdOf(to) || worktreeIdOf(from);
    return (id && colors?.get?.(id)) || '';
  }

  SFH.worktreeColors = { PALETTE, assign, edgeColor, worktreeIdOf, hueOf, hueDistance };
})();
