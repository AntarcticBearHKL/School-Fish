'use strict';

// Design tools: versioned HTML design artifacts that live in YAH's data
// storage and render on the project canvas. A design goal stays in progress
// until the user approves the design; implementation goals that depend on it
// cannot be claimed before that approval.
const designs = require('../designs');

function designCreateTool() {
  return {
    name: 'design_create',
    description: 'Create version 1 of the HTML design for the frontend design goal your chain currently claimed. Use this naturally while reasoning about UI work; if a key product or visual decision is ambiguous, call the question tool first and incorporate the answer. Store a complete self-contained HTML document (inline CSS/JS) that previews naturally on the project canvas. The design goal stays in progress until the user approves the design in the UI; do not call complete_goal for it. After creating, return a short summary and stop; the user will review on the canvas.',
    parallelSafe: false,
    requiresApproval: false,
    timeoutMs: 30000,
    async execute(args, ctx) {
      return designs.createFromTool(args || {}, ctx);
    },
  };
}

function designUpdateTool() {
  return {
    name: 'design_update',
    description: 'Create a new version of an existing HTML design while it is under review or has requested changes. Pass designId (or rely on the design linked to your current chain/task), baseVersion equal to the current latest version from design_get, and the complete revised self-contained HTML. Approved designs are immutable and cannot be updated. The design goal completes only when the user approves the latest version in the UI; do not call complete_goal for it.',
    parallelSafe: false,
    requiresApproval: false,
    timeoutMs: 30000,
    async execute(args, ctx) {
      return designs.updateFromTool(args || {}, ctx);
    },
  };
}

function designGetTool() {
  return {
    name: 'design_get',
    description: 'Read a frontend design: metadata, status, spec, review comments, version list, the immutable approved version when approved, and nodeIds of ALL participating design nodes. Returns one version HTML at a time in chunks: by default the approved version when approved or the latest version otherwise; use version to pick a version and htmlOffset/htmlLimit to continue when htmlComplete is false. Use designId, goalId or requirementId; otherwise the design linked to the current task/design goal is used. Other Agents can inspect each participating node yourself with work_get (summary/facts/result/ask/process) — no separate context pack is generated.',
    parallelSafe: true,
    requiresApproval: false,
    timeoutMs: 30000,
    async execute(args, ctx) {
      return designs.getFromTool(args || {}, ctx);
    },
  };
}

function designListTool() {
  return {
    name: 'design_list',
    description: 'List frontend designs in the current project with status, latest/approved version, goalId, requirementId, participating nodeIds and comments. Filter by requirementId, goalId or status (in_review / changes_requested / approved). Use design_get to read HTML and full details.',
    parallelSafe: true,
    requiresApproval: false,
    timeoutMs: 30000,
    async execute(args, ctx) {
      return designs.listFromTool(args || {}, ctx);
    },
  };
}

module.exports = { designCreateTool, designUpdateTool, designGetTool, designListTool };
