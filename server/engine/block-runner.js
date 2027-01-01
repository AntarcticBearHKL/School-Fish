'use strict';

const store = require('../store');
const agentTools = require('../agent-tools');
const model = require('../model');
const events = require('./events');
const prompt = require('./prompt');
const toolRunner = require('./tool-runner');
const pipeline = require('../worktree-pipeline');
const processGuard = require('../tools/process-guard');
const { isPauseSignal, isTerminateSignal } = require('./abort');
const summaryJobs = require('./summary');
const workIndex = require('../work-index');
const TERMINAL_STATUSES = new Set(['done', 'error', 'cancelled']);

// A goal-assigned Orchestrator finishes a pure-planning goal (for example
// "Analyze Requirement") by updating the goal board and completing the goal
// without dispatching implementation work. Once its assigned goal is already
// resolved, the final reply must be accepted instead of being nudged to call
// dispatch_tasks.
function assignedGoalResolved(block) {
  const meta = block?.inputMeta || {};
  const primaryId = String(meta.goalId || '').trim();
  const ids = primaryId
    ? [primaryId]
    : (Array.isArray(meta.claimedGoalIds) ? meta.claimedGoalIds.map(value => String(value || '').trim()).filter(Boolean) : []);
  if (!ids.length) return false;
  try {
    return ids.some(id => {
      const goal = store.getGoal(id);
      return !!goal && (goal.status === 'done' || goal.status === 'cancelled');
    });
  } catch (_) {
    return false;
  }
}

const STREAM_FLUSH_MS = 250;
const STREAM_STATS_MS = 500;

function publishBlock(block) {
  if (!block) return;
  // Terminal Blocks are immutable snapshots. Their process transcript stays
  // in SQLite for the detail window, but is omitted from the SSE payload so a
  // burst of finishing workers does not ship megabytes to every client.
  const payload = TERMINAL_STATUSES.has(block.status) && Array.isArray(block.process) && block.process.length
    ? { ...block, process: [] }
    : block;
  events.publish({ type: 'block', block: payload });
}
function publishProjects() {
  events.scheduleProjects();
}

function streamSnapshot(process) {
  return (Array.isArray(process) ? process : []).map(item => ({
    ref: item,
    text: item && typeof item === 'object' && typeof item.text === 'string' ? item.text : null,
    streaming: !!(item && typeof item === 'object' && item.streaming),
    ms: item && typeof item === 'object' && item.ms !== undefined ? item.ms : undefined,
  }));
}

// Build minimal edits against the last published transcript snapshot. Streamed
// thinking/text is sent as appended deltas, newly added tool items are spliced
// in only at the changed tail, and the whole Block is never re-serialized for
// SSE during streaming.
function diffStreamOps(previous, current) {
  const ops = [];
  const list = Array.isArray(current) ? current : [];
  let prefix = 0;
  while (prefix < previous.length && prefix < list.length && previous[prefix].ref === list[prefix]) {
    const snap = previous[prefix];
    const item = list[prefix];
    if (snap.text !== null) {
      const nextText = typeof item.text === 'string' ? item.text : '';
      const nextStreaming = !!item.streaming;
      const streamingChanged = snap.streaming !== nextStreaming;
      const msChanged = item.ms !== snap.ms;
      if (nextText !== snap.text) {
        const op = nextText.startsWith(snap.text)
          ? { op: 'update', index: prefix, append: nextText.slice(snap.text.length) }
          : { op: 'update', index: prefix, text: nextText };
        if (streamingChanged) op.streaming = nextStreaming;
        if (msChanged) op.ms = item.ms;
        ops.push(op);
      } else if (streamingChanged || msChanged) {
        const op = { op: 'update', index: prefix };
        if (streamingChanged) op.streaming = nextStreaming;
        if (msChanged) op.ms = item.ms;
        ops.push(op);
      }
    }
    prefix += 1;
  }
  if (prefix < previous.length || prefix < list.length) {
    ops.push({
      op: 'splice',
      index: prefix,
      deleteCount: previous.length - prefix,
      items: list.slice(prefix),
    });
  }
  return ops;
}

function createSaver(blockId, runtime) {
  let timer = null;
  let snapshot = streamSnapshot(runtime.process);
  let lastStatsAt = 0;
  const flush = (publish = true, options = {}) => {
    if (timer) { clearTimeout(timer); timer = null; }
    const current = Array.isArray(runtime.process) ? runtime.process : [];
    const ops = diffStreamOps(snapshot, current);
    snapshot = streamSnapshot(current);
    const updatedAt = store.updateBlockProcess(blockId, current);
    const nowMs = Date.now();
    const streamOnly = options?.streamOnly === true;
    let stats = null;
    if (!streamOnly || nowMs - lastStatsAt >= STREAM_STATS_MS) {
      stats = store.recomputeBlockStats(blockId, { process: current });
      lastStatsAt = nowMs;
    }
    if (publish && ops.length) {
      events.publish({
        type: 'block-stream',
        blockId,
        ops,
        processCount: current.length,
        updatedAt: updatedAt || nowMs,
        ...(stats ? { stats } : {}),
      });
    }
    return stats;
  };
  return {
    soon() {
      if (timer) return;
      timer = setTimeout(() => { timer = null; flush(true, { streamOnly: true }); }, STREAM_FLUSH_MS);
    },
    flush,
    cancel() { if (timer) { clearTimeout(timer); timer = null; } },
  };
}

function assistantMessage(result) {
  return {
    role: 'assistant',
    content: result.content || '',
    reasoning: result.reasoning || '',
    toolCalls: result.toolCalls || [],
  };
}

function buildToolCallProcessItems(round, toolCalls) {
  return toolCalls.map(call => {
    const parsed = prompt.parseArgs(call.arguments);
    return {
      kind: 'tool_call',
      round,
      callId: call.id,
      name: call.name,
      arguments: parsed.ok ? parsed.value : String(call.arguments ?? ''),
      at: Date.now(),
    };
  });
}

function markBlockTerminal(blockId, status, extra = {}) {
  const before = store.getBlock(blockId);
  const isTask = before?.kind === 'task';
  const skipSummary = extra.skipSummary === true;
  try { require('./lifecycle').clearTimeoutReminder?.(blockId); } catch (_) {}
  // A re-completed Block discards its old summary immediately; the async
  // summary job below writes the new one (or marks it failed).
  const summaryReset = isTask ? {
    summary: '',
    summaryStatus: skipSummary ? '' : 'pending',
    summaryTokens: 0,
    summaryTokensEstimated: 0,
    summaryModel: '',
    summaryGeneratedAt: null,
    summaryError: null,
    facts: [],
    keywords: [],
  } : {};
  const block = store.updateBlock(blockId, {
    status,
    pending: null,
    endedAt: extra.endedAt || Date.now(),
    ...(extra.error !== undefined ? { error: extra.error } : {}),
    ...(extra.result !== undefined ? { result: extra.result } : {}),
    ...(extra.process !== undefined ? { process: extra.process } : {}),
    ...(extra.inputMeta !== undefined ? { inputMeta: extra.inputMeta } : {}),
    ...summaryReset,
  });
  // Any terminal Block kills every OS process its tools started (shell trees,
  // Chrome tabs/browser); background_start/adopt services are exempt.
  toolRunner.cancelInflightForBlock(blockId);
  void processGuard.cleanupBlock(blockId);
  store.recomputeBlockStats(blockId);
  const finalBlock = store.getBlock(blockId);
  if ((status === 'error' || status === 'cancelled') && !extra.keepDescendants) {
    const cancelled = store.cancelQueuedDescendants(blockId, status === 'cancelled' ? 'parent block was cancelled' : 'parent block did not complete');
    if (cancelled.length) events.publish({ type: 'blocks.cancelled', blockIds: cancelled });
  }
  if (isTask && finalBlock) {
    try { workIndex.indexBlock(finalBlock); } catch (_) {}
  }
  publishBlock(finalBlock);
  publishProjects();
  // Summary runs asynchronously AFTER the Block is already terminal/published.
  if (isTask && finalBlock && TERMINAL_STATUSES.has(finalBlock.status) && !skipSummary) {
    summaryJobs.scheduleSummary(finalBlock.id);
  }
  return finalBlock;
}

// Cut off only the in-flight model generation items (streaming thinking/text).
// Completed loop rounds stay in the transcript so the user can still read the
// analysis and the async summary job can summarize it after termination.
function terminateProcess(process) {
  const list = Array.isArray(process) ? process : [];
  return list
    .filter(item => item && item.kind && item.streaming !== true)
    .map(item => ({ ...item }));
}

// Terminate a node: stop at the current loop (dropping the in-flight partial
// round), mark it completed with a terminated flag, skip verification/merge,
// and let the usual async summary job summarize the preserved transcript.
function markBlockTerminated(blockId, extra = {}) {
  const before = store.getBlock(blockId);
  if (!before) return null;
  if (before.kind === 'background') return before;
  const preservedProcess = terminateProcess(extra.process !== undefined ? extra.process : before.process);
  const meta = { ...(before.inputMeta || {}) };
  delete meta.pauseRequestedAt;
  delete meta.pausedAt;
  delete meta.restartPending;
  delete meta.terminateRequestedAt;
  delete meta.verifyAttempts;
  meta.terminated = true;
  meta.terminatedAt = extra.terminatedAt || Date.now();
  meta.pipelinePhase = 'terminated';
  summaryJobs.invalidateSummary(blockId);
  try { toolRunner.cancelInflightForBlock(blockId); } catch (_) {}
  return markBlockTerminal(blockId, 'done', {
    error: null,
    result: '',
    process: preservedProcess,
    inputMeta: meta,
    endedAt: extra.endedAt || Date.now(),
  });
}

async function pauseWithPending(blockId, runtime, saver, pending) {
  saver.flush(false);
  const block = store.updateBlock(blockId, {
    status: 'waiting',
    pending,
    process: runtime.process,
  });
  store.recomputeBlockStats(blockId);
  const waiting = store.getBlock(blockId);
  publishBlock(waiting);
  if (pending?.type === 'approval' && pending.payload?.timeout) {
    try { require('./lifecycle').scheduleTimeoutReminder?.(waiting, pending); } catch (error) {
      console.error('schedule timeout reminder failed:', error?.message || error);
    }
  } else if (pending?.type === 'approval') {
    try { require('./lifecycle').scheduleApprovalAutoDeny(waiting, pending); } catch (error) {
      console.error('schedule approval auto-deny failed:', error?.message || error);
    }
  } else if (pending?.type === 'design_review') {
    try { require('../designs').onReviewPending(pending); } catch (error) {
      console.error('design review pending publish failed:', error?.message || error);
    }
  }
  return waiting;
}

async function runModelRound(blockId, runtime, signal, saver) {
  const block = store.getBlock(blockId);
  // Rebuild the system prompt from this project Agent's live prompts on every
  // round so prompt/skill edits made while the Block is running apply to the
  // next model request.
  prompt.refreshSystemMessage(runtime.working, block);
  // Global built-in tools plus the Agent's live custom Python tools. Resolved
  // per round so a tool registered during this Block is callable right away.
  const toolDefs = agentTools.definitionsForBlock(block);
  const reasoningEffort = store.loadSettings().reasoningEffort || 'low';
  let callId = null;
  let round = Number(runtime.round) || 0;
  let thinkingItem = null;
  let textItem = null;
  const roundStartedAt = Date.now();
  const result = await model.streamModel({
    messages: runtime.working,
    tools: toolDefs,
    reasoningEffort,
    // One conversation chain shares the same session id so providers can reuse
    // prompt cache affinity across its Blocks.
    sessionId: block.conversationId || blockId,
    task: 'chat',
    signal,
    onDelta: (delta) => {
      if (!delta.text) return;
      if (delta.channel === 'reasoning') {
        if (!thinkingItem) {
          thinkingItem = {
            kind: 'thinking',
            round,
            text: '',
            ms: 0,
            streaming: true,
            at: Date.now(),
          };
          runtime.process.push(thinkingItem);
        }
        thinkingItem.text += delta.text;
        saver.soon();
      } else if (delta.channel === 'text') {
        if (!textItem) {
          textItem = {
            kind: 'text',
            round,
            text: '',
            streaming: true,
            at: Date.now(),
          };
          runtime.process.push(textItem);
        }
        textItem.text += delta.text;
        saver.soon();
      }
    },
    onRequest: (request, startedAt) => {
      const created = store.createCall(blockId, 0, {
        phase: 'work',
        model: request.route?.model || request.model,
        provider: request.route?.provider || request.provider,
        route: request.route,
        request,
        startedAt: startedAt || Date.now(),
      });
      callId = created.id;
      round = created.seq;
      runtime.round = round;
    },
  });
  if (callId) {
    store.updateCall(callId, {
      status: 'ok',
      usage: result.usage?.raw || result.usage,
      inputTokens: result.usage?.inputTokens || 0,
      cacheHitTokens: result.usage?.cacheHitTokens || 0,
      outputTokens: result.usage?.outputTokens || 0,
      reasoningTokens: result.usage?.reasoningTokens || 0,
      firstTokenMs: result.timing?.firstTokenMs ?? null,
      durationMs: result.timing?.durationMs || 0,
      endedAt: result.timing?.finishedAt || Date.now(),
      responseMeta: { finishReason: result.finishReason || 'stop' },
    });
  }
  if (thinkingItem) {
    thinkingItem.streaming = false;
    thinkingItem.ms = Math.max(0, (result.timing?.durationMs || (Date.now() - roundStartedAt)));
    delete thinkingItem.at;
  }
  const isFinalReply = result.toolCalls.length === 0;
  if (textItem) {
    textItem.streaming = false;
    delete textItem.at;
    if (isFinalReply || !String(result.content || '').trim()) {
      // Final content is stored as block.result; pre-tool text stays as process output.
      const idx = runtime.process.indexOf(textItem);
      if (idx >= 0) runtime.process.splice(idx, 1);
    } else {
      textItem.text = result.content;
    }
  } else if (result.content && result.toolCalls.length > 0) {
    runtime.process.push({ kind: 'text', round, text: result.content, at: Date.now() });
  }
  return { round, result, callId };
}

async function runWorkLoop(blockId, runtime, signal, saver) {
  while (true) {
    if (signal?.aborted) throw Object.assign(new Error('cancelled'), { name: 'AbortError' });

    if (runtime.toolsPending) {
      const toolResult = await toolRunner.runToolRound({
        blockId,
        runtime,
        onProgress: () => saver.flush(true),
        signal,
      });
      if (signal?.aborted) throw Object.assign(new Error('cancelled'), { name: 'AbortError' });
      if (toolResult.status === 'waiting') {
        return { status: 'waiting', pending: toolResult.pending };
      }
      if (toolResult.status === 'dispatched') {
        return { status: 'dispatched', groupId: toolResult.groupId };
      }
      toolRunner.flushResultImages(runtime);
      runtime.toolsPending = false;
      saver.flush(true);
    }

    const { round, result } = await runModelRound(blockId, runtime, signal, saver);
    if (!result.toolCalls.length) {
      const finalResult = String(result.content || '').trim();
      if (!finalResult) throw new Error('model returned an empty final reply');
      const current = store.getBlock(blockId);
      const needsDispatch = current?.kind === 'task'
        && current.inputMeta?.agentId === 'orch'
        && current.inputMeta?.goalHeartbeat !== true
        && !current.inputMeta?.mainChainJob
        && current.inputMeta?.designRevision !== true
        && !current.inputMeta?.dispatchGroupId
        && !assignedGoalResolved(current)
        && (!current.inputMeta?.groupResultOf || current.inputMeta?.redispatchRequested === true);
      if (needsDispatch && Number(runtime.orchNudgeCount || 0) < 2) {
        runtime.orchNudgeCount = Number(runtime.orchNudgeCount || 0) + 1;
        const feedback = 'System feedback: implementation tasks must be analyzed and split by the Orchestrator first, and at least one execution task must be dispatched via dispatch_tasks; you cannot finish directly. Pure planning tasks may finish directly. Please call dispatch_tasks as needed.';
        runtime.process.push({ kind: 'feedback', round, text: feedback, at: Date.now() });
        runtime.working.push({ role: 'assistant', content: finalResult });
        runtime.working.push({ role: 'user', content: feedback });
        saver.flush(true);
        continue;
      }
      saver.flush(false);
      return { status: 'result', result: finalResult };
    }

    // Assistant message for the next request + normalized process entries.
    runtime.working.push(assistantMessage(result));
    const callItems = buildToolCallProcessItems(round, result.toolCalls);
    runtime.process.push(...callItems);
    runtime.toolsPending = true;
    saver.flush(true);
  }
}

/**
 * A task Block is a plain worker Block:
 *   work loop (work Skills) -> final result -> done
 * The result and done state are published together.
 */
// A node that called dispatch_tasks finishes right here: it stays the
// orchestrator snapshot (status done) and a new parallel group node has
// already been inserted as its child. The next fusion Orchestrator owns
// merging every child branch itself.
function finishDispatch(blockId, groupId, runtime) {
  const block = store.getBlock(blockId);
  const group = store.getBlock(groupId);
  const gm = group?.inputMeta?.group || {};
  const total = Number(gm.total) || 0;
  const titles = Array.isArray(gm.titles) ? gm.titles.slice(0, 20) : [];
  const lines = [`Dispatched ${total} parallel tasks. Parallel task node: ${groupId}.`];
  if (titles.length) lines.push(titles.map((title, index) => `${index + 1}. ${title}`).join('\n'));
  lines.push('Subtasks are running in parallel; once all complete, the results will be bundled and handed to the next Orchestrator for merging and handling.');
  const summary = lines.join('\n');

  const meta = { ...(block?.inputMeta || {}) };
  meta.pipelinePhase = 'dispatched';
  meta.dispatchGroupId = groupId;
  delete meta.verifyAttempts;
  delete meta.redispatchRequested;
  delete meta.goalLoopGuard;
  delete meta.mergedMain;
  delete meta.mergedBranch;
  store.updateBlock(blockId, { inputMeta: meta, result: summary, process: runtime.process });
  return markBlockTerminal(blockId, 'done', { result: summary, endedAt: Date.now() });
}

async function runWorkFlow(blockId, runtime, signal, saver) {
  while (true) {
    const outcome = await runWorkLoop(blockId, runtime, signal, saver);
    if (outcome.status === 'waiting') return pauseWithPending(blockId, runtime, saver, outcome.pending);
    if (outcome.status === 'dispatched') return finishDispatch(blockId, outcome.groupId, runtime);
    const workResult = outcome.result;
    // Keep the final assistant turn in the working transcript so verification
    // feedback can continue the same conversation.
    runtime.working.push({ role: 'assistant', content: workResult });
    store.updateBlock(blockId, { result: workResult, process: runtime.process });
    saver.flush(false);

    // Worktree finalization: checkpoint commit -> fusion merge check ->
    // delegate thread branches -> verify in canvas worktree.
    const gate = await pipeline.afterWork(blockId, runtime, { signal });
    if (signal?.aborted) throw Object.assign(new Error('cancelled'), { name: 'AbortError' });
    if (gate.action === 'retry') {
      saver.flush(true);
      continue;
    }
    if (gate.action === 'cancelled') {
      if (isTerminateSignal(signal)) return markBlockTerminated(blockId);
      return markBlockTerminal(blockId, 'cancelled', { error: null, result: workResult, endedAt: Date.now(), keepDescendants: isPauseSignal(signal) });
    }
    if (gate.action === 'fail') {
      return markBlockTerminal(blockId, 'error', { error: gate.error || 'verification failed', result: workResult, endedAt: Date.now() });
    }
    return markBlockTerminal(blockId, 'done', { result: workResult, endedAt: Date.now() });
  }
}

async function executeFresh(blockId, { signal } = {}) {
  const block = store.getBlock(blockId);
  if (!block) throw new Error('block not found');
  const runtime = {
    blockId,
    working: prompt.buildInitialWorking(block),
    process: Array.isArray(block.process) ? [...block.process] : [],
    round: 0,
    toolsPending: false,
  };
  const saver = createSaver(blockId, runtime);
  try {
    store.updateBlock(blockId, {
      status: 'running',
      startedAt: block.startedAt || Date.now(),
      pending: null,
      error: null,
      process: runtime.process,
    });
    publishBlock(store.getBlock(blockId));
    const result = await runWorkFlow(blockId, runtime, signal, saver);
    saver.cancel();
    return result;
  } catch (error) {
    saver.cancel();
    return handleExecutionError(blockId, runtime, signal, error);
  }
}

/**
 * Resume a Block that was still running when the app restarted. The
 * interrupted round is rewound by buildRestartRuntime (its running call row and
 * partial thinking / tool-call entries are removed), then the normal drive loop
 * continues with a fresh LLM request.
 */
async function executeResumed(blockId, { signal } = {}) {
  const block = store.getBlock(blockId);
  if (!block) throw new Error('block not found');
  const resumed = prompt.buildRestartRuntime(block);
  if (resumed.rewindCallId) store.deleteCall(resumed.rewindCallId);
  const runtime = {
    blockId,
    working: resumed.working,
    process: resumed.process,
    round: 0,
    toolsPending: false,
  };
  const saver = createSaver(blockId, runtime);
  try {
    const meta = { ...(block.inputMeta || {}) };
    let metaChanged = false;
    for (const key of ['restartPending', 'pausedAt', 'pauseRequestedAt']) {
      if (meta[key] !== undefined) { delete meta[key]; metaChanged = true; }
    }
    store.updateBlock(blockId, {
      status: 'running',
      startedAt: block.startedAt || Date.now(),
      endedAt: null,
      pending: null,
      error: null,
      process: runtime.process,
      ...(metaChanged ? { inputMeta: meta } : {}),
    });
    store.recomputeBlockStats(blockId);
    publishBlock(store.getBlock(blockId));
    const result = await runWorkFlow(blockId, runtime, signal, saver);
    saver.cancel();
    return result;
  } catch (error) {
    saver.cancel();
    return handleExecutionError(blockId, runtime, signal, error);
  }
}

// Continue a finished/errored task block with a new user message (used for
// verification fixes and merge-resync failures). Rebuilds the working
// transcript from the last recorded model request + final result.
async function executeContinuation(blockId, message, { signal } = {}) {
  const block = store.getBlock(blockId);
  if (!block) throw new Error('block not found');
  const working = prompt.buildWorkContinuationWorking(block);
  const continuationText = String(message || '');
  working.push({ role: 'user', content: continuationText });
  const runtime = {
    blockId,
    working,
    process: Array.isArray(block.process) ? [...block.process] : [],
    round: 0,
    toolsPending: false,
  };
  if (continuationText.trim()) runtime.process.push({ kind: 'feedback', round: 0, text: continuationText, at: Date.now() });
  const saver = createSaver(blockId, runtime);
  try {
    store.updateBlock(blockId, {
      status: 'running',
      pending: null,
      error: null,
      endedAt: null,
      process: runtime.process,
    });
    store.recomputeBlockStats(blockId);
    publishBlock(store.getBlock(blockId));
    const result = await runWorkFlow(blockId, runtime, signal, saver);
    saver.cancel();
    return result;
  } catch (error) {
    saver.cancel();
    return handleExecutionError(blockId, runtime, signal, error);
  }
}

async function resumeWaiting(blockId, { pending, resolution, signal } = {}) {
  let block = store.getBlock(blockId);
  if (!block) throw new Error('block not found');
  if (block.status !== 'waiting' || !block.pending) throw Object.assign(new Error('block is not waiting'), { status: 409 });
  if (!pending || pending.id !== block.pending.id) throw Object.assign(new Error('pending id mismatch'), { status: 409 });
  const runtime = prompt.buildResumeRuntime(block, pending);
  const saver = createSaver(blockId, runtime);
  try {
    const callItem = (runtime.process || []).find(item => item.kind === 'tool_call' && item.callId === pending.toolCallId);
    if (!callItem) throw new Error('pending tool call not found in process');
    let item;
    if (pending.type === 'approval') {
      const allow = resolution?.decision === 'allow';
      const isTimeout = !!pending.payload?.timeout;
      if (allow) {
        if (isTimeout) {
          // Close the timeout question immediately; the tool keeps running.
          store.updateBlock(blockId, { status: 'running', pending: null, process: runtime.process });
          saver.flush(true);
        }
        const outcome = isTimeout
          ? await toolRunner.continueTimedOutCall(block, callItem)
          : await toolRunner.executeStoredCallOutcome(block, callItem, { allowTimeoutPrompt: true });
        if (outcome?.__waitingTimeout) {
          saver.cancel();
          store.updateBlock(blockId, { status: 'waiting', pending: outcome.pending, process: runtime.process });
          const waiting = store.getBlock(blockId);
          publishBlock(waiting);
          try { require('./lifecycle').scheduleTimeoutReminder?.(waiting, outcome.pending); } catch (_) {}
          return waiting;
        }
        item = toolRunner.resultItem(callItem, outcome);
      } else if (isTimeout) {
        item = toolRunner.resultItem(callItem, resolution?.stale
          ? toolRunner.staleTimedOutCall(callItem)
          : toolRunner.cancelTimedOutCall(callItem));
      } else {
        const denyMessage = resolution?.auto ? 'No confirmation within 30 seconds; tool execution was automatically denied' : 'User denied tool execution';
        item = toolRunner.failedItem(callItem, 'denied', denyMessage);
      }
    } else if (pending.type === 'question') {
      const rawAnswer = resolution?.answer;
      const answer = typeof rawAnswer === 'string' ? rawAnswer : JSON.stringify(rawAnswer ?? '');
      item = {
        kind: 'tool_result',
        callId: callItem.callId,
        name: callItem.name,
        ok: true,
        output: answer,
        durationMs: 0,
        at: Date.now(),
      };
    } else if (pending.type === 'design_review') {
      const designs = require('../designs');
      try {
        const resolved = designs.resolveReview(pending, block, resolution || {});
        item = {
          kind: 'tool_result',
          callId: callItem.callId,
          name: callItem.name,
          ok: true,
          output: JSON.stringify(resolved.result),
          durationMs: 0,
          at: Date.now(),
          ...(resolved.images && resolved.images.length ? { images: resolved.images } : {}),
        };
      } catch (error) {
        try { designs.cancelReviewPending(pending.payload?.designId); } catch (_) {}
        item = toolRunner.failedItem(callItem, 'tool_error', `Design review could not be saved: ${error?.message || error}`);
      }
    } else {
      throw new Error(`unsupported pending type: ${pending.type}`);
    }
    toolRunner.appendResult(runtime, block, item);
    runtime.round = Number(pending.round) || runtime.round;
    runtime.toolsPending = true;
    store.updateBlock(blockId, { status: 'running', pending: null, process: runtime.process });
    saver.flush(true);
    if (pending.type === 'design_review') {
      try { require('../designs').afterReviewResolved(pending.payload?.designId); } catch (error) {
        console.error('design review resolve publish failed:', error?.message || error);
      }
    }
    const terminal = await runWorkFlow(blockId, runtime, signal, saver);
    saver.cancel();
    return terminal;
  } catch (error) {
    saver.cancel();
    return handleExecutionError(blockId, runtime, signal, error);
  }
}

async function handleExecutionError(blockId, runtime, signal, error) {
  const terminated = isTerminateSignal(signal);
  const status = signal?.aborted || error?.name === 'AbortError' ? 'cancelled' : 'error';
  // Close any in-flight call rows.
  try {
    const calls = store.listCalls(blockId, { phase: 'all', includePayload: false });
    for (const call of calls) {
      if (call.status !== 'running') continue;
      store.updateCall(call.id, {
        status: status === 'cancelled' ? 'cancelled' : 'error',
        error: terminated ? 'terminated' : (status === 'cancelled' ? 'cancelled' : String(error?.message || error || 'error')),
        endedAt: Date.now(),
        durationMs: Math.max(0, Date.now() - (call.startedAt || Date.now())),
      });
    }
  } catch (_) {}
  if (terminated) return markBlockTerminated(blockId, { process: runtime?.process });
  // If a streaming thinking item was left open, close it.
  if (runtime?.process) {
    for (const item of runtime.process) {
      if ((item.kind === 'thinking' || item.kind === 'text') && item.streaming) item.streaming = false;
    }
    try { store.updateBlock(blockId, { process: runtime.process }); } catch (_) {}
  }
  const message = status === 'cancelled' ? 'cancelled' : String(error?.message || error || 'execution failed');
  return markBlockTerminal(blockId, status, {
    error: status === 'cancelled' ? null : message,
    endedAt: Date.now(),
    keepDescendants: isPauseSignal(signal),
  });
}

module.exports = {
  executeFresh,
  executeResumed,
  executeContinuation,
  resumeWaiting,
  publishBlock,
  publishProjects,
  markBlockTerminal,
  markBlockTerminated,
};
