'use strict';

(function () {
  const SFH = (window.SFH = window.SFH || {});

  const NODE_W = 252;
  // Goal frame: 252px card + 14px padding on both sides + 1px border.
  const GOAL_WIDTH = 282;
  const COL_SPACING = 274;
  // Vertical connector distance leaves room for the taller node shell (task
  // card) and the selected node's bottom toolbar.
  const ROW_GAP = 248;
  const Y0 = 24;
  const MARGIN = 36;
  const BOTTOM_HEIGHT = 220;
  // Vertical connector distance between connected units: compact chain with
  // room for a visible hairline + arrowhead.
  const EDGE_GAP = 16;

  function unitWidth(unit) {
    if (unit?.wide) return GOAL_WIDTH;
    return unit?.type === 'goal' ? GOAL_WIDTH : NODE_W;
  }

  /**
   * Pure tidy-tree layout for a conversation canvas:
   *  - top-level content chains in one task are placed side by side
   *  - children are centered under their parent
   */
  function compute(blocks) {
    const treeBlocks = (blocks || []).filter(Boolean);
    const byId = new Map(treeBlocks.map(block => [block.id, block]));
    const children = new Map();
    for (const block of treeBlocks) {
      if (!block.parentBlockId || !byId.has(block.parentBlockId)) continue;
      if (!children.has(block.parentBlockId)) children.set(block.parentBlockId, []);
      children.get(block.parentBlockId).push(block.id);
    }

    const positions = new Map();
    let cursor = 0;

    function place(id, depth) {
      if (!byId.has(id) || positions.has(id)) return null;
      const kids = (children.get(id) || []).filter(cid => !positions.has(cid));
      if (!kids.length) {
        const cx = cursor;
        cursor += COL_SPACING;
        positions.set(id, { cx, depth, y: Y0 + depth * ROW_GAP });
        return cx;
      }
      const xs = kids.map(kid => place(kid, depth + 1)).filter(x => x != null);
      const cx = xs.length ? (xs[0] + xs[xs.length - 1]) / 2 : cursor;
      positions.set(id, { cx, depth, y: Y0 + depth * ROW_GAP });
      return cx;
    }

    const parentless = treeBlocks.filter(block => !block.parentBlockId);
    for (const item of parentless) place(item.id, 0);

    const placed = [...positions.values()];
    let fallbackDepth = placed.length ? Math.max(...placed.map(pos => pos.depth)) + 1 : 0;
    for (const block of treeBlocks) {
      if (positions.has(block.id)) continue;
      const cx = cursor;
      cursor += COL_SPACING;
      positions.set(block.id, { cx, depth: fallbackDepth, y: Y0 + fallbackDepth * ROW_GAP });
    }

    const centers = [...positions.entries()].map(([id, pos]) => ({ id, ...pos }));
    if (!centers.length) {
      return { positions: new Map(), edges: [], width: 0, height: 0, nodeWidth: NODE_W };
    }
    const minLeft = Math.min(...centers.map(pos => pos.cx - NODE_W / 2));
    const maxRight = Math.max(...centers.map(pos => pos.cx + NODE_W / 2));
    const shift = MARGIN - minLeft;
    const out = new Map();
    let maxY = 0;
    for (const pos of centers) {
      const cx = pos.cx + shift;
      const x = Math.round(cx - NODE_W / 2);
      const y = Math.round(pos.y);
      out.set(pos.id, { id: pos.id, cx: Math.round(cx), x, y, depth: pos.depth });
      maxY = Math.max(maxY, y);
    }

    const edges = [];
    for (const block of treeBlocks) {
      if (!block.parentBlockId || !byId.has(block.parentBlockId)) continue;
      const siblings = children.get(block.parentBlockId) || [];
      edges.push({ from: block.parentBlockId, to: block.id, type: siblings.length > 1 ? 'branch' : 'main' });
    }

    return {
      positions: out,
      edges,
      width: maxRight - minLeft + MARGIN * 2,
      height: maxY + BOTTOM_HEIGHT,
      nodeWidth: NODE_W,
    };
  }

  /* ---------------- goal frames + legacy serial stacks ---------------- */

  // A goal chain is the serial O -> W(group) -> O -> W -> O ... run that
  // starts at a requirement task (or a task directly under an Agent node) and
  // stops before the next requirement root / fork. Every block in it stays a
  // normal Block; the goal unit is only a visual frame + fold/focus container.
  function buildUnits(blocks) {
    const list = (blocks || []).filter(Boolean).slice().sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0));
    const byId = new Map(list.map(block => [block.id, block]));
    const children = new Map();
    for (const block of list) {
      if (!block.parentBlockId || !byId.has(block.parentBlockId)) continue;
      if (!children.has(block.parentBlockId)) children.set(block.parentBlockId, []);
      children.get(block.parentBlockId).push(block.id);
    }
    const isThread = block => !!block?.inputMeta?.threadGroupId;
    const isGoalRoot = block => {
      if (!block || block.kind !== 'task') return false;
      if (block.inputMeta?.requirement === true) return true;
      const parent = block.parentBlockId ? byId.get(block.parentBlockId) : null;
      return !parent || parent.kind === 'agent';
    };
    const assigned = new Set();
    const units = [];
    const unitByBlock = new Map();
    const addUnit = (type, members) => {
      const ids = members.map(block => block.id);
      const prefix = type === 'goal' ? 'goal' : type === 'stack' ? 'stack' : '';
      const wide = type === 'node' && members.length === 1 && members[0]?.kind === 'agent';
      const unit = {
        id: prefix ? `${prefix}:${ids[0]}` : ids[0],
        type,
        wide,
        blockIds: ids,
        parentId: null,
        childIds: [],
        width: unitWidth({ type, wide }),
      };
      units.push(unit);
      for (const id of unit.blockIds) { assigned.add(id); unitByBlock.set(id, unit); }
      return unit;
    };

    // 1. Goal frames: maximal serial chains rooted at a goal root.
    for (const block of list) {
      if (assigned.has(block.id) || isThread(block) || !isGoalRoot(block)) continue;
      const members = [block];
      assigned.add(block.id);
      let cursor = block;
      while (cursor) {
        const candidates = (children.get(cursor.id) || [])
          .map(id => byId.get(id))
          .filter(kid => kid && !assigned.has(kid.id) && !isThread(kid) && !isGoalRoot(kid) && kid.kind !== 'background');
        if (candidates.length !== 1) break;
        const next = candidates[0];
        members.push(next);
        assigned.add(next.id);
        cursor = next;
      }
      addUnit('goal', members);
    }

    // 2. Remaining blocks keep the original serial-stack behaviour.
    const legacyChildren = id => (children.get(id) || []).filter(cid => !assigned.has(cid));
    const isRunStart = block => {
      if (assigned.has(block.id)) return false;
      const parent = block.parentBlockId ? byId.get(block.parentBlockId) : null;
      if (!parent || assigned.has(parent.id)) return true;
      return legacyChildren(parent.id).length !== 1;
    };
    for (const block of list) {
      if (assigned.has(block.id)) continue;
      if (!isRunStart(block)) continue;
      const run = [];
      let cursor = block;
      while (cursor && !assigned.has(cursor.id)) {
        run.push(cursor);
        assigned.add(cursor.id);
        const kids = legacyChildren(cursor.id).map(id => byId.get(id)).filter(Boolean);
        if (kids.length !== 1) break;
        cursor = kids[0];
      }
      addUnit(run.length >= 2 ? 'stack' : 'node', run);
    }
    for (const block of list) {
      if (!assigned.has(block.id)) addUnit('node', [block]);
    }

    const unitById = new Map(units.map(unit => [unit.id, unit]));
    for (const unit of units) {
      const first = byId.get(unit.blockIds[0]);
      const parentBlock = first?.parentBlockId ? byId.get(first.parentBlockId) : null;
      const parentUnit = parentBlock ? unitByBlock.get(parentBlock.id) : null;
      if (!parentUnit || parentUnit.id === unit.id) continue;
      unit.parentId = parentUnit.id;
      if (!parentUnit.childIds.includes(unit.id)) parentUnit.childIds.push(unit.id);
      unit.parentBlockId = parentBlock.id;
    }
    // Keep children in block seq order.
    const seqOfUnit = id => Number(byId.get(unitById.get(id)?.blockIds[0])?.seq) || 0;
    for (const unit of units) unit.childIds.sort((a, b) => seqOfUnit(a) - seqOfUnit(b));
    return { units, unitById, unitByBlock, byId, children };
  }

  // Place units with a constant vertical gap between every connected parent /
  // child pair. `heights` maps unit id -> measured pixel height.
  function placeUnits(units, heights = {}, options = {}) {
    const list = Array.isArray(units) ? units : [];
    const gap = Number.isFinite(Number(options.gap)) ? Number(options.gap) : EDGE_GAP;
    const colSpacing = Number.isFinite(Number(options.colSpacing)) ? Number(options.colSpacing) : COL_SPACING;
    const colGap = Math.max(0, colSpacing - NODE_W);
    const unitById = new Map(list.map(unit => [unit.id, unit]));
    const roots = list.filter(unit => !unit.parentId || !unitById.has(unit.parentId));
    const cx = new Map();
    const bounds = new Map();
    let cursor = 0;
    const placeX = id => {
      const unit = unitById.get(id);
      if (!unit) {
        const existing = cx.get(id) || 0;
        return { cx: existing, min: existing - NODE_W / 2, max: existing + NODE_W / 2 };
      }
      if (cx.has(id)) {
        const existing = cx.get(id);
        const width = unitWidth(unit);
        const box = bounds.get(id) || { min: existing - width / 2, max: existing + width / 2 };
        return { cx: existing, ...box };
      }
      const width = unitWidth(unit);
      const half = width / 2;
      const kids = (unit.childIds || []).filter(kid => unitById.has(kid));
      let center;
      let min;
      let max;
      if (!kids.length) {
        center = cursor + half;
        cursor += width + colGap;
        min = center - half;
        max = center + half;
      } else {
        const boxes = kids.map(kid => placeX(kid));
        min = Math.min(...boxes.map(box => box.min));
        max = Math.max(...boxes.map(box => box.max));
        // A single chain stays straight. Forks are centered over the full
        // horizontal span of all child subtrees, so two branches are
        // symmetrical left/right and odd counts stay balanced (one centered,
        // the rest evenly on both sides) regardless of fold state.
        center = boxes.length === 1 ? boxes[0].cx : (min + max) / 2;
        min = Math.min(min, center - half);
        max = Math.max(max, center + half);
      }
      cx.set(id, center);
      bounds.set(id, { min, max });
      return { cx: center, min, max };
    };
    for (const root of roots) placeX(root.id);
    for (const unit of list) if (!cx.has(unit.id)) placeX(unit.id);

    const resolvedHeights = id => Math.max(1, Number(heights[id]) || 120);
    const raw = new Map();
    const placeY = (id, y) => {
      if (!unitById.has(id) || raw.has(id)) return;
      const h = resolvedHeights(id);
      raw.set(id, { id, y, h, cx: cx.get(id) || 0, width: unitWidth(unitById.get(id)) });
      const kids = (unitById.get(id).childIds || []).filter(kid => unitById.has(kid));
      const childY = y + h + gap;
      for (const kid of kids) placeY(kid, childY);
    };
    for (const root of roots) placeY(root.id, Y0);
    for (const unit of list) if (!raw.has(unit.id)) placeY(unit.id, Y0);

    let minLeft = Infinity;
    let maxRight = -Infinity;
    let maxBottom = 0;
    for (const item of raw.values()) {
      minLeft = Math.min(minLeft, item.cx - item.width / 2);
      maxRight = Math.max(maxRight, item.cx + item.width / 2);
      maxBottom = Math.max(maxBottom, item.y + item.h);
    }
    if (!Number.isFinite(minLeft)) return { positions: new Map(), edges: [], width: 0, height: 0, nodeWidth: NODE_W, gap };
    const shift = MARGIN - minLeft;
    const positions = new Map();
    for (const item of raw.values()) {
      const center = Math.round(item.cx + shift);
      const x = Math.round(center - item.width / 2);
      positions.set(item.id, { id: item.id, x, y: Math.round(item.y), cx: center, width: item.width, height: item.h });
    }
    const edges = [];
    for (const unit of list) {
      const kids = (unit.childIds || []).filter(kid => unitById.has(kid));
      if (!kids.length) continue;
      const fromBlockId = unit.blockIds[unit.blockIds.length - 1];
      for (const kidId of kids) {
        const child = unitById.get(kidId);
        edges.push({
          from: unit.id,
          to: kidId,
          fromBlockId,
          toBlockId: child.blockIds[0],
          type: kids.length > 1 ? 'branch' : 'main',
        });
      }
    }
    return {
      positions,
      edges,
      width: Math.ceil(maxRight - minLeft + MARGIN * 2),
      height: Math.ceil(maxBottom + BOTTOM_HEIGHT),
      nodeWidth: NODE_W,
      gap,
    };
  }

  // Tail Block of the goal frame containing a Block / matching a goal unit id.
  // New requirement branching attaches to this tail so the fork happens on the
  // task group as a whole.
  function goalTailForBlock(blocks, blockId) {
    if (!blockId) return '';
    const model = buildUnits(blocks || []);
    const unit = model.unitByBlock.get(blockId);
    if (!unit || unit.type !== 'goal') return '';
    return unit.blockIds[unit.blockIds.length - 1] || '';
  }
  function goalTailForUnit(blocks, unitId) {
    if (!unitId) return '';
    const model = buildUnits(blocks || []);
    const unit = model.unitById.get(unitId);
    if (!unit || unit.type !== 'goal') return '';
    return unit.blockIds[unit.blockIds.length - 1] || '';
  }

  SFH.layout = { compute, buildUnits, placeUnits, unitWidth, goalTailForBlock, goalTailForUnit, NODE_W, GOAL_WIDTH, ROW_GAP, EDGE_GAP, Y0 };
})();
