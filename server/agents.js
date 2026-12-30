'use strict';

// Agent registry.
//
// There are two kinds of Agents:
//   - System Agent templates (worker / orch) stored under owner_agent_id =
//     'worker' | 'orch'. They define the default prompts, skills and custom
//     tools that every newly created project starts from.
//   - Per-project Agents (id = <projectId>.worker | <projectId>.orch). Every
//     project always has exactly these two Agents; their files live under
//     data/agent/<project folder>/<role>/ and their skills are owned by their
//     own agent id, so editing one project never affects another project.
//
// Blocks keep inputMeta.agentId as the role ('worker' | 'orch'); the owning
// project is derived from the Block's conversation. Agents are resolved live so
// prompt/tool/skill edits take effect without restarting running tasks.
const fs = require('node:fs');
const path = require('node:path');
const store = require('./store');
const agentTools = require('./agent-tools');
const agentMemory = require('./agent-memory');
const agentScope = require('./agent-scope');
const projectLayout = require('./project-layout');
const {
  AGENTS,
  WORKER_TOOLS,
  ORCH_TOOLS,
  WORKER_REQUIRED_SKILLS,
  ORCH_REQUIRED_SKILLS,
  SUMMARY_CONTENT,
  isSummarySkillId,
} = require('./agent-defaults');

const { ROLES, projectAgentKey, requiredSkillIds, summarySkillId, normalizeRole, roleName } = agentScope;

function systemDescriptor(role) {
  const r = normalizeRole(role);
  return {
    id: r,
    key: r,
    scope: 'system',
    role: r,
    projectId: '',
    projectName: '',
    name: roleName(r),
    requiredSkills: requiredSkillIds(r),
    summarySkill: summarySkillId(r),
  };
}

function projectDescriptor(project, role, projects) {
  const r = normalizeRole(role);
  const key = projectAgentKey(project.id, r);
  const identities = Array.isArray(projects) ? projects : store.listProjectIdentities();
  return {
    id: key,
    key,
    scope: 'project',
    role: r,
    projectId: project.id,
    projectName: project.name,
    name: roleName(r),
    folder: projectLayout.folderNameFor(project, identities),
    requiredSkills: requiredSkillIds(key),
    summarySkill: summarySkillId(key),
  };
}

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
// the custom Python tools in its own folder (<agent dir>/tools/).
function toolsForAgent(agentId) {
  const names = [];
  const seen = new Set();
  const push = name => {
    const value = String(name || '').trim();
    if (!value || seen.has(value)) return;
    seen.add(value);
    names.push(value);
  };
  const parsed = agentScope.parseAgentKey(agentId);
  const role = parsed?.role || agentScope.normalizeRole(agentId, 'worker');
  for (const name of (role === 'orch' ? ORCH_TOOLS : WORKER_TOOLS)) push(name);
  for (const name of agentTools.customToolNames(agentId)) push(name);
  return names;
}

function publicAgent(agent) {
  return {
    id: agent.id,
    key: agent.id,
    role: agent.role,
    scope: agent.scope,
    projectId: agent.projectId,
    projectName: agent.projectName || '',
    name: agent.name,
    skills: ownedSkillIds(agent),
    tools: toolsForAgent(agent.id),
  };
}

// Without a projectId this lists the System Agent templates.
function listAgents(projectId) {
  const pid = String(projectId || '').trim();
  if (pid) {
    const project = store.getProject(pid);
    if (!project) return [];
    const projects = store.listProjectIdentities();
    return ROLES.map(role => publicAgent(projectDescriptor(project, role, projects)));
  }
  return ROLES.map(role => publicAgent(systemDescriptor(role)));
}

// Resolve by globally unique key: 'worker' | 'orch' (system templates) or
// '<projectId>.worker' | '<projectId>.orch' (project agents).
function getAgent(agentId) {
  if (agentId === undefined || agentId === null || agentId === '') return systemDescriptor('worker');
  const parsed = agentScope.parseAgentKey(agentId);
  if (!parsed) return null;
  if (parsed.scope === 'system') return systemDescriptor(parsed.role);
  const project = store.getProject(parsed.projectId);
  if (!project) return null;
  return projectDescriptor(project, parsed.role, store.listProjectIdentities());
}

function getProjectAgent(projectId, role) {
  const project = store.getProject(String(projectId || '').trim());
  if (!project) return null;
  return projectDescriptor(project, normalizeRole(role), store.listProjectIdentities());
}

function resolveAgent(agentId) {
  const agent = getAgent(agentId) || systemDescriptor('worker');
  return {
    agentId: agent.id,
    key: agent.id,
    role: agent.role,
    scope: agent.scope,
    projectId: agent.projectId,
    name: agent.name,
    skills: skillRefs(ownedSkillIds(agent)),
    tools: toolsForAgent(agent.id),
  };
}

function resolveProjectAgent(projectId, role) {
  const agent = getProjectAgent(projectId, role) || systemDescriptor(normalizeRole(role));
  return resolveAgent(agent.id);
}

function roleOfBlock(block) {
  const metaId = String(block?.inputMeta?.agentId || '').trim();
  if (metaId) return normalizeRole(metaId, 'worker');
  if (block?.kind === 'agent') return 'worker';
  if (block?.id) {
    try {
      const chain = store.getChain(block.id, { compact: true });
      const root = chain.find(item => item.kind === 'agent');
      if (root?.inputMeta?.agentId) return normalizeRole(root.inputMeta.agentId, 'worker');
    } catch (_) {}
  }
  return 'worker';
}

// The project agent that owns a Block (or the system fallback when a Block has
// no project, e.g. legacy/detached data).
function agentForBlock(block) {
  const role = roleOfBlock(block);
  try {
    const convRow = block?.conversationId ? store.getConversationRow(block.conversationId) : null;
    const project = convRow ? store.getProject(convRow.project_id) : null;
    if (project) return projectDescriptor(project, role, store.listProjectIdentities());
  } catch (_) {}
  return systemDescriptor(role);
}

// New skills created inside a project Agent are namespaced by the agent key so
// two projects can both create e.g. "review" without colliding in the single
// skills table. System Agent template skills keep their historical ids.
function skillIdForNew(agentOrKey, requestedId) {
  const agent = typeof agentOrKey === 'string' ? getAgent(agentOrKey) : agentOrKey;
  if (!agent) throw Object.assign(new Error('agent not found'), { status: 404 });
  const raw = String(requestedId || '').trim();
  if (!raw || agent.scope !== 'project') return raw;
  const prefix = `${agent.id}.`;
  return raw.startsWith(prefix) ? raw : `${prefix}${raw}`;
}

/* ---------------- System template + project Agent storage ---------------- */

function migrateLegacySystemDirs() {
  const base = projectLayout.basePaths();
  for (const role of ROLES) {
    const legacy = path.join(base.agentRoot, role);
    const target = path.join(base.agentRoot, projectLayout.SYSTEM_AGENT_DIR, role);
    let stat = null;
    try { stat = fs.statSync(legacy); } catch (_) { stat = null; }
    if (!stat || !stat.isDirectory()) continue;
    if (!fs.existsSync(target)) {
      try {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.renameSync(legacy, target);
        continue;
      } catch (_) {
        fs.mkdirSync(target, { recursive: true });
      }
    }
    let items = [];
    try { items = fs.readdirSync(legacy, { withFileTypes: true }); } catch (_) { items = []; }
    for (const item of items) {
      const from = path.join(legacy, item.name);
      const to = path.join(target, item.name);
      if (fs.existsSync(to)) continue;
      try { fs.renameSync(from, to); }
      catch (_) {
        try {
          fs.cpSync(from, to, { recursive: true });
          fs.rmSync(from, { recursive: true, force: true });
        } catch (__) {}
      }
    }
    try { if (!fs.readdirSync(legacy).length) fs.rmdirSync(legacy); } catch (_) {}
  }
}

function copyDirFiles(src, dest) {
  let items = [];
  try { items = fs.readdirSync(src, { withFileTypes: true }); } catch (_) { return; }
  fs.mkdirSync(dest, { recursive: true });
  for (const item of items) {
    if (!item.isFile() || item.name.startsWith('.')) continue;
    const to = path.join(dest, item.name);
    if (fs.existsSync(to)) continue;
    try { fs.copyFileSync(path.join(src, item.name), to); }
    catch (error) { console.error(`agent tool template copy failed for ${item.name}:`, error?.message || error); }
  }
}

function copySystemTools(role, projectAgentKeyValue) {
  try {
    copyDirFiles(agentTools.toolsDir(role), agentTools.toolsDir(projectAgentKeyValue));
  } catch (error) {
    console.error(`agent tool template copy failed for ${projectAgentKeyValue}:`, error?.message || error);
  }
}

function fallbackTemplateSkill(role, slot) {
  if (slot === 'summary') {
    return {
      name: 'Work Summary',
      description: 'Asynchronously reviews each finished Block and stores an English work summary, factual items and keywords for chain context and Block search',
      content: SUMMARY_CONTENT,
    };
  }
  const defs = role === 'orch' ? ORCH_REQUIRED_SKILLS : WORKER_REQUIRED_SKILLS;
  const def = defs[slot] || defs[defs.length - 1];
  return def ? { name: def.name, description: def.description, content: def.content } : null;
}

function cloneTemplateSkill(source, targetId, ownerAgentId, required, role, slot) {
  if (store.getSkill(targetId)) return store.getSkill(targetId);
  const fallback = fallbackTemplateSkill(role, slot);
  const from = source || fallback;
  if (!from) return null;
  const content = Array.isArray(from.content) ? from.content : String(from.content || '');
  if (!content.length) return null;
  const note = source ? `cloned from ${source.id}@v${source.version}` : 'cloned from built-in default';
  return store.createSkill({
    id: targetId,
    name: from.name || fallback?.name || targetId,
    description: from.description || '',
    content,
    note,
    agentId: ownerAgentId,
    required: !!required,
  });
}

// Guarantee that one project has its fixed pair of Agents (orch + worker),
// seeded from the current System Agent templates. Existing project Agents are
// never overwritten; only missing required prompts or the summary Skill are
// repaired.
function ensureProjectAgents(project, projects) {
  if (!project?.id) return [];
  const identities = Array.isArray(projects) ? projects : store.listProjectIdentities();
  const ready = [];
  for (const role of ROLES) {
    const key = projectAgentKey(project.id, role);
    const targetRequired = requiredSkillIds(key);
    const targetSummary = summarySkillId(key);
    const root = agentMemory.ensureRoot(key);
    agentTools.ensureToolsDir(key);
    const marker = path.join(root, '.template-initialized');
    let fresh = false;
    try { fresh = !fs.existsSync(marker); } catch (_) { fresh = false; }

    if (fresh) copySystemTools(role, key);

    const sourceRequired = requiredSkillIds(role);
    for (let i = 0; i < targetRequired.length; i += 1) {
      cloneTemplateSkill(store.getSkill(sourceRequired[i]), targetRequired[i], key, true, role, i);
    }
    cloneTemplateSkill(store.getSkill(summarySkillId(role)), targetSummary, key, true, role, 'summary');

    if (fresh) {
      const extras = store.listSkills(false, { agentId: role })
        .filter(skill => !skill.required && !isSummarySkillId(skill.id));
      for (const source of extras) {
        const id = `${key}.${source.id}`;
        cloneTemplateSkill(source, id, key, false, role, 'extra');
      }
      try { fs.writeFileSync(marker, `${Date.now()}\n`, 'utf8'); } catch (_) {}
    }
    ready.push(projectDescriptor(project, role, identities));
  }
  return ready;
}

function removeProjectAgents(project) {
  const pid = String(typeof project === 'string' ? project : project?.id || '').trim();
  if (!pid) return 0;
  return store.deleteSkillsByOwner(ROLES.map(role => projectAgentKey(pid, role)));
}

// Startup bootstrap: migrate old global agent folders to the System Agent
// template folder and make sure every project has its two Agents.
function ensureAll() {
  projectLayout.ensureBaseLayout();
  migrateLegacySystemDirs();
  for (const role of ROLES) {
    try { agentTools.ensureToolsDir(role); } catch (_) {}
  }
  const identities = store.listProjectIdentities();
  for (const identity of identities) {
    const project = store.getProject(identity.id);
    if (!project) continue;
    try { ensureProjectAgents(project, identities); }
    catch (error) { console.error(`project agent init failed for ${project.name}:`, error?.message || error); }
  }
}

module.exports = {
  AGENTS,
  listAgents,
  getAgent,
  getProjectAgent,
  resolveAgent,
  resolveProjectAgent,
  agentForBlock,
  toolsForAgent,
  skillIdForNew,
  ensureProjectAgents,
  removeProjectAgents,
  ensureAll,
};
