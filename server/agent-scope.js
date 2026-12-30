'use strict';

// Agent identity helpers. Every agent has a globally unique key:
//   system template agent:  worker | orch
//   project agent:          <projectId>.worker | <projectId>.orch
// Project agents keep their files under data/agent/<project folder>/<role>/
// and their skills under owner_agent_id = <agent key>.
const ROLES = ['worker', 'orch'];
const ROLE_NAMES = { worker: 'Worker', orch: 'Orchestrator' };

function isRole(value) {
  return ROLES.includes(String(value || '').trim());
}

function projectAgentKey(projectId, role) {
  const pid = String(projectId || '').trim();
  const r = isRole(role) ? String(role).trim() : 'worker';
  return pid ? `${pid}.${r}` : r;
}

function parseAgentKey(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  if (ROLES.includes(raw)) {
    return { key: raw, scope: 'system', projectId: '', role: raw };
  }
  const match = /^(.+)\.(worker|orch)$/.exec(raw);
  if (!match) return null;
  return { key: raw, scope: 'project', projectId: match[1], role: match[2] };
}

function normalizeRole(value, fallback = 'worker') {
  const parsed = parseAgentKey(value);
  if (parsed) return parsed.role;
  const raw = String(value || '').trim();
  if (ROLES.includes(raw)) return raw;
  return fallback;
}

function roleName(role) {
  return ROLE_NAMES[normalizeRole(role, 'worker')] || ROLE_NAMES.worker;
}

// Skill ids are globally unique because they are stored in one skills table
// and referenced by id from Block snapshots. The system template keeps the
// historical ids (agent.worker.* / agent.orch.*); project agents prefix their
// ids with their own key (agent.<projectId>.worker.*).
function requiredSkillIds(agentKey) {
  const base = `agent.${String(agentKey || '').trim() || 'worker'}`;
  return [`${base}.system`, `${base}.env`, base];
}

function summarySkillId(agentKey) {
  return `agent.${String(agentKey || '').trim() || 'worker'}.work-summary`;
}

module.exports = {
  ROLES,
  ROLE_NAMES,
  isRole,
  projectAgentKey,
  parseAgentKey,
  normalizeRole,
  roleName,
  requiredSkillIds,
  summarySkillId,
};
