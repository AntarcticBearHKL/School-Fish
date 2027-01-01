'use strict';

const fs = require('node:fs');
const path = require('node:path');
const store = require('./store');
const { normalizeConfig } = require('../llm-gateway/src/config');
const providerRuntimeService = require('./provider-runtime-service');

const FLASH_MODEL_ID = 'provider-model';
const FLASH_PROVIDER = 'provider-runtime';

function configFile() {
  const override = String(process.env.TMF_LLM_CONFIG || '').trim();
  if (override) return path.resolve(override);
  return store.dataPath('llm.json');
}

function activeConfig() {
  try {
    return providerRuntimeService.activeConfig();
  } catch {
    return null;
  }
}

function activeSelection() {
  const cfg = activeConfig();
  if (!cfg) return null;
  return {
    providerId: cfg.providerId || FLASH_PROVIDER,
    providerName: cfg.providerName || cfg.providerId || '',
    modelId: cfg.modelId || '',
    modelName: cfg.modelName || cfg.modelId || '',
    protocol: cfg.protocol || '',
    baseURL: cfg.baseURL || '',
    usable: cfg.usable !== false,
  };
}

// Every model call goes through Too Many Fish's
// Provider runtime gateway. The gateway resolves the active provider and model
// from provider.json on every request, so all LLM traffic follows the Provider
// panel (including key/env/template resolution and protocol translation).
function canonicalRaw() {
  const tasks = normalizeConfig({}).tasks;
  const info = providerRuntimeService.providerRuntimeInfo();
  const cfg = activeConfig();
  if (!info || !info.gatewayBaseUrl || !cfg || !cfg.modelId) {
    return { models: [], routes: {}, defaultModel: '' };
  }
  const modelId = String(cfg.modelId || FLASH_MODEL_ID).trim() || FLASH_MODEL_ID;
  return {
    models: [
      {
        id: modelId,
        label: cfg.modelName || modelId,
        description: `${cfg.providerName || cfg.providerId || 'Provider'} · Provider runtime`,
        provider: cfg.providerId || FLASH_PROVIDER,
        model: modelId,
        baseURL: info.gatewayBaseUrl,
        protocol: 'openai-chat',
        headers: {},
        apiKeyFromRequest: true,
        tasks,
      },
    ],
    routes: Object.fromEntries(tasks.map((task) => [task, modelId])),
    defaultModel: modelId,
  };
}

function canonicalConfig() {
  return normalizeConfig(canonicalRaw());
}

function canonicalText() {
  return `${JSON.stringify(canonicalRaw(), null, 2)}\n`;
}

function syncConfigFile(file) {
  const target = path.resolve(String(file || ''));
  if (!target) return;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const text = canonicalText();
  try {
    if (fs.readFileSync(target, 'utf8') === text) return;
  } catch {
    /* file missing or unreadable: rewrite it */
  }
  fs.writeFileSync(target, text, 'utf8');
}

function getConfig() {
  const file = configFile();
  syncConfigFile(file);
  return canonicalConfig();
}

module.exports = {
  configFile,
  getConfig,
  activeConfig,
  activeSelection,
  FLASH_PROVIDER,
};
