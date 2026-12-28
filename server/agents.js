'use strict';

const store = require('./store');
const { AGENTS, isSummarySkillId } = require('./agent-defaults');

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

function listAgents() {
  return AGENTS.map(agent => ({
    id: agent.id,
    name: agent.name,
    skills: ownedSkillIds(agent),
    tools: [...agent.tools],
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
    tools: [...agent.tools],
  };
}

module.exports = { listAgents, getAgent, resolveAgent, AGENTS };
