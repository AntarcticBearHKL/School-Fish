'use strict';

// Reads the user's provider.json (kept compatible with the old Provider page
// data format) and exposes the currently enabled provider/model selection.
// Only the active selection and legacy OpenCode Go key sync are needed now.

const fs = require('node:fs');
const path = require('node:path');
const store = require('./store');

const LEGACY_BASE_URL = 'https://opencode.ai/inference/go/openai/v1';
const LEGACY_MODEL_ID = 'deepseek-v4.1-flash';
const LEGACY_MODEL_NAME = 'DeepSeek V4.1 Flash';
const LEGACY_PROVIDER_ID = 'opencode-go';
const LEGACY_PROVIDER_NAME = 'OpenCode Go';
const KEY_ENV_RE = /(API_KEY|APIKEY|TOKEN|PAT|CREDENTIAL)$/i;

function stateFile() { return store.dataPath('provider.json'); }

function readState() {
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
    if (parsed && Array.isArray(parsed.providers)) return parsed;
  } catch (_) {}
  return null;
}

function legacySettingsKey() {
  try {
    const settings = store.loadSettings();
    return String(process.env.OPENCODE_API_KEY || settings.apiKey || '').trim();
  } catch (_) { return String(process.env.OPENCODE_API_KEY || '').trim(); }
}

function legacySelection() {
  return {
    legacy: true,
    providerId: LEGACY_PROVIDER_ID,
    providerName: LEGACY_PROVIDER_NAME,
    modelId: LEGACY_MODEL_ID,
    modelName: LEGACY_MODEL_NAME,
    protocol: 'openai-chat',
    baseURL: LEGACY_BASE_URL,
    apiKey: legacySettingsKey(),
    keyOptional: false,
    env: { ...process.env },
    envValues: {},
    extraHeaders: {},
    timeoutSec: 300,
    retries: 1,
  };
}

function maskKey(key) {
  const k = String(key || '').trim();
  if (!k) return '';
  return k.length > 9 ? `${k.slice(0, 3)}…${k.slice(-4)}` : `••••${k.slice(-4)}`;
}

function providerKeyEnv(provider) {
  const env = Array.isArray(provider?.env) ? provider.env : [];
  return env.find(name => KEY_ENV_RE.test(String(name))) || '';
}

function providerSecret(provider, envValues) {
  const direct = typeof provider.secret === 'string' ? provider.secret.trim() : '';
  if (direct) return direct;
  const envName = providerKeyEnv(provider);
  if (!envName) return '';
  const fromValues = envValues && envValues[envName] != null ? String(envValues[envName]).trim() : '';
  return fromValues || String(process.env[envName] || '').trim();
}

function substituteTemplate(text, env) {
  return String(text || '').replace(/\$\{([A-Za-z0-9_]+)\}/g, (all, name) => {
    const value = env && env[name] != null ? String(env[name]).trim() : '';
    return value || all;
  });
}

function cleanEnvValues(provider) {
  const out = {};
  const source = provider && provider.envValues && typeof provider.envValues === 'object' ? provider.envValues : {};
  for (const [name, value] of Object.entries(source)) {
    if (value == null) continue;
    const text = String(value).trim();
    if (text) out[name] = text;
  }
  return out;
}

function buildSelection(provider, model) {
  const envValues = cleanEnvValues(provider);
  const env = { ...process.env, ...envValues };
  const providerId = String(provider.catalogId || provider.presetId || provider.id || 'custom').trim() || 'custom';
  const protocol = String(model.protocol || provider.protocol || 'openai-chat').trim() || 'openai-chat';
  const customBase = String(provider.baseUrl || '').trim();
  const resolvedBase = customBase ? substituteTemplate(customBase, env).replace(/\/+$/, '') : '';
  const baseURL = resolvedBase && !/\$\{[A-Za-z0-9_]+\}/.test(resolvedBase) ? resolvedBase : '';
  const extraHeaders =
    provider.extraSettings && typeof provider.extraSettings === 'object' && !Array.isArray(provider.extraSettings)
      ? Object.fromEntries(
          Object.entries(provider.extraSettings)
            .filter(([name, value]) => /^[A-Za-z0-9-]+$/.test(name) && value != null)
            .map(([name, value]) => [name, String(value)])
        )
      : {};
  const timeoutSec = Math.max(5, Math.min(600, Math.round(Number(provider.timeout) || 300)));
  const retries = Math.max(0, Math.min(5, Math.round(Number(provider.retries) || 0)));
  return {
    legacy: false,
    providerId,
    providerName: String(provider.name || providerId),
    modelId: String(model.id),
    modelName: String(model.name || model.id),
    protocol,
    baseURL,
    apiKey: providerSecret(provider, envValues),
    keyOptional: !!(provider.authNone || provider.local || provider.optionalKey || provider.noKey),
    env,
    envValues,
    extraHeaders,
    timeoutSec,
    retries,
  };
}

function activeSelection() {
  const state = readState();
  if (!state) return legacySelection();
  if (!state.providers.length) return null;
  const provider = state.providers.find(p => p && p.enabled) || state.providers.find(p => p && Array.isArray(p.models) && p.models.length) || state.providers[0];
  if (!provider) return null;
  const models = Array.isArray(provider.models) ? provider.models.filter(m => m && m.id) : [];
  const model =
    models.find(m => m.enabled) ||
    (provider._activeModelId && models.find(m => m.id === provider._activeModelId)) ||
    models[0] || null;
  if (!model) return null;
  return buildSelection(provider, model);
}

function activeSummary() {
  const selection = activeSelection();
  if (!selection) return { ok: false };
  return {
    ok: true,
    providerId: selection.providerId,
    providerName: selection.providerName,
    modelId: selection.modelId,
    modelName: selection.modelName,
    label: selection.modelName || selection.modelId,
    protocol: selection.protocol,
  };
}

function gatewayProtocolFor(selection) {
  const protocol = String(selection.protocol || 'openai-chat').trim() || 'openai-chat';
  if (protocol === 'google-generative') return 'gemini';
  if (protocol === 'openai-chat' && selection.providerId === 'azure') return 'azure-openai';
  return protocol;
}

function gatewayHeadersFor(selection) {
  const headers = { ...(selection.extraHeaders || {}) };
  const providerId = String(selection.providerId || '');
  const apiKey = String(selection.apiKey || '');
  const env = selection.env || {};
  if (apiKey) {
    if (providerId === 'kong') headers.apikey = headers.apikey || apiKey;
    else if (providerId === 'portkey') headers['x-portkey-api-key'] = headers['x-portkey-api-key'] || apiKey;
    else if (providerId === 'cloudflare-ai-gateway') {
      headers['cf-aig-authorization'] = headers['cf-aig-authorization'] || `Bearer ${apiKey}`;
      const gatewayId = env.CLOUDFLARE_GATEWAY_ID || env.CLOUDFLARE_AI_GATEWAY_ID || '';
      if (gatewayId) headers['cf-aig-gateway-id'] = headers['cf-aig-gateway-id'] || String(gatewayId);
    }
  }
  return headers;
}

function findOpencodeProvider(state) {
  if (!state || !Array.isArray(state.providers)) return null;
  return state.providers.find(p =>
    p && (String(p.catalogId || '') === 'opencode-go' || String(p.presetId || '') === 'opencode-go' || String(p.id || '') === 'opencode-go')
  ) || null;
}

function setOpencodeGoKey(apiKey) {
  const state = readState();
  if (!state) return;
  const provider = findOpencodeProvider(state);
  if (!provider) return;
  const key = String(apiKey || '').trim();
  const previous = typeof provider.secret === 'string' ? provider.secret.trim() : '';
  if (previous === key) return;
  provider.secret = key;
  provider.keyMasked = maskKey(key);
  provider.keySource = key ? 'stored' : 'none';
  if (!key) provider.status = 'needs_key';
  else if (provider.status === 'needs_key' || provider.status === 'error') { provider.status = 'ready'; provider.errorMessage = ''; }
  try {
    fs.mkdirSync(path.dirname(stateFile()), { recursive: true });
    const tmp = `${stateFile()}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, stateFile());
  } catch (_) {}
}

module.exports = {
  activeSelection,
  activeSummary,
  gatewayProtocolFor,
  gatewayHeadersFor,
  setOpencodeGoKey,
};
