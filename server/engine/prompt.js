'use strict';

const fs = require('node:fs');
const path = require('node:path');
const store = require('../store');
const worktrees = require('../worktrees');

function promptDocumentsForBlock(block) {
  if (!block || block.kind === 'compact' || block.kind === 'agent') return [];
  const chain = store.getChain(block.id);
  const docs = [];
  // Every prompt is its own skill row stored in block.skills (required prompts
  // plus extra agent prompts). Rows are rendered separately, never merged.
  for (const ref of Array.isArray(block.skills) ? block.skills : []) {
    const resolved = store.resolveSkills([ref])[0];
    if (resolved) docs.push(resolved);
  }
  // Prompt-only compression nodes contribute their compact Skill rows in chain
  // order (each row is the compressed content of one compacted subchain).
  for (const node of chain) {
    if (node.kind !== 'compact') continue;
    const rows = Array.isArray(node.compactSkills) ? node.compactSkills : [];
    rows.forEach((row, index) => {
      const content = String(row?.content || '');
      if (!content.trim()) return;
      docs.push({
        id: `compact:${node.id}:${row.id || index}`,
        name: row.name || `压缩 ${index + 1}`,
        content,
        compact: true,
      });
    });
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
  // Keep this identical to server/tools/common.js#workspace(ctx): the first
  // existing project directory, otherwise process.cwd().
  const workspace = existing ? path.resolve(existing) : process.cwd();
  const projectName = project?.name || '';
  const dirsText = dirs.length ? dirs.join('；') : workspace;
  const agentBlock = block?.kind === 'agent'
    ? block
    : (block?.id ? store.getChain(block.id).find(item => item.kind === 'agent') : null);
  const agentMeta = agentBlock?.inputMeta || {};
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
    platform: process.platform,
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
  const docs = promptDocumentsForBlock(block);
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

function fallbackTranscript(block) {
  const chain = store.getChain(block.id);
  const system = systemTextForBlock(block).trim();
  const messages = [];
  if (system) messages.push({ role: 'system', content: system });
  for (const item of chain) {
    if (item.kind !== 'task') continue;
    if (item.status !== 'done') continue;
    const inputs = inputMessagesFor(item);
    if (!inputs.length) continue;
    for (const content of inputs) messages.push({ role: 'user', content });
    const result = String(item.result || '');
    if (result) messages.push({ role: 'assistant', content: result });
  }
  return messages;
}

/**
 * Full logical conversation transcript of a completed Block: the exact
 * messages sent in its last model request (including tool calls/results and
 * reasoning from earlier rounds) plus the raw final assistant reply. This is
 * the prefix a child Block continues verbatim, so prompt caching can reuse it.
 */
function transcriptForBlock(block) {
  if (!block || block.kind === 'compact' || block.kind === 'agent') return [];
  const calls = store.listCalls(block.id);
  const lastCall = calls.length ? calls[calls.length - 1] : null;
  if (lastCall?.request && Array.isArray(lastCall.request.messages)) {
    const messages = cloneMessages(lastCall.request.messages);
    const last = messages[messages.length - 1];
    const finalText = String(block.result || '');
    // Completed nodes append their final assistant reply (including an
    // orchestrator's dispatch summary).
    if (block.status === 'done' && finalText && last?.role !== 'assistant') {
      messages.push({ role: 'assistant', content: finalText });
    }
    return messages;
  }
  return fallbackTranscript(block);
}

// A Block whose parent is a parallel group node continues from the node that
// dispatched the group (its orchestrator): threads inherit the orchestrator's
// transcript, and the auto-created node after the group receives the packaged
// group results as its input on top of that same transcript.
function contextParentFor(block) {
  const parent = block?.parentBlockId ? store.getBlock(block.parentBlockId) : null;
  if (!parent) return null;
  if (parent.kind === 'group') {
    const orchId = parent.inputMeta?.group?.orchestratorBlockId || parent.inputMeta?.orchestratorBlockId || '';
    return orchId ? store.getBlock(orchId) : null;
  }
  return parent;
}

function buildInitialWorking(block) {
  const system = systemTextForBlock(block).trim();
  const parent = contextParentFor(block);
  const history = parent && parent.kind === 'task' ? transcriptForBlock(parent) : [];
  const messages = [];
  if (history.length && history[0]?.role === 'system') {
    if (String(history[0].content || '').trim() === system) {
      // Same agent/skills: reuse the parent's system message byte-for-byte and
      // continue the exact conversation transcript (maximizes cache hits).
      messages.push(...cloneMessages(history));
    } else {
      // Agent/skills changed: swap only the system instruction, keep all prior turns.
      messages.push({ role: 'system', content: system }, ...cloneMessages(history.slice(1)));
    }
  } else {
    if (system) messages.push({ role: 'system', content: system });
    messages.push(...cloneMessages(history));
  }
  // A node after a parallel group receives one user input per parallel task
  // result (each corresponding to one parallel input), all on top of the same
  // orchestrator transcript. Ordinary nodes still send their single input.
  const inputs = inputMessagesFor(block);
  if (inputs.length) {
    for (const content of inputs) messages.push({ role: 'user', content });
  } else {
    messages.push({ role: 'user', content: block.input });
  }
  return messages;
}

function buildWorkContinuationWorking(block) {
  const calls = store.listCalls(block.id);
  const lastCall = calls.length ? calls[calls.length - 1] : null;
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
  const calls = store.listCalls(block.id);
  const lastCall = calls.length ? calls[calls.length - 1] : null;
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
  for (const call of toolCalls) {
    const resultItem = [...process].reverse().find(item => item.kind === 'tool_result' && item.callId === call.id);
    if (!resultItem) continue;
    working.push(toolMessageForResult(resultItem));
  }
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
  const calls = store.listCalls(block.id);
  const lastCall = calls.length ? calls[calls.length - 1] : null;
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
    for (const call of callsInRound) working.push(toolMessageForResult(resultByCallId.get(call.id)));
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
  let docs = promptDocumentsForBlock(block);
  if ((block.kind === 'agent' || block.kind === 'compact') && Array.isArray(block.skills)) {
    docs = block.skills
      .map(ref => {
        const resolved = store.resolveSkills([ref])[0];
        return resolved ? { id: `skill:${resolved.id}`, name: resolved.name, content: resolved.content } : null;
      })
      .filter(Boolean);
  }
  return {
    docs: docs.map(doc => ({
      id: String(doc.id || ''),
      name: String(doc.name || doc.id || '提示词'),
      compact: doc.compact === true,
      content: renderSkillText(doc.content, vars),
    })),
  };
}

module.exports = {
  runtimeContextForBlock,
  renderedPromptForBlock,
  transcriptForBlock,
  buildInitialWorking,
  buildWorkContinuationWorking,
  buildResumeRuntime,
  buildRestartRuntime,
  parseArgs,
  toolMessageForResult,
};
