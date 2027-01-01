'use strict';

// Design tools: versioned HTML design artifacts that live in Too Many Fish's data
// storage and render as pure HTML windows on the project canvas. design_review
// is a blocking control tool (like question): it pauses the current node until
// the user sends annotations/drawings/instructions or closes the window.
const designs = require('../designs');

function designCreateTool() {
  return {
    name: 'design_create',
    description: 'Create version 1 of an HTML frontend design from any running node (no design goal needed). Store a complete self-contained HTML document (inline CSS/JS); it is published as a pure HTML window on the project canvas. Call design_review afterwards to let the user review and annotate it.',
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
    description: 'Create a new version of an existing HTML design, typically after design_review returned user feedback. Pass designId (or rely on the design linked to your current task), baseVersion equal to the current latest version, and the complete revised self-contained HTML. Call design_review again to show the new version to the user unless the review window was already closed.',
    parallelSafe: false,
    requiresApproval: false,
    timeoutMs: 30000,
    async execute(args, ctx) {
      return designs.updateFromTool(args || {}, ctx);
    },
  };
}

function designReviewTool() {
  return {
    name: 'design_review',
    description: 'Blocking control tool: open the HTML design review window for the user. The node waits until the user sends feedback (annotations, drawings with automatic screenshots, and/or an instruction) or closes the window. Returns action "feedback" (apply changes with design_update, then call design_review again) or "closed" (apply any final feedback and continue the task without reopening).',
    parallelSafe: false,
    requiresApproval: false,
    timeoutMs: 0,
    control: 'design_review',
    async execute() {
      throw new Error('design_review is a blocking control tool and cannot be executed directly');
    },
  };
}

function designGetTool() {
  return {
    name: 'design_get',
    description: 'Read a frontend design: metadata, status, spec, review history, version list, and nodeIds of ALL participating design nodes. Returns one version HTML at a time in chunks: by default the latest version; use version to pick a version and htmlOffset/htmlLimit to continue when htmlComplete is false. Use designId or requirementId; otherwise the design linked to the current task/chain is used. Other Agents can inspect each participating node with work_get.',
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
    description: 'List frontend designs in the current project with status (open / in_review / closed), latest version, requirementId, active review state, participating nodeIds and review count. Filter by requirementId or status. Use design_get to read HTML and full details.',
    parallelSafe: true,
    requiresApproval: false,
    timeoutMs: 30000,
    async execute(args, ctx) {
      return designs.listFromTool(args || {}, ctx);
    },
  };
}

module.exports = { designCreateTool, designUpdateTool, designReviewTool, designGetTool, designListTool };
