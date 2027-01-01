'use strict';

const crypto = require('node:crypto');
const store = require('../store');
const tools = require('../tools');
const agentTools = require('../agent-tools');
const worktrees = require('../worktrees');
const { parseArgs, toolMessageForResult } = require('./prompt');
const { resultImageMessages } = require('./tool-images');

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
    ? [worktreePath, ...isolatedDirs.filter(dir => dir !== worktreePath)]
    : (isolatedDirs.length ? isolatedDirs : (projectDirs.length ? projectDirs : [process.cwd()]));
  const rawHarbor = block.inputMeta?.harbor;
  const harborUrl = rawHarbor && typeof rawHarbor === 'object' ? String(rawHarbor.url || '').trim().replace(/\/+$/, '') : '';
  const harbor = harborUrl
    ? {
        url: harborUrl,
        token: String(rawHarbor.token || ''),
        workspace: String(rawHarbor.workspace || '/app').trim() || '/app',
        task: String(rawHarbor.task || '').trim(),
      }
    : null;
  return {
    blockId: block.id,
    conversationId: block.conversationId,
    projectId: project?.id || conv?.projectId || null,
    agentId: agentTools.agentKeyForBlock(block),
    workspaceDirs,
    worktreePath,
    allowedTools: agentTools.effectiveToolNamesForBlock(block),
    signal,
    ...(harbor ? { harbor } : {}),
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
  if (value && typeof value === 'object' && value.__tmfShellBatch === true) {
    return {
      ok: true,
      output: tools.truncate(String(value.text || '')),
      durationMs: Math.max(durationMs, Number(value.durationMs) || 0),
      subResults: Array.isArray(value.subResults) ? value.subResults : [],
    };
  }
  const output = tools.truncate(value == null ? '' : (typeof value === 'string' ? value : JSON.stringify(value)));
  return { ok: true, output, durationMs };
}

// In-flight tool executions that outlived their timeout and are waiting for the
// user to decide whether to keep waiting. Keyed by tool call id.
const inflightTools = new Map();

async function executeToolDefinition(block, definition, args, signal = null, options = {}) {
  if (signal?.aborted) return { ok: false, errorKind: 'cancelled', error: 'Execution paused', output: '', durationMs: 0, aborted: true };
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
  let entry = null;
  if (callId) {
    entry = {
      run,
      cancel: abortController,
      detach,
      startedAt,
      blockId: block?.id || '',
      callId,
      settled: false,
      outcome: null,
      timedOut: false,
      pendingId: '',
      consumed: false,
    };
    inflightTools.set(callId, entry);
    run.then(outcome => {
      entry.settled = true;
      entry.outcome = outcome;
      if (entry.consumed || !entry.timedOut || !entry.pendingId) return;
      if (inflightTools.get(callId) !== entry) return;
      // The timed-out tool finished on its own while the user was still being
      // asked whether to keep waiting. Process progress wins: auto-resume the
      // waiting Block with the real outcome instead of leaving it stuck.
      try { require('./lifecycle').autoResumeTimedOutCall?.(entry.blockId, entry.pendingId, callId); } catch (_) {}
    });
  }
  const timeoutMs = ctx.harbor ? 0 : timeoutMsFor(definition, args || {});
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
  const pending = makeTimeoutPending(call, args || {}, timeoutMs, startedAt);
  if (entry) {
    if (entry.settled) {
      // The tool completed in the same tick the timeout fired: return the real
      // result instead of opening a pointless approval prompt.
      forget();
      return entry.outcome;
    }
    entry.timedOut = true;
    entry.pendingId = pending.id;
  }
  return { __waitingTimeout: true, pending };
}

async function continueTimedOutCall(block, callItem) {
  const callId = callItem?.callId || '';
  const entry = inflightTools.get(callId);
  if (entry) {
    entry.consumed = true;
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
  // Process progress takes priority over the timeout review: if the command
  // already completed, never turn it into a cancelled timeout result.
  if (entry?.settled && entry.outcome) {
    entry.consumed = true;
    inflightTools.delete(callId);
    try { entry.detach?.(); } catch (_) {}
    return entry.outcome;
  }
  if (entry) {
    entry.consumed = true;
    inflightTools.delete(callId);
    try { entry.cancel?.(); } catch (_) {}
    try { entry.detach?.(); } catch (_) {}
  }
  return { ok: false, errorKind: 'timeout_cancelled', error: 'User chose to terminate the tool; waiting stopped and the process was terminated', output: '', durationMs: 0 };
}

// The server restarted while a tool was paused on the timeout confirmation:
// the original process is gone, so never leave the Block waiting forever for a
// command that can no longer finish. Return a normal timeout tool error so the
// model can react (retry, choose another command, or dispatch work).
function staleTimedOutCall(callItem) {
  const callId = String(callItem?.callId || '');
  const entry = callId ? inflightTools.get(callId) : null;
  if (entry) {
    entry.consumed = true;
    inflightTools.delete(callId);
    try { entry.cancel?.(); } catch (_) {}
    try { entry.detach?.(); } catch (_) {}
  }
  return {
    ok: false,
    errorKind: 'timeout_interrupted',
    error: 'The service restart interrupted the timed-out tool execution before any output was received; please run the operation again.',
    output: '',
    durationMs: 0,
  };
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
  if (Array.isArray(outcome.subResults)) item.subResults = outcome.subResults;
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
  const agentId = agentTools.agentKeyForBlock(block);
  const definition = agentTools.resolveTool(agentId, call.name) || tools.getTool(call.name);
  if (!definition) return { outcome: failedItem(call, 'unknown_tool', `unknown tool: ${call.name}`), args: parsed.value };
  const allowed = agentTools.effectiveToolNamesForBlock(block);
  if (!allowed.includes(call.name)) {
    return { outcome: failedItem(call, 'not_allowed', `tool "${call.name}" is not available to this block`), args: parsed.value, definition };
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
  if (!questions.length) questions = [{ question: String(args?.question || args?.text || 'Please provide more information'), options: [] }];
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
  if (Array.isArray(item?.images) && item.images.length) {
    if (!Array.isArray(runtime.imageResults)) runtime.imageResults = [];
    runtime.imageResults.push(item);
  }
  return item;
}

// Images are attached after every tool_result of the current assistant round
// has been placed in working memory, keeping the assistant tool_calls → tool
// message sequence valid for every provider.
function flushResultImages(runtime) {
  if (!runtime || !Array.isArray(runtime.imageResults) || !runtime.imageResults.length) return;
  const items = runtime.imageResults.splice(0);
  for (const item of items) runtime.working.push(...resultImageMessages(item));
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
 * Every tool call in a normal round starts concurrently; the model decides
 * dependencies and conflict risks itself. Results are committed in the
 * original call order so tool messages stay aligned with the assistant's
 * tool_calls. Rounds containing a question or an approval-required call stay
 * in strict serial order so later calls are not started before the user
 * resolves the pending item.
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
    return check.definition.control === 'question'
      || check.definition.control === 'design_review'
      || tools.requiresApproval(check.definition, check.args, check.approvalContext);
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
      if (definition.control === 'design_review') {
        try {
          const pending = require('../designs').makeReviewPending(args, block, call, pendingId());
          return { status: 'waiting', pending };
        } catch (error) {
          appendResult(runtime, block, failedItem(call, 'tool_error', String(error?.message || error || 'design_review failed')));
          await onProgress?.('tool_result');
          continue;
        }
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

  // All tools may run concurrently; for multi-call rounds timeouts surface as
  // normal tool errors instead of pausing for an interactive timeout prompt.
  const allowTimeoutPrompt = checks.length === 1;
  const outcomes = checks.map(({ call, check }) => {
    if (check.outcome) return Promise.resolve(check.outcome);
    return executeToolDefinition(block, check.definition, check.args, signal, {
      allowTimeoutPrompt,
      call,
    });
  });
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
  if (check.definition.control === 'design_review') return failedItem(call, 'bad_arguments', 'design_review cannot be executed as a normal tool');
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
  staleTimedOutCall,
  cancelInflightForBlock,
  resultItem,
  normalizeQuestions,
  contextForBlock,
  processCalls,
  completedResults,
  appendResult,
  flushResultImages,
  failedItem,
  pendingId,
};
