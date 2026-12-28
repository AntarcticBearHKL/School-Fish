'use strict';

const { createGateway } = require('../llm-gateway/src/gateway');
const llm = require('./llm');
const providerRuntimeService = require('./provider-runtime-service');

function activeGateway(task = 'chat') {
  let config;
  try { config = llm.getConfig(); } catch { return null; }
  if (!config || !config.models.length) return null;
  const modelConfig = config.models[0];
  return {
    configFile: llm.configFile(),
    model: modelConfig.id,
    provider: modelConfig.provider || llm.FLASH_PROVIDER,
    task,
    // The request only travels to the loopback Provider runtime gateway, which
    // resolves and attaches the real provider key / headers on the server side.
    apiKey: '',
  };
}

function normalizeUsage(usage) {
  const input = Number(usage?.inputTokens ?? usage?.input_tokens ?? usage?.prompt_tokens) || 0;
  const output = Number(usage?.outputTokens ?? usage?.output_tokens ?? usage?.completion_tokens) || 0;
  const cached = Number(usage?.cachedInputTokens ?? usage?.cached_input_tokens ?? 0) || 0;
  const reasoning = Number(usage?.reasoningTokens ?? usage?.reasoning_tokens ?? 0) || 0;
  return {
    raw: usage || null,
    inputTokens: input,
    outputTokens: output,
    cacheHitTokens: Math.min(input, Math.max(0, cached)),
    reasoningTokens: reasoning,
    totalTokens: Number(usage?.totalTokens ?? usage?.total_tokens) || input + output,
  };
}

function gatewayTools(definitions) {
  return (Array.isArray(definitions) ? definitions : [])
    .map(tool => tool?.function || tool)
    .map(fn => ({ name: String(fn?.name || '').trim(), description: String(fn?.description || ''), parameters: fn?.parameters || { type: 'object', properties: {} } }))
    .filter(t => t.name);
}

/**
 * One streaming model request. Never executes tools; returns normalized result.
 */
async function streamModel({ messages, tools = [], reasoningEffort = 'low', sessionId = '', signal = null, task = 'chat', onDelta = null, onRequest = null, gateway = null, model = '', provider = '', maxTokens = 0 } = {}) {
  if (!gateway) {
    const info = await providerRuntimeService.ensureProviderRuntime();
    if (!info?.gatewayBaseUrl) throw new Error('provider runtime unavailable');
  }
  const gw = gateway || activeGateway(task);
  if (!gw) throw new Error('no active provider/model configured');
  const selectedModel = String(model || gw.model || '').trim();
  const selectedProvider = String(provider || gw.provider || '').trim();
  const client = createGateway({ configFile: gw.configFile });
  const startedAt = Date.now();
  let content = '';
  let reasoning = '';
  let firstTokenAt = 0;
  let usage = null;
  let done = null;
  let finishReason = null;
  let eventError = null;

  const request = {
    model: selectedModel,
    task: task || gw.task || 'chat',
    provider: selectedProvider,
    messages,
    tools: gatewayTools(tools),
    reasoningEffort: reasoningEffort || 'low',
    ...(Number(maxTokens) > 0 ? { maxTokens: Number(maxTokens) } : {}),
    stream: true,
  };

  onRequest?.({ ...request, route: { provider: selectedProvider, model: selectedModel, task: request.task } }, startedAt);
  for await (const event of client.stream({
    model: request.model,
    task: request.task,
    provider: request.provider,
    apiKey: gw.apiKey || '',
    sessionId: sessionId || undefined,
    messages: request.messages,
    tools: request.tools,
    toolChoice: tools.length ? 'auto' : undefined,
    reasoningEffort: request.reasoningEffort,
    ...(request.maxTokens ? { maxTokens: request.maxTokens } : {}),
    stream: true,
    signal: signal || undefined,
  })) {
    if (event.type === 'text.delta') {
      if (!firstTokenAt) firstTokenAt = Date.now();
      content += event.text || '';
      onDelta?.({ channel: 'text', text: event.text || '' });
    } else if (event.type === 'reasoning.delta') {
      if (!firstTokenAt) firstTokenAt = Date.now();
      reasoning += event.text || '';
      onDelta?.({ channel: 'reasoning', text: event.text || '' });
    } else if (event.type === 'tool_call.start' || event.type === 'tool_call.delta' || event.type === 'tool_call.end') {
      if (!firstTokenAt) firstTokenAt = Date.now();
    } else if (event.type === 'usage') {
      usage = event.usage;
    } else if (event.type === 'done') {
      done = event;
      if (event.usage) usage = event.usage;
      if (event.finishReason) finishReason = event.finishReason;
    } else if (event.type === 'error') {
      eventError = Object.assign(new Error(event.error?.message || 'provider error'), event.error || {});
    }
  }
  if (eventError) throw eventError;

  const message = done?.message || {};
  if (!content && message.content) content = message.content;
  if (!reasoning && message.reasoning) reasoning = message.reasoning;
  const toolCalls = Array.isArray(message.toolCalls)
    ? message.toolCalls.map((call, index) => ({
        id: String(call.id || `call_${Date.now().toString(36)}_${index}`),
        name: String(call.name || ''),
        arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? {}),
      })).filter(call => call.name)
    : [];
  if (!content.trim() && !reasoning.trim() && toolCalls.length === 0) {
    throw new Error('model returned an empty reply');
  }
  const finishedAt = Date.now();
  const normalizedUsage = normalizeUsage(usage);
  return {
    content,
    reasoning,
    toolCalls,
    finishReason: finishReason || done?.finishReason || 'stop',
    usage: normalizedUsage,
    timing: {
      startedAt,
      firstTokenAt: firstTokenAt || 0,
      firstTokenMs: firstTokenAt ? firstTokenAt - startedAt : null,
      finishedAt,
      durationMs: finishedAt - startedAt,
    },
    request: { ...request, route: { provider: selectedProvider, model: selectedModel, task: request.task } },
    route: { provider: selectedProvider, model: selectedModel, task: request.task },
  };
}

module.exports = { activeGateway, streamModel, normalizeUsage };
