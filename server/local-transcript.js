'use strict';

// Reconstructs the LOCAL transcript of one Block: its own inputs, work loop
// messages, tool calls/results and final result. It deliberately excludes all
// inherited ancestor context, so chain assembly / work retrieval never copies
// history exponentially.
function inputTexts(block) {
  const groupInputs = Array.isArray(block?.inputMeta?.groupInputs)
    ? block.inputMeta.groupInputs.filter(item => item && String(item.text || '').trim())
    : [];
  if (groupInputs.length) return groupInputs.map(item => String(item.text || ''));
  return String(block?.input || '').trim() ? [String(block.input)] : [];
}

function localTranscriptMessages(block) {
  if (!block) return [];
  const out = [];
  for (const text of inputTexts(block)) out.push({ role: 'user', content: text });
  const process = Array.isArray(block.process) ? block.process : [];
  let round = null;
  let content = '';
  let reasoning = '';
  let toolCalls = [];
  const flush = () => {
    if (content.trim() || reasoning.trim() || toolCalls.length) {
      out.push({ role: 'assistant', content, reasoning, toolCalls: toolCalls.slice() });
    }
    content = '';
    reasoning = '';
    toolCalls = [];
    round = null;
  };
  const enterRound = item => {
    if (item.round == null) return;
    if (round !== null && item.round !== round) flush();
    round = item.round;
  };
  for (const item of process) {
    if (!item) continue;
    if (item.kind === 'thinking') {
      enterRound(item);
      reasoning += String(item.text || '');
    } else if (item.kind === 'text') {
      enterRound(item);
      content += String(item.text || '');
    } else if (item.kind === 'tool_call') {
      enterRound(item);
      let args = item.arguments;
      if (typeof args !== 'string') {
        try { args = JSON.stringify(args ?? {}); } catch (_) { args = String(args ?? ''); }
      }
      toolCalls.push({ id: item.callId || '', name: item.name || 'tool', arguments: args });
    } else if (item.kind === 'tool_result') {
      flush();
      out.push({
        role: 'tool',
        toolCallId: item.callId || '',
        name: item.name || 'tool',
        ok: item.ok !== false,
        content: item.ok === false ? (item.error || item.output || 'tool failed') : (item.output || ''),
      });
    } else if (item.kind === 'feedback') {
      flush();
      const text = String(item.text || '').trim();
      if (text) out.push({ role: 'user', content: text });
    }
  }
  flush();
  const result = String(block.result || '').trim();
  if (result) out.push({ role: 'assistant', content: result, reasoning: '', toolCalls: [] });
  return out;
}

function localTranscriptText(block) {
  const messages = localTranscriptMessages(block);
  const parts = [];
  for (const message of messages) {
    if (message.role === 'user') {
      parts.push(`[User / System Feedback]\n${message.content}`);
    } else if (message.role === 'assistant') {
      if (String(message.reasoning || '').trim()) parts.push(`[Assistant Reasoning]\n${message.reasoning}`);
      if (String(message.content || '').trim()) parts.push(`[Assistant]\n${message.content}`);
      for (const call of message.toolCalls || []) {
        parts.push(`[Tool Call · ${call.name}]\n${call.arguments}`);
      }
    } else if (message.role === 'tool') {
      parts.push(`[Tool Result · ${message.name || 'tool'}${message.ok === false ? ' · Failed' : ''}]\n${message.content}`);
    }
  }
  return parts.join('\n\n');
}

function estimateTokens(text) {
  const raw = String(text || '');
  if (!raw) return 0;
  // Mixed CJK/Latin estimator: CJK chars are roughly one token each, Latin
  // words roughly 4 characters per token.
  let cjk = 0;
  let other = 0;
  for (const ch of raw) {
    if (/[\u3400-\u9fff\uf900-\ufaff]/.test(ch)) cjk += 1;
    else other += 1;
  }
  return Math.max(1, Math.ceil(cjk + other / 3.5));
}

module.exports = { inputTexts, localTranscriptMessages, localTranscriptText, estimateTokens };
