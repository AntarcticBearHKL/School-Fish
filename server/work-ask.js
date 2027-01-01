'use strict';

// LLM-backed work memory Q&A: takes a Block's complete local content plus a
// list of questions, sends them with a designed (or user/debug supplied)
// system prompt to the model, and returns the complete trace (prompt ->
// questions -> input -> output) so both tools and the debug window can show
// exactly what happened.
const store = require('./store');
const model = require('./model');
const workIndex = require('./work-index');
const { localTranscriptText } = require('./local-transcript');

const WORK_ASK_PROMPT = [
  'You are the Too Many Fish work memory assistant. Below is the complete work content of a historical Block, including the task input, work process, tool calls and results, final result, and a series of questions asked by the user.',
  'Answer strictly based on the provided Block content only; do not fabricate, guess, or add information not present in the material.',
  'Requirements:',
  '1. Answer the questions one by one in order; if a question contains multiple sub-questions, answer each clearly.',
  '2. Preserve precise information that is still useful: file paths, symbol names, commands, verbatim errors, URLs, IDs, branch names, commit hashes, and numeric conclusions.',
  '3. Keep answers concise and information-dense, prioritizing conclusions and evidence; do not restate background or add pleasantries.',
  '4. If the answer cannot be found in the material, explicitly write "Not found in the material" and do not make things up.',
  '5. Output only the answers themselves; do not repeat the system prompt, this question list, or these requirements.',
].join('\n');

function normalizeQuestions(input) {
  let list = [];
  if (Array.isArray(input)) {
    for (const item of input) {
      const text = String(item ?? '').trim();
      if (text) list.push(text);
    }
  } else if (typeof input === 'string') {
    const text = input.trim();
    if (text) {
      const lines = text.split(/\r?\n/).map(line => line.replace(/^\s*(?:\d+[.)]|[-*•])\s*/, '').trim()).filter(Boolean);
      list = lines.length ? lines : [text];
    }
  }
  return list;
}

function buildUserInput(block, questions) {
  const title = workIndex.titleOf(block);
  const transcript = localTranscriptText(block) || '(No work content recorded)';
  const questionLines = questions.map((question, index) => `${index + 1}. ${question}`).join('\n');
  return [
    `# Block: ${title}`,
    `blockId: ${block.id}`,
    '',
    '## Questions',
    questionLines,
    '',
    '## Full Block Content',
    transcript,
  ].join('\n');
}

async function askBlock({ blockId, questions, prompt } = {}) {
  const id = String(blockId || '').trim();
  const block = id ? store.getBlock(id) : null;
  if (!block) throw Object.assign(new Error('block not found'), { status: 404 });
  const list = normalizeQuestions(questions);
  if (!list.length) throw Object.assign(new Error('questions is required'), { status: 400 });
  const systemPrompt = String(prompt ?? '').trim() || WORK_ASK_PROMPT;
  const input = buildUserInput(block, list);
  const startedAt = Date.now();
  const trace = {
    ok: false,
    blockId: block.id,
    title: workIndex.titleOf(block),
    model: '',
    provider: '',
    systemPrompt,
    customPrompt: !!(String(prompt ?? '').trim() && String(prompt).trim() !== WORK_ASK_PROMPT),
    questions: list,
    input,
    output: '',
    usage: null,
    durationMs: 0,
    error: null,
  };
  try {
    const result = await model.streamModel({
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: input },
      ],
      tools: [],
      reasoningEffort: 'low',
      task: 'chat',
      maxTokens: 2000,
      sessionId: block.id,
    });
    trace.output = String(result?.content || '').trim();
    trace.model = String(result?.route?.model || result?.request?.model || '');
    trace.provider = String(result?.route?.provider || result?.request?.provider || '');
    trace.usage = result?.usage || null;
    trace.ok = true;
  } catch (error) {
    trace.error = String(error?.message || error || 'LLM call failed');
  }
  trace.durationMs = Date.now() - startedAt;
  return trace;
}

module.exports = { WORK_ASK_PROMPT, normalizeQuestions, buildUserInput, askBlock };
