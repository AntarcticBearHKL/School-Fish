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
  '你是 YAH 的工作记忆助手。下面会提供某个历史 Block 的完整工作内容，包括任务输入、工作过程、工具调用与结果、最终结果，以及用户提出的一连串问题。',
  '请严格只依据提供的 Block 内容回答问题，不要编造、猜测或补充材料中没有的信息。',
  '要求：',
  '1. 按问题的顺序逐一回答；一个问题包含多个子问题时分点答清楚。',
  '2. 保留仍然有用的精确信息：文件路径、符号名、命令、错误原文、URL、ID、分支名、提交号、数值结论。',
  '3. 回答简洁、信息密度高，优先给结论和依据；不要复述背景或客套话。',
  '4. 如果材料中找不到答案，明确写“材料中未找到”，不要胡编。',
  '5. 只输出回答本身，不要重复系统提示词、这些问题列表或这些要求。',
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
      const lines = text.split(/\r?\n/).map(line => line.replace(/^\s*(?:\d+[.)、]|[-*•])\s*/, '').trim()).filter(Boolean);
      list = lines.length ? lines : [text];
    }
  }
  return list;
}

function buildUserInput(block, questions) {
  const title = workIndex.titleOf(block);
  const transcript = localTranscriptText(block) || '（无工作内容记录）';
  const questionLines = questions.map((question, index) => `${index + 1}. ${question}`).join('\n');
  return [
    `# Block：${title}`,
    `blockId: ${block.id}`,
    '',
    '## 问题',
    questionLines,
    '',
    '## Block 完整内容',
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
