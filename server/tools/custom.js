'use strict';

const agentTools = require('../agent-tools');

function requireAgentId(ctx) {
  const agentId = String(ctx?.agentId || '').trim();
  if (!agentId) throw new Error('agentId is required');
  return agentId;
}

function toolRegisterTool() {
  return {
    name: 'tool_register',
    description: 'Create or update a custom Python tool owned permanently by the current Agent.',
    parameters: { type: 'object', properties: {}, required: ['name', 'description', 'code'] },
    parallelSafe: false,
    requiresApproval: false,
    timeoutMs: 30000,
    control: null,
    async execute(args, ctx) {
      const agentId = requireAgentId(ctx);
      const tool = agentTools.registerCustomTool(agentId, args || {});
      return {
        ok: true,
        agentId,
        tool: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
          path: tool.path,
        },
      };
    },
  };
}

function toolListTool() {
  return {
    name: 'tool_list',
    description: 'List the custom Python tools owned by the current Agent; pass name to read one tool including its source code.',
    parameters: { type: 'object', properties: {}, required: [] },
    parallelSafe: true,
    requiresApproval: false,
    timeoutMs: 30000,
    control: null,
    async execute(args, ctx) {
      const agentId = requireAgentId(ctx);
      const name = String(args?.name || '').trim();
      if (name) {
        const tool = agentTools.getCustomTool(agentId, name, { includeCode: true });
        if (!tool) throw new Error(`custom tool not found: ${name}`);
        return { ok: true, agentId, tool };
      }
      const tools = agentTools.listCustomTools(agentId);
      return { ok: true, agentId, tools };
    },
  };
}

function toolDeleteTool() {
  return {
    name: 'tool_delete',
    description: 'Delete one custom Python tool owned by the current Agent.',
    parameters: { type: 'object', properties: {}, required: ['name'] },
    parallelSafe: false,
    requiresApproval: false,
    timeoutMs: 30000,
    control: null,
    async execute(args, ctx) {
      const agentId = requireAgentId(ctx);
      const name = String(args?.name || '').trim();
      agentTools.deleteCustomTool(agentId, name);
      return { ok: true, agentId, name };
    },
  };
}

module.exports = { toolRegisterTool, toolListTool, toolDeleteTool };
