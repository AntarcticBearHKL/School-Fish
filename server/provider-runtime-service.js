'use strict';

// Hosts the shared Provider runtime (provider-runtime.js) for Too Many Fish.
// The runtime owns its own loopback HTTP server (index page + /api/state +
// /api/provider/*); Too Many Fish's API server only exposes its loopback URL and a
// /provider redirect so the Provider window loads the embedded page.

const path = require('node:path');
const store = require('./store');
const { createProviderRuntime } = require('./provider-runtime');

const LEGACY_MODEL_ID = 'deepseek-v4.1-flash';
const LEGACY_BASE_URL = 'https://opencode.ai/inference/go/openai/v1';

let runtime = null;
let info = null;
let starting = null;

function legacyAi() {
  try {
    const settings = store.loadSettings();
    const key = String(process.env.OPENCODE_API_KEY || settings.apiKey || '').trim();
    if (!key) return null;
    return { key, model: LEGACY_MODEL_ID, baseUrl: LEGACY_BASE_URL };
  } catch (_) {
    return null;
  }
}

// Keep the unified Provider page in Too Many Fish's own visual tokens: Alibaba PuHuiTi
// font and the warm accent palette used by the main window.
function tmfThemeHead() {
  const host = process.env.TMF_HOST && process.env.TMF_HOST !== '0.0.0.0' ? process.env.TMF_HOST : '127.0.0.1';
  const port = Number(process.env.TMF_LOCAL_PORT) || 3789;
  const origin = `http://${host}:${port}`;
  const font = (file) => `url("${origin}/assets/fonts/${file}") format("woff2")`;
  return `<style id="tmf-provider-theme">
@font-face { font-family: "Alibaba PuHuiTi 3"; src: ${font('AlibabaPuHuiTi-3-55-Regular.woff2')}; font-weight: 400; font-style: normal; font-display: swap; }
@font-face { font-family: "Alibaba PuHuiTi 3"; src: ${font('AlibabaPuHuiTi-3-65-Medium.woff2')}; font-weight: 500; font-style: normal; font-display: swap; }
@font-face { font-family: "Alibaba PuHuiTi 3"; src: ${font('AlibabaPuHuiTi-3-75-SemiBold.woff2')}; font-weight: 600; font-style: normal; font-display: swap; }
@font-face { font-family: "Alibaba PuHuiTi 3"; src: ${font('AlibabaPuHuiTi-3-85-Bold.woff2')}; font-weight: 700; font-style: normal; font-display: swap; }
:root {
  --font: "Alibaba PuHuiTi 3", "Alibaba PuHuiTi", "PingFang SC", "Microsoft YaHei", "Segoe UI", system-ui, sans-serif;
  --mono: "Alibaba PuHuiTi 3", "Alibaba PuHuiTi", "PingFang SC", "Microsoft YaHei", "Segoe UI", system-ui, sans-serif;
  --bg-canvas: #f4f4f3;
  --surface: #ffffff;
  --surface-2: #fafbfc;
  --surface-3: #f4f5f7;
  --border: #e5e7eb;
  --border-strong: #d5d9e0;
  --text: #1f2937;
  --text-2: #6b7280;
  --text-3: #9ca3af;
  --accent: #b96f3d;
  --accent-hover: #94522a;
  --accent-deep: #94522a;
  --accent-soft: #fdf5ef;
  --accent-border: #ecd7c7;
  --accent-ring: rgba(185, 111, 61, .16);
  --accent-contrast: #ffffff;
  --success: #3f7a52;
  --success-soft: #f0f7f2;
  --success-border: #cfe2d5;
  --warning: #a66c1e;
  --warning-soft: #fdf7ef;
  --warning-border: #ecdcc4;
  --danger: #b45549;
  --danger-soft: #fbf1ef;
  --danger-border: #efd3cf;
}
</style>
<link rel="stylesheet" href="${origin}/css/provider-theme.css">
<script src="${origin}/js/provider-theme.js" defer></script>`;
}

async function ensureProviderRuntime() {
  if (runtime && info) return info;
  if (starting) return starting;
  starting = (async () => {
    const dataRoot = path.dirname(store.dataPath('provider.json'));
    const next = createProviderRuntime({
      dataRoot,
      assetsDir: path.join(__dirname, '..', 'assets', 'provider'),
      getTheme: () => 'light',
      getLegacyAi: legacyAi,
      extraHead: tmfThemeHead(),
    });
    const nextInfo = await next.start();
    runtime = next;
    info = nextInfo;
    return nextInfo;
  })();
  try {
    return await starting;
  } catch (error) {
    runtime = null;
    info = null;
    throw error;
  } finally {
    starting = null;
  }
}

async function stopProviderRuntime() {
  const current = runtime;
  runtime = null;
  info = null;
  if (!current) return;
  try { await current.stop(); } catch (_) {}
}

function providerRuntimeInfo() {
  return info;
}

function activeConfig() {
  try {
    return runtime && typeof runtime.activeConfig === 'function' ? runtime.activeConfig() : null;
  } catch (_) {
    return null;
  }
}

module.exports = {
  ensureProviderRuntime,
  stopProviderRuntime,
  providerRuntimeInfo,
  activeConfig,
};
