'use strict';

const crypto = require('node:crypto');
const store = require('../store');
const tools = require('../tools');
const worktrees = require('../worktrees');
const { parseArgs, toolMessageForResult } = require('./prompt');

function pendingId() { return `pnd_${crypto.randomUUID().slice(0, 12)}`; }

function normalizeQuestions(raw) {
  const list = Array.isArray(raw?.questions) ? raw.questions : [];
  const questions = [];
  for (const item of list.slice(0, 8)) {
    const source = typeof item === 'string' ? { question: item } : item;
    if (!source || typeof source !== 'object') continue;
    const question = String(source.question || source.text || '').trim();
    if (!question) continue;
    const options = Array.isArray(source.options)
      ? source.options.map(option => {
          if (typeof option === 'string') return { label: option, description: '' };
          if (!option || typeof option !== 'object') return null;
          const label = String(option.label || option.text || '').trim();
          if (!label) return null;
          return { label: label.slice(0, 160), description: String(option.description || '').slice(0, 300) };
        }).filter(Boolean).slice(0, 12)
      : [];
    questions.push({ question: question.slice(0, 1000), options });
  }
  return questions;
}

function contextForBlock(block, signal = null) {
  const conv = store.getConversation(block.conversationId);
  const project = conv ? store.getProject(conv.projectId) : null;
  const projectDirs = Array.isArray(project?.directories) ? project.directories.filter(Boolean) : [];
  const isolatedDirs = Array.isArray(block.inputMeta?.workspaceDirs)
    ? block.inputMeta.workspaceDirs.map(String).filter(Boolean)
    : [];
  const worktreePath = worktrees.worktreePathForBlock(block);
  const workspaceDirs = worktreePath
    ? [worktreePath]
    : (isolatedDirs.length ? isolatedDirs : (projectDirs.length ? projectDirs : [process.cwd()]));
  return {
    blockId: block.id,
    conversationId: block.conversationId,
    projectId: project?.id || conv?.projectId || null,
    workspaceDirs,
    worktreePath,
    allowedTools: block.tools || [],
    signal,
  };
}

function makeTimeoutPending(call, args, timeoutMs, startedAt) {
  return {
    id: pendingId(),
    type: 'approval',
    round: Number(call?.round) || 0,
    toolCallId: call?.callId || '',
    createdAt: Date.now(),
    payload: {
      tool: call?.name || 'tool',
      callId: call?.callId || '',
      arguments: args || {},
      timeout: { ms: timeoutMs, startedAt },
    },
  };
}

function timeoutMsFor(definition, args) {
  if (typeof definition?.timeoutFor === 'function') {
    const value = Number(definition.timeoutFor(args || {}));
    return Number.isFinite(value) && value > 0 ? value : 0;
  }
  const value = Number(definition?.timeoutMs);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function normalizeToolOutcome(value, startedAt) {
  const durationMs = Math.max(0, Date.now() - startedAt);
  if (value && typeof value === 'object' && value.__timeout) {
    return { ok: false, errorKind: 'timeout', error: value.error || 'tool timed out', output: '', durationMs };
  }
  const output = tools.truncate(value == null ? '' : (typeof value === 'string' ? value : JSON.stringify(value)));
  return { ok: true, output, durationMs };
}

// In-flight tool executions that outlived their timeout and are waiting for the
// user to decide whether to keep waiting. Keyed by tool call id.
const inflightTools = new Map();

async function executeToolDefinition(block, definition, args, signal = null, options = {}) {
  if (signal?.aborted) return { ok: false, errorKind: 'cancelled', error: '执行已暂停', output: '', durationMs: 0, aborted: true };
  const call = options.call || null;
  const callId = String(options.callId || call?.callId || '').trim();
  const controller = new AbortController();
  const abortController = () => { try { controller.abort(); } catch (_) {} };
  const detach = () => {
    if (!signal) return;
    try { signal.removeEventListener('abort', abortController); } catch (_) {}
  };
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', abortController, { once: true });
  }
  const ctx = contextForBlock(block, controller.signal);
  const startedAt = Date.now();
  const run = Promise.resolve()
    .then(() => definition.execute(args || {}, ctx))
    .then(
      value => normalizeToolOutcome(value, startedAt),
      error => ({
        ok: false,
        errorKind: 'tool_error',
        error: String(error?.message || error || 'tool failed'),
        output: '',
        durationMs: Math.max(0, Date.now() - startedAt),
      })
    );
  run.then(detach);
  const forget = () => {
    if (!callId) return;
    const entry = inflightTools.get(callId);
    if (entry && entry.run === run) inflightTools.delete(callId);
  };
  if (callId) inflightTools.set(callId, { run, cancel: abortController, detach, startedAt, blockId: block?.id || '', callId });
  const timeoutMs = timeoutMsFor(definition, args || {});
  if (!timeoutMs) {
    try {
      return await run;
    } finally {
      forget();
    }
  }
  let timer = null;
  const timeoutHit = new Promise(resolve => {
    timer = setTimeout(() => resolve({ __promptTimeout: true }), timeoutMs);
  });
  const timed = await Promise.race([run, timeoutHit]);
  if (timer) { clearTimeout(timer); timer = null; }
  if (!timed || timed.__promptTimeout !== true) {
    forget();
    return timed;
  }
  if (!options.allowTimeoutPrompt || !callId) {
    forget();
    return { ok: false, errorKind: 'timeout', error: `tool timed out after ${timeoutMs}ms`, output: '', durationMs: Math.max(0, Date.now() - startedAt) };
  }
  // Keep the execution running and its inflight entry alive. The caller pauses
  // the Block with an approval pending asking whether to keep waiting.
  return { __waitingTimeout: true, pending: makeTimeoutPending(call, args || {}, timeoutMs, startedAt) };
}

async function continueTimedOutCall(block, callItem) {
  const callId = callItem?.callId || '';
  const entry = inflightTools.get(callId);
  if (entry) {
    try {
      return await entry.run;
    } finally {
      inflightTools.delete(callId);
      try { entry.detach?.(); } catch (_) {}
    }
  }
  // The server restarted while waiting: no live execution remains, so re-run
  // the stored tool call and allow it to pause for another timeout prompt.
  return executeStoredCallOutcome(block, callItem, { allowTimeoutPrompt: true });
}

function cancelTimedOutCall(callItem) {
  const callId = callItem?.callId || '';
  const entry = inflightTools.get(callId);
  if (entry) {
    inflightTools.delete(callId);
    try { entry.cancel?.(); } catch (_) {}
    try { entry.detach?.(); } catch (_) {}
  }
  return { ok: false, errorKind: 'timeout_cancelled', error: '用户选择终止工具，已停止等待并终止进程', output: '', durationMs: 0 };
}

function cancelInflightForBlock(blockId) {
  const block = String(blockId || '').trim();
  if (!block) return;
  for (const [callId, entry] of [...inflightTools.entries()]) {
    if (entry.blockId !== block) continue;
    inflightTools.delete(callId);
    try { entry.cancel?.(); } catch (_) {}
    try { entry.detach?.(); } catch (_) {}
  }
}

function resultItem(call, outcome) {
  const item = {
    kind: 'tool_result',
    callId: call.callId,
    name: call.name,
    ok: outcome.ok !== false,
    output: outcome.output || '',
    durationMs: Math.max(0, Number(outcome.durationMs) || 0),
    at: Date.now(),
  };
  if (outcome.ok === false) {
    item.errorKind = outcome.errorKind || 'tool_error';
    item.error = outcome.error || 'tool failed';
  }
  return item;
}

function failedItem(call, errorKind, error) {
  return resultItem(call, { ok: false, errorKind, error, output: '', durationMs: 0 });
}

function processCalls(process, round) {
  return process.filter(item => item.kind === 'tool_call' && item.round === round);
}

function completedResults(process) {
  const map = new Map();
  for (const item of process) {
    if (item.kind === 'tool_result' && item.callId) map.set(item.callId, item);
  }
  return map;
}

function validateCall(block, call) {
  const parsed = parseArgs(call.arguments);
  if (!parsed.ok) return { outcome: failedItem(call, 'bad_arguments', parsed.error) };
  const definition = tools.getTool(call.name);
  if (!definition) return { outcome: failedItem(call, 'unknown_tool', `unknown tool: ${call.name}`), args: parsed.value };
  if (Array.isArray(block.tools) && block.tools.length && !block.tools.includes(call.name)) {
    return { outcome: failedItem(call, 'not_allowed', `tool "${call.name}" is not in this block's whitelist`), args: parsed.value, definition };
  }
  if (Array.isArray(block.tools) && block.tools.length === 0) {
    return { outcome: failedItem(call, 'not_allowed', `tool "${call.name}" is not in this block's whitelist`), args: parsed.value, definition };
  }
  return { definition, args: parsed.value, approvalContext: contextForBlock(block, null) };
}

function makeApprovalPending(call, args) {
  return {
    id: pendingId(),
    type: 'approval',
    round: call.round,
    toolCallId: call.callId,
    createdAt: Date.now(),
    payload: { tool: call.name, callId: call.callId, arguments: args },
  };
}

function makeQuestionPending(call, args) {
  let questions = normalizeQuestions(args);
  if (!questions.length) questions = [{ question: String(args?.question || args?.text || '请补充信息'), options: [] }];
  return {
    id: pendingId(),
    type: 'question',
    round: call.round,
    toolCallId: call.callId,
    createdAt: Date.now(),
    payload: { tool: call.name, callId: call.callId, questions },
  };
}

function appendResult(runtime, block, item) {
  runtime.process.push(item);
  runtime.working.push(toolMessageForResult(item));
  return item;
}

function dispatchedGroupId(call, outcome) {
  if (!call || call.name !== 'dispatch_tasks' || !outcome || outcome.ok === false) return '';
  try {
    const parsed = JSON.parse(outcome.output || '{}');
    return parsed && parsed.ok && parsed.groupId ? String(parsed.groupId) : '';
  } catch (_) {
    return '';
  }
}

/**
 * Execute the pending tool calls of one assistant round. Calls already having
 * a tool_result in process are skipped, so this is also the resume path.
 * Normal rounds are split into two groups that run at the same time:
 * - parallel-safe calls run concurrently;
 * - non-parallel-safe calls (and invalid / unknown calls) run one by one.
 * Results are committed in the original call order so tool messages stay
 * aligned with the assistant's tool_calls. Rounds containing a question or an
 * approval-required call stay in strict serial order so later calls are not
 * started before the user resolves the pending item.
 * Returns { status: 'continue' } or { status: 'waiting', pending }.
 */
async function runToolRound({ blockId, runtime, onProgress, signal = null }) {
  if (signal?.aborted) return { status: 'aborted' };
  const block = store.getBlock(blockId);
  const calls = processCalls(runtime.process, runtime.round);
  if (!calls.length) return { status: 'continue' };
  const resultsMap = completedResults(runtime.process);
  const remaining = calls.filter(call => !resultsMap.has(call.callId));
  if (!remaining.length) return { status: 'continue' };

  const checks = remaining.map(call => ({ call, check: validateCall(block, call) }));
  const isBlocking = ({ check }) => {
    if (check.outcome) return false;
    return check.definition.control === 'question' || tools.requiresApproval(check.definition, check.args, check.approvalContext);
  };

  if (checks.some(isBlocking)) {
    for (const { call, check } of checks) {
      if (signal?.aborted) return { status: 'aborted' };
      if (check.outcome) {
        appendResult(runtime, block, check.outcome);
        await onProgress?.('tool_result');
        continue;
      }
      const { definition, args } = check;
      if (definition.control === 'question') {
        return { status: 'waiting', pending: makeQuestionPending(call, args) };
      }
      if (tools.requiresApproval(definition, args, check.approvalContext)) {
        return { status: 'waiting', pending: makeApprovalPending(call, args) };
      }
      const outcome = await executeToolDefinition(block, definition, args, signal, {
        allowTimeoutPrompt: true,
        call,
      });
      if (signal?.aborted) return { status: 'aborted' };
      if (outcome?.__waitingTimeout) return { status: 'waiting', pending: outcome.pending };
      appendResult(runtime, block, resultItem(call, outcome));
      await onProgress?.('tool_result');
      const groupId = dispatchedGroupId(call, outcome);
      if (groupId) return { status: 'dispatched', groupId };
    }
    return { status: 'continue' };
  }

  const outcomes = new Array(checks.length);
  let serialChain = Promise.resolve(null);
  for (let i = 0; i < checks.length; i += 1) {
    const { check } = checks[i];
    if (check.outcome) {
      outcomes[i] = Promise.resolve(check.outcome);
    } else if (check.definition.parallelSafe && check.definition.control !== 'question') {
      outcomes[i] = executeToolDefinition(block, check.definition, check.args, signal, {
        allowTimeoutPrompt: false,
        call: checks[i].call,
      });
    } else {
      // Chain non-parallel-safe calls one after another; once one pauses for a
      // timeout question, later serial calls must not start.
      serialChain = serialChain.then(prev => {
        if (prev && prev.__waitingTimeout) return prev;
        return executeToolDefinition(block, check.definition, check.args, signal, {
          allowTimeoutPrompt: true,
          call: checks[i].call,
        });
      });
      outcomes[i] = serialChain;
    }
  }
  for (let i = 0; i < checks.length; i += 1) {
    const outcome = await outcomes[i];
    if (signal?.aborted) return { status: 'aborted' };
    if (outcome?.__waitingTimeout) return { status: 'waiting', pending: outcome.pending };
    appendResult(runtime, block, resultItem(checks[i].call, outcome));
    await onProgress?.('tool_result');
    const groupId = dispatchedGroupId(checks[i].call, outcome);
    if (groupId) return { status: 'dispatched', groupId };
  }
  return { status: 'continue' };
}

/**
 * Execute a single recorded tool call directly (used when an approval is
 * granted) and return a normalized tool_result item without mutating runtime.
 */
async function executeStoredCallOutcome(block, call, options = {}) {
  const check = validateCall(block, call);
  if (check.outcome) return check.outcome;
  if (check.definition.control === 'question') return failedItem(call, 'bad_arguments', 'question cannot be executed as a normal tool');
  return executeToolDefinition(block, check.definition, check.args, null, {
    allowTimeoutPrompt: options.allowTimeoutPrompt === true,
    call,
  });
}

async function executeStoredCall(block, call) {
  const outcome = await executeStoredCallOutcome(block, call, { allowTimeoutPrompt: false });
  if (outcome?.__waitingTimeout) return failedItem(call, 'timeout', 'tool is waiting for timeout confirmation');
  return resultItem(call, outcome);
}

module.exports = {
  runToolRound,
  executeStoredCall,
  executeStoredCallOutcome,
  continueTimedOutCall,
  cancelTimedOutCall,
  cancelInflightForBlock,
  resultItem,
  normalizeQuestions,
  contextForBlock,
  processCalls,
  completedResults,
  appendResult,
  failedItem,
  pendingId,
};
