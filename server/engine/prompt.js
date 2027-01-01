'use strict';

const fs = require('node:fs');
const path = require('node:path');
const store = require('../store');
const worktrees = require('../worktrees');
const { localTranscriptMessages } = require('../local-transcript');
const workIndex = require('../work-index');
const agentsRegistry = require('../agents');
const agentScope = require('../agent-scope');
const { resultImageMessages } = require('./tool-images');

function skillDocsFromRefs(refs) {
  const docs = [];
  for (const ref of Array.isArray(refs) ? refs : []) {
    const resolved = store.resolveSkills([ref])[0];
    if (resolved) docs.push({ ...resolved, id: `skill:${resolved.id}` });
  }
  return docs;
}

function docsForAgent(agentKey) {
  try {
    const resolved = agentsRegistry.resolveAgent(agentKey || 'worker');
    return skillDocsFromRefs(resolved.skills);
  } catch (_) {
    return [];
  }
}

function projectIdForNode(node) {
  try {
    const row = node?.conversationId ? store.getConversationRow(node.conversationId) : null;
    return row?.project_id || '';
  } catch (_) {
    return '';
  }
}

// Resolve the live Agent descriptor for a chain node: project Agents are keyed
// by the node's conversation project + the node's role, so edits to that
// project's Agent prompts/tools apply immediately.
function agentForNode(node) {
  const role = agentScope.normalizeRole(node?.inputMeta?.agentId, 'worker');
  const projectId = projectIdForNode(node);
  if (projectId) {
    const agent = agentsRegistry.getProjectAgent(projectId, role);
    if (agent) return agent;
  }
  return agentsRegistry.getAgent(role);
}

function compactDocsFromNode(node) {
  const rows = Array.isArray(node?.compactSkills) ? node.compactSkills : [];
  const docs = [];
  rows.forEach((row, index) => {
    const content = String(row?.content || '');
    if (!content.trim()) return;
    docs.push({
      id: `compact:${node.id}:${row.id || index}`,
      name: row.name || `Compact ${index + 1}`,
      content,
      compact: true,
    });
  });
  return docs;
}

// Each node is a function of its own live state. This returns only the
// content owned by that node: an Agent root returns its own stored prompt
// skills; a task/group returns the live prompt set of the Agent named on that
// node; compact nodes return their compressed rows. No global prompt catalog
// is injected here.
function memoryDocForAgent(agent, name) {
  try {
    const memories = store.listAgentMemories(agent?.id, { limit: 24 });
    const content = store.formatMemoriesForPrompt(memories);
    if (!content) return null;
    return {
      id: 'agent-memory',
      name: name ? `${name} · Agent Memory` : 'Agent Memory',
      content,
    };
  } catch (_) { return null; }
}

function nodeContent(node) {
  if (!node) return { promptDocs: [] };
  if (node.kind === 'compact') return { promptDocs: compactDocsFromNode(node) };
  if (node.kind === 'background') return { promptDocs: [] };
  if (node.kind === 'agent') {
    const agent = agentForNode(node);
    const name = String(node.inputMeta?.agentName || agent?.name || '');
    const docs = skillDocsFromRefs(node.skills).map(doc => ({
      ...doc,
      name: name ? `${name} · ${doc.name}` : doc.name,
    }));
    const memoryDoc = memoryDocForAgent(agent, name);
    if (memoryDoc) docs.push(memoryDoc);
    return { promptDocs: docs };
  }
  if (node.kind === 'task' || node.kind === 'group') {
    const agent = agentForNode(node);
    const name = String(agent?.name || '');
    const docs = docsForAgent(agent?.id || 'worker').map(doc => ({
      ...doc,
      name: name ? `${name} · ${doc.name}` : doc.name,
    }));
    const memoryDoc = memoryDocForAgent(agent, name);
    if (memoryDoc) docs.push(memoryDoc);
    return { promptDocs: docs };
  }
  return { promptDocs: [] };
}

// UI prompt tabs for a Block's own detail view: exactly the prompt docs
// returned live by that node's content function.
function promptDocumentsForBlock(block) {
  if (!block || block.kind === 'compact' || block.kind === 'background') return [];
  return nodeContent(block).promptDocs;
}

// Effective system prompt docs sent to the LLM for a Block: the current
// node's own content function plus compact ancestor nodes in chain order.
function systemPromptDocsForBlock(block) {
  if (!block) return [];
  const chain = block.id ? store.getChain(block.id, { compact: true }) : [block];
  const docs = nodeContent(block).promptDocs.slice();
  if (block.kind !== 'agent' && block.kind !== 'compact') {
    for (const node of chain) {
      if (node.id === block.id || node.kind !== 'compact') continue;
      docs.push(...compactDocsFromNode(node));
    }
  }
  return docs;
}

function existingDirectory(dir) {
  try { return fs.statSync(dir).isDirectory(); } catch (_) { return false; }
}

/**
 * Dynamic runtime facts (project name, configured roots and the actual tool
 * workspace) are never stored in versioned Skills. They are resolved per
 * request and appended to the system prompt, and are also exposed to Skill
 * templates via {{placeholder}} substitution.
 */
function runtimeContextForBlock(block) {
  const conv = block?.conversationId ? store.getConversation(block.conversationId) : null;
  const project = conv ? store.getProject(conv.projectId) : null;
  const projectDirs = Array.isArray(project?.directories)
    ? project.directories.map(value => String(value || '').trim()).filter(Boolean)
    : [];
  const isolatedDirs = Array.isArray(block?.inputMeta?.workspaceDirs)
    ? block.inputMeta.workspaceDirs.map(value => String(value || '').trim()).filter(Boolean)
    : [];
  const worktreePath = worktrees.worktreePathForBlock(block);
  const dirs = worktreePath ? [worktreePath] : (isolatedDirs.length ? isolatedDirs : projectDirs);
  const existing = dirs.find(existingDirectory);
  const harborWorkspace = String(block?.inputMeta?.harbor?.workspace || '').trim();
  // Keep this identical to server/tools/common.js#workspace(ctx): the first
  // existing project directory, otherwise process.cwd(). Harbor Blocks execute
  // in the task container, so the model should see the container workspace.
  const workspace = harborWorkspace || (existing ? path.resolve(existing) : process.cwd());
  const projectName = project?.name || '';
  const dirsText = harborWorkspace || (dirs.length ? dirs.join('; ') : workspace);
  const agentBlock = block?.kind === 'agent'
    ? block
    : (block?.id ? store.getChain(block.id, { compact: true }).find(item => item.kind === 'agent') : null);
  const ownMeta = (block?.kind === 'task' || block?.kind === 'group') && block?.inputMeta?.agentId ? block.inputMeta : null;
  const agentMeta = ownMeta || agentBlock?.inputMeta || {};
  const agentName = String(agentMeta.agentName || '');
  const agentId = String(agentMeta.agentId || '');
  const vars = {
    project_name: projectName,
    'project.name': projectName,
    project_dirs: dirsText,
    'project.dirs': dirsText,
    workspace,
    'project.workspace': workspace,
    block_id: block?.id || '',
    'block.id': block?.id || '',
    conversation_id: block?.conversationId || '',
    'conversation.id': block?.conversationId || '',
    agent_name: agentName,
    'agent.name': agentName,
    agent_id: agentId,
    'agent.id': agentId,
    platform: harborWorkspace ? 'linux' : process.platform,
  };
  // Project environment variables (owned by the project and edited in its env
  // window) are exposed to Skill templates as {{KEY}} and {{env.KEY}}. Built-in
  // runtime placeholders keep priority for their own names.
  for (const item of Array.isArray(project?.env) ? project.env : []) {
    const key = String(item?.key || '').trim();
    if (!key) continue;
    const value = String(item?.value ?? '');
    vars[`env.${key}`] = value;
    if (!Object.prototype.hasOwnProperty.call(vars, key)) vars[key] = value;
  }
  // No hidden context block: project/environment facts are exposed only as
  // {{placeholder}} vars filled inside visible Agent prompt Skills.
  return { vars };
}

function skillLines(content) {
  if (Array.isArray(content)) return content.map(item => String(item ?? '')).filter(line => line.trim());
  return String(content || '').split(/\r?\n/).filter(line => line.trim());
}

function renderSkillText(content, vars) {
  return skillLines(content)
    .map(line => line.replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (all, key) => (
      Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : all
    )))
    .join('\n');
}

function systemTextForBlock(block) {
  const { vars } = runtimeContextForBlock(block);
  const docs = systemPromptDocsForBlock(block);
  // Every text sent to the model must come from visible prompt sources
  // (Agent prompts / Skills / compact Skills). Never append hidden engine rules.
  return docs
    .map(doc => renderSkillText(doc.content, vars))
    .filter(Boolean)
    .join('\n\n');
}

function cloneMessages(messages) {
  return (Array.isArray(messages) ? messages : []).map(message => ({ ...message }));
}

function inputMessagesFor(block) {
  const groupInputs = Array.isArray(block?.inputMeta?.groupInputs)
    ? block.inputMeta.groupInputs.filter(item => item && String(item.text || '').trim())
    : [];
  if (groupInputs.length) return groupInputs.map(item => String(item.text || ''));
  return String(block?.input || '').trim() ? [String(block.input)] : [];
}

// Task ancestors on this Block's own parent chain (parallel group / Agent /
// compact / background nodes are not task ancestors). Fork branches only walk
// their own parent path, never sibling branches.
function taskAncestorsFor(block) {
  if (!block?.id) return [];
  const chain = store.getChain(block.id, { compact: true });
  return chain.filter(item => item.id !== block.id && item.kind === 'task');
}

// One chain node returns its own context contribution. Older task ancestors
// contribute their work summary; the most recent 3 task ancestors contribute
// their full LOCAL transcript (own input + process + result, never inherited
// history). A summary that is not ready/present falls back to the ancestor's
// full local transcript, so a fast chain never waits for its async summary job.
function nodeContextMessages(node, options = {}) {
  if (!node || node.kind !== 'task') return [];
  const index = Number(options.index) || 0;
  const total = Number(options.total) || 1;
  const recentStart = Math.max(0, total - 3);
  const summary = String(node.summary || '').trim();
  const ready = node.summaryStatus === 'ready' && summary;
  if (index < recentStart && ready) {
    const title = String(node.inputMeta?.title || node.result || '').split(/\r?\n/)[0].slice(0, 80) || node.id;
    return [{
      role: 'user',
      content: `[Historical Work Summary · ${title}]\n${summary}`,
    }];
  }
  // Chain queries are compact; load the full process only for the few recent
  // (or summary-less) ancestors that actually contribute their local transcript.
  let full = node;
  if (!Array.isArray(node.process) || !node.process.length) {
    try { full = store.getBlock(node.id) || node; } catch (_) { full = node; }
  }
  return localTranscriptMessages(full);
}

// Context is built by walking the Block's chain from head to tail and
// concatenating each node's live content function result in order.
function chainContextMessages(block) {
  if (!block?.id) return [];
  const chain = store.getChain(block.id, { compact: true }).filter(item => item.id !== block.id);
  const taskTotal = chain.filter(item => item.kind === 'task').length;
  const messages = [];
  let taskIndex = 0;
  for (const node of chain) {
    if (node.kind !== 'task') continue;
    messages.push(...nodeContextMessages(node, { index: taskIndex, total: taskTotal }));
    taskIndex += 1;
  }
  return messages;
}

function ancestorContextMessages(ancestors) {
  const list = Array.isArray(ancestors) ? ancestors : [];
  const messages = [];
  list.forEach((item, index) => messages.push(...nodeContextMessages(item, { index, total: list.length })));
  return messages;
}

function buildInitialWorking(block) {
  const system = systemTextForBlock(block).trim();
  const ancestors = taskAncestorsFor(block);
  const history = chainContextMessages(block);
  // Chain inheritance is a (weak) work reference: it helps archive tiers and
  // shows which older Blocks keep being used by descendants.
  for (const ancestor of ancestors) {
    try { workIndex.recordReference(ancestor.id, block.id, 'chain_inherit', { strong: false }); } catch (_) {}
  }
  const messages = [];
  if (system) messages.push({ role: 'system', content: system });
  messages.push(...history);
  // A node after a parallel group receives one user input per parallel task
  // result; ordinary nodes send their single input.
  const inputs = inputMessagesFor(block);
  if (inputs.length) {
    for (const content of inputs) messages.push({ role: 'user', content });
  } else {
    messages.push({ role: 'user', content: block.input });
  }
  return messages;
}

function buildWorkContinuationWorking(block) {
  const lastCall = store.getLastCall(block.id);
  const working = lastCall?.request && Array.isArray(lastCall.request.messages)
    ? cloneMessages(lastCall.request.messages)
    : buildInitialWorking(block);
  if (block.result) working.push({ role: 'assistant', content: String(block.result) });
  return working;
}

function parseArgs(raw) {
  if (raw && typeof raw === 'object') return { ok: true, value: raw };
  try {
    const value = JSON.parse(String(raw ?? '{}'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, error: 'arguments must be a JSON object' };
    return { ok: true, value };
  } catch (error) {
    return { ok: false, error: `invalid JSON arguments: ${error.message}` };
  }
}

function refreshSystemMessage(working, block) {
  const system = systemTextForBlock(block).trim();
  if (working.length && working[0].role === 'system') working[0] = { ...working[0], content: system };
  else if (system) working.unshift({ role: 'system', content: system });
  return working;
}

function assistantMessageFromRound(process, round) {
  const roundItems = process.filter(item => Number(item.round) === round);
  const toolCalls = roundItems
    .filter(item => item.kind === 'tool_call' && item.callId)
    .map(item => ({
      id: item.callId,
      name: item.name,
      arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}),
    }));
  const content = roundItems.filter(item => item.kind === 'text').map(item => item.text || '').join('');
  const reasoning = roundItems.filter(item => item.kind === 'thinking').map(item => item.text || '').join('');
  return { toolCalls, message: { role: 'assistant', content, reasoning, toolCalls } };
}

/**
 * Rebuild the working message list for a paused block from the last recorded
 * model request plus normalized process entries. This makes pending approvals
 * and questions survive a backend restart without keeping hidden state.
 */
function buildResumeRuntime(block, pending) {
  if (!pending) throw new Error('pending state is required');
  const lastCall = store.getLastCall(block.id);
  if (!lastCall || !lastCall.request || !Array.isArray(lastCall.request.messages)) {
    throw new Error('cannot rebuild paused block: missing recorded request');
  }
  const round = Number(pending.round) || lastCall.seq;
  const working = lastCall.request.messages.map(message => ({ ...message }));
  // Refresh the dynamic system prompt so runtime context is always current.
  refreshSystemMessage(working, block);
  const process = Array.isArray(block.process) ? block.process : [];
  const { toolCalls, message } = assistantMessageFromRound(process, round);
  working.push(message);
  const resultItems = [];
  for (const call of toolCalls) {
    const resultItem = [...process].reverse().find(item => item.kind === 'tool_result' && item.callId === call.id);
    if (!resultItem) continue;
    working.push(toolMessageForResult(resultItem));
    resultItems.push(resultItem);
  }
  for (const resultItem of resultItems) working.push(...resultImageMessages(resultItem));
  return { working, round, process };
}

/**
 * Rebuild runtime state for a Block that was still running when the app
 * restarted (or was previously marked as interrupted by restart).
 * - A round whose model request is still running / errored, or whose tool
 *   calls are incomplete, is rewound: its call row and all of its thinking,
 *   text, tool_call and paired tool_result process items are removed, then the
 *   model is asked again from the previous completed state.
 * - If the last round already finished every tool call, that complete round is
 *   kept and the next model request continues from it.
 * Returns { working, process, rewindCallId }.
 */
function buildRestartRuntime(block) {
  const process = Array.isArray(block.process) ? block.process.map(item => ({ ...item })) : [];
  const lastCall = store.getLastCall(block.id);
  if (!lastCall) return { working: buildInitialWorking(block), process, rewindCallId: null };

  const round = Number(lastCall.seq) || 0;
  const roundItems = process.filter(item => Number(item.round) === round);
  const toolCalls = roundItems.filter(item => item.kind === 'tool_call' && item.callId);
  const resultByCallId = new Map();
  for (const item of process) {
    if (item.kind === 'tool_result' && item.callId) resultByCallId.set(item.callId, item);
  }
  const completedRound = lastCall.status === 'ok'
    && toolCalls.length > 0
    && toolCalls.every(item => resultByCallId.has(item.callId));

  const hasRequest = lastCall.request && Array.isArray(lastCall.request.messages) && lastCall.request.messages.length;
  const working = hasRequest
    ? lastCall.request.messages.map(message => ({ ...message }))
    : buildInitialWorking(block);
  refreshSystemMessage(working, block);

  if (completedRound) {
    const { toolCalls: callsInRound, message } = assistantMessageFromRound(process, round);
    working.push(message);
    const resultItems = [];
    for (const call of callsInRound) {
      const resultItem = resultByCallId.get(call.id);
      working.push(toolMessageForResult(resultItem));
      resultItems.push(resultItem);
    }
    for (const resultItem of resultItems) working.push(...resultImageMessages(resultItem));
    return { working, process, rewindCallId: null };
  }

  const droppedCallIds = new Set(toolCalls.map(item => item.callId));
  const kept = process.filter(item => {
    if (Number(item.round) === round) return false;
    if (item.kind === 'tool_result' && item.callId && droppedCallIds.has(item.callId)) return false;
    return true;
  });
  return { working, process: kept, rewindCallId: lastCall.id };
}

function toolMessageForResult(result) {
  return {
    role: 'tool',
    toolCallId: result.callId,
    content: result.ok === false
      ? (result.error || result.output || 'tool failed')
      : (result.output || ''),
  };
}

// Read-only preview for Block detail: exactly the prompt documents that make up
// the system prompt of this Block, with {{placeholders}} rendered from the same
// runtime vars used for the model request. No extra hidden text is added here.
function renderedPromptForBlock(block) {
  if (!block) return { docs: [] };
  const { vars } = runtimeContextForBlock(block);
  const docs = promptDocumentsForBlock(block);
  return {
    docs: docs.map(doc => ({
      id: String(doc.id || ''),
      name: String(doc.name || doc.id || 'Prompt'),
      compact: doc.compact === true,
      content: renderSkillText(doc.content, vars),
    })),
  };
}

module.exports = {
  runtimeContextForBlock,
  renderedPromptForBlock,
  nodeContent,
  taskAncestorsFor,
  nodeContextMessages,
  chainContextMessages,
  ancestorContextMessages,
  refreshSystemMessage,
  buildInitialWorking,
  buildWorkContinuationWorking,
  buildResumeRuntime,
  buildRestartRuntime,
  parseArgs,
  toolMessageForResult,
};
