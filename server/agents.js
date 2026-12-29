'use strict';

const store = require('./store');
const agentTools = require('./agent-tools');
const { AGENTS, GLOBAL_TOOLS, isSummarySkillId } = require('./agent-defaults');

// An agent's skills are the active skills owned by it (skills.owner_agent_id).
// The agent's mandatory prompts always stay first in a stable order, followed
// by every extra prompt added to that agent.
function ownedSkillIds(agent) {
  const owned = store.listSkills(false, { agentId: agent.id })
    .map(skill => skill.id)
    .filter(id => !isSummarySkillId(id));
  const required = agent.requiredSkills.filter(id => owned.includes(id));
  return [...required, ...owned.filter(id => !required.includes(id))];
}

function skillRefs(ids) {
  return ids.map(id => {
    const skill = store.getSkill(id);
    if (!skill || skill.status !== 'active') return null;
    return { id: skill.id, version: skill.latestVersion };
  }).filter(Boolean);
}

// Every agent shares the global built-in tool catalog; each agent also owns
// the custom Python tools in its own agent/<id>/tools/ directory.
function toolsForAgent(agentId) {
  const names = [];
  const seen = new Set();
  const push = name => {
    const value = String(name || '').trim();
    if (!value || seen.has(value)) return;
    seen.add(value);
    names.push(value);
  };
  for (const name of GLOBAL_TOOLS) push(name);
  for (const name of agentTools.customToolNames(agentId)) push(name);
  return names;
}

function listAgents() {
  return AGENTS.map(agent => ({
    id: agent.id,
    name: agent.name,
    skills: ownedSkillIds(agent),
    tools: toolsForAgent(agent.id),
  }));
}

function getAgent(agentId) {
  if (agentId === undefined || agentId === null || agentId === '') return AGENTS[0];
  const id = String(agentId).trim();
  return AGENTS.find(agent => agent.id === id) || null;
}

function resolveAgent(agentId) {
  const agent = getAgent(agentId) || AGENTS[0];
  return {
    agentId: agent.id,
    name: agent.name,
    skills: skillRefs(ownedSkillIds(agent)),
    tools: toolsForAgent(agent.id),
  };
}

module.exports = { listAgents, getAgent, resolveAgent, toolsForAgent, AGENTS };
