'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, screen, shell } = require('electron');

// A GUI Electron process can outlive the stdout/stderr pipe of whatever
// launched it (terminal, shell wrapper, script). Swallow broken-pipe errors so
// logging can never crash the main process.
for (const stream of [process.stdout, process.stderr]) {
  try { stream?.on?.('error', () => {}); } catch (_) {}
}

app.setName('YAH - Yet Another Harness');
const INSTALL_ROOT = path.join(__dirname, '..');
const DATA_DIR = process.env.YAH_DATA_DIR ? path.resolve(process.env.YAH_DATA_DIR) : path.join(INSTALL_ROOT, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });
// Chromium keeps its own caches/session state here; YAH data (db, configs,
// repo/, memory/, agent/) stays in DATA_DIR itself.
const userData = path.join(DATA_DIR, 'electron');
fs.mkdirSync(userData, { recursive: true });
app.setPath('userData', userData);
app.setAppUserModelId('com.yah.harness');
nativeTheme.themeSource = 'light';

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) app.quit();

const LOCAL_PORT = Number(process.env.YAH_LOCAL_PORT) || 3789;
const LOCAL_URL = `http://127.0.0.1:${LOCAL_PORT}`;
const WINDOW_STATE_FILE = path.join(DATA_DIR, 'window.json');
const CHILD_SHADOW_PAD = 28;
const PERF_LOG_FILE = path.join(DATA_DIR, 'logs', 'perf.log');
const windowOpenPerf = new Map();

function appendPerfLog(entry) {
  try {
    fs.mkdirSync(path.dirname(PERF_LOG_FILE), { recursive: true });
    try {
      if (fs.statSync(PERF_LOG_FILE).size > 1024 * 1024) fs.truncateSync(PERF_LOG_FILE, 0);
    } catch (_) {}
    fs.appendFileSync(PERF_LOG_FILE, `${JSON.stringify(entry)}\n`, 'utf8');
  } catch (_) {}
}

function trackChildWindow(win, key, title, startedAt) {
  const wcId = win.webContents.id;
  const perf = { key, title, startedAt, shellMs: null, shownMs: null, contentMs: null };
  windowOpenPerf.set(wcId, perf);
  win.webContents.once('dom-ready', () => {
    perf.shellMs = Date.now() - startedAt;
    appendPerfLog({ ts: Date.now(), page: key, title, event: 'shell-ready', ms: perf.shellMs });
  });
  win.webContents.on('did-fail-load', (_event, code, desc, url) => {
    appendPerfLog({ ts: Date.now(), page: key, title, event: 'load-failed', code, desc, url: String(url || '') });
  });
  let shown = false;
  const show = () => {
    if (shown || win.isDestroyed()) return;
    shown = true;
    win.show();
    perf.shownMs = Date.now() - startedAt;
  };
  win.once('ready-to-show', show);
  const fallback = setTimeout(show, 900);
  win.once('closed', () => {
    clearTimeout(fallback);
    windowOpenPerf.delete(wcId);
  });
  return perf;
}

let mainWindow = null;
let backendProcess = null;
let spawnedBackend = false;
let saveBoundsTimer = null;
const childWindows = new Map();
// One-shot first-paint seeds for Block detail / final report windows. The main
// window hands over the already-loaded block snapshot so the child renders
// immediately, before any HTTP refresh completes; the child deletes the seed.
const windowSeeds = new Map();

function loadBounds() {
  try {
    const raw = JSON.parse(fs.readFileSync(WINDOW_STATE_FILE, 'utf8'));
    const display = screen.getPrimaryDisplay().workArea;
    const width = Math.max(900, Math.min(display.width, Number(raw.width) || 1280));
    const height = Math.max(560, Math.min(display.height, Number(raw.height) || 820));
    const x = Math.max(display.x, Math.min(display.x + display.width - width, Number.isFinite(Number(raw.x)) ? Number(raw.x) : Math.round(display.x + (display.width - width) / 2)));
    const y = Math.max(display.y, Math.min(display.y + display.height - height, Number.isFinite(Number(raw.y)) ? Number(raw.y) : Math.round(display.y + (display.height - height) / 2)));
    return { x, y, width, height };
  } catch (_) {
    const display = screen.getPrimaryDisplay().workArea;
    const width = Math.min(1280, display.width);
    const height = Math.min(820, display.height);
    return { x: Math.round(display.x + (display.width - width) / 2), y: Math.round(display.y + (display.height - height) / 2), width, height };
  }
}

function saveBounds() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    const bounds = mainWindow.getNormalBounds ? mainWindow.getNormalBounds() : mainWindow.getBounds();
    fs.writeFileSync(WINDOW_STATE_FILE, `${JSON.stringify(bounds, null, 2)}\n`, 'utf8');
  } catch (_) {}
}

function scheduleSaveBounds() {
  clearTimeout(saveBoundsTimer);
  saveBoundsTimer = setTimeout(saveBounds, 250);
}

async function backendHealthy() {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 800);
    const res = await fetch(`${LOCAL_URL}/api/health`, { signal: ctrl.signal });
    clearTimeout(timer);
    return res.ok;
  } catch (_) { return false; }
}

async function ensureBackend() {
  if (await backendHealthy()) return;
  const serverPath = path.join(INSTALL_ROOT, 'server', 'index.js');
  backendProcess = spawn(process.execPath, [serverPath], {
    cwd: INSTALL_ROOT,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      YAH_DATA_DIR: DATA_DIR,
      YAH_LOCAL_PORT: String(LOCAL_PORT),
    },
    stdio: 'ignore',
    windowsHide: true,
  });
  spawnedBackend = true;
  backendProcess.on('error', error => {
    appendPerfLog({ ts: Date.now(), page: 'main', event: 'backend-spawn-error', message: String(error?.message || error) });
  });
  for (let i = 0; i < 80; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 200));
    if (await backendHealthy()) return;
    if (backendProcess.exitCode !== null) break;
  }
  throw new Error('Local backend failed to start');
}

function createWindow() {
  const bounds = loadBounds();
  mainWindow = new BrowserWindow({
    ...bounds,
    minWidth: 900,
    minHeight: 560,
    title: 'YAH - Yet Another Harness',
    icon: path.join(__dirname, '..', 'assets', 'yah.ico'),
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    roundedCorners: false,
    thickFrame: true,
    hasShadow: false,
    show: false,
    resizable: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });
  mainWindow.loadURL(`${LOCAL_URL}/?shell=electron`);
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('resize', scheduleSaveBounds);
  mainWindow.on('move', scheduleSaveBounds);
  mainWindow.on('close', saveBounds);
  mainWindow.on('closed', () => {
    mainWindow = null;
    for (const win of childWindows.values()) {
      if (!win.isDestroyed()) win.close();
    }
    childWindows.clear();
    windowSeeds.clear();
  });
  mainWindow.webContents.on('context-menu', event => event.preventDefault());
  // Suppress the Windows/Linux native system menu on drag regions (frameless titlebar).
  mainWindow.on('system-context-menu', event => event.preventDefault());
  for (const eventName of ['move', 'resize', 'maximize', 'unmaximize', 'minimize', 'restore']) {
    mainWindow.on(eventName, () => {
      try { mainWindow?.webContents.send('window:activity'); } catch (_) {}
    });
  }
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    event.preventDefault();
    if (/^https?:/i.test(url)) shell.openExternal(url);
  });
}

function openChildWindow(key, query, options = {}) {
  const existing = childWindows.get(key);
  if (existing && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore();
    existing.show();
    existing.focus();
    return { ok: true, reused: true };
  }
  const startedAt = Date.now();
  const display = screen.getPrimaryDisplay().workArea;
  const width = Math.min((options.width || 920) + CHILD_SHADOW_PAD * 2, display.width);
  const height = Math.min((options.height || 640) + CHILD_SHADOW_PAD * 2, display.height);
  let x = Math.round(display.x + (display.width - width) / 2);
  let y = Math.round(display.y + (display.height - height) / 2);
  if (mainWindow && !mainWindow.isDestroyed()) {
    const mainBounds = mainWindow.getBounds();
    const offset = (childWindows.size % 5) * 26;
    x = mainBounds.x + Math.round((mainBounds.width - width) / 2) + offset;
    y = mainBounds.y + Math.round((mainBounds.height - height) / 2) + offset;
  }
  x = Math.max(display.x, Math.min(display.x + display.width - width, x));
  y = Math.max(display.y, Math.min(display.y + display.height - height, y));
  const win = new BrowserWindow({
    x, y, width, height,
    minWidth: Math.min((options.minWidth || 640) + CHILD_SHADOW_PAD * 2, width),
    minHeight: Math.min((options.minHeight || 460) + CHILD_SHADOW_PAD * 2, height),
    title: options.title || 'YAH',
    icon: path.join(__dirname, '..', 'assets', 'yah.ico'),
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    roundedCorners: false,
    thickFrame: true,
    hasShadow: false,
    show: false,
    resizable: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });
  childWindows.set(key, win);
  trackChildWindow(win, key, options.title || key, startedAt);
  const pageName = options.page || 'window.html';
  win.loadURL(`${LOCAL_URL}/${pageName}?${query}`);
  // Show as soon as the page's first paint (window chrome + skeleton) is
  // ready; a short fallback guarantees the window still appears if the event
  // is missed. Content always fills in asynchronously.
  win.on('closed', () => { if (childWindows.get(key) === win) childWindows.delete(key); });
  for (const eventName of ['resize', 'maximize', 'unmaximize', 'restore', 'enter-full-screen', 'leave-full-screen']) {
    win.on(eventName, () => {
      if (win.isDestroyed()) return;
      try { win.webContents.send('window:activity'); } catch (_) {}
    });
  }
  win.webContents.on('context-menu', event => event.preventDefault());
  win.on('system-context-menu', event => event.preventDefault());
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    event.preventDefault();
    if (/^https?:/i.test(url)) shell.openExternal(url);
  });
  return { ok: true, reused: false };
}

function openProviderWindow() {
  const existing = childWindows.get('provider');
  if (existing && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore();
    existing.show();
    existing.focus();
    return { ok: true, reused: true };
  }
  const startedAt = Date.now();
  const display = screen.getPrimaryDisplay().workArea;
  const width = Math.min(1100 + CHILD_SHADOW_PAD * 2, display.width);
  const height = Math.min(860 + CHILD_SHADOW_PAD * 2, display.height);
  let x = Math.round(display.x + (display.width - width) / 2);
  let y = Math.round(display.y + (display.height - height) / 2);
  if (mainWindow && !mainWindow.isDestroyed()) {
    const mainBounds = mainWindow.getBounds();
    x = mainBounds.x + Math.round((mainBounds.width - width) / 2);
    y = mainBounds.y + Math.round((mainBounds.height - height) / 2);
    x = Math.max(display.x, Math.min(display.x + display.width - width, x));
    y = Math.max(display.y, Math.min(display.y + display.height - height, y));
  }
  const win = new BrowserWindow({
    x,
    y,
    width,
    height,
    minWidth: Math.min(860 + CHILD_SHADOW_PAD * 2, width),
    minHeight: Math.min(620 + CHILD_SHADOW_PAD * 2, height),
    title: 'Provider',
    icon: path.join(__dirname, '..', 'assets', 'yah.ico'),
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    roundedCorners: false,
    thickFrame: true,
    hasShadow: false,
    show: false,
    resizable: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });
  childWindows.set('provider', win);
  trackChildWindow(win, 'provider', 'Provider', startedAt);
  win.loadURL(`${LOCAL_URL}/provider`);
  win.webContents.once('did-finish-load', () => {
    appendPerfLog({ ts: Date.now(), page: 'provider', title: 'Provider', event: 'content-ready', ms: Date.now() - startedAt });
  });
  win.on('closed', () => { if (childWindows.get('provider') === win) childWindows.delete('provider'); });
  for (const eventName of ['resize', 'maximize', 'unmaximize', 'restore', 'enter-full-screen', 'leave-full-screen']) {
    win.on(eventName, () => {
      if (win.isDestroyed()) return;
      try { win.webContents.send('window:activity'); } catch (_) {}
    });
  }
  win.webContents.on('context-menu', event => event.preventDefault());
  win.on('system-context-menu', event => event.preventDefault());
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (/^http:\/\/127\.0\.0\.1:/i.test(url)) return;
    event.preventDefault();
    if (/^https?:/i.test(url)) shell.openExternal(url);
  });
  return { ok: true, reused: false };
}

if (gotLock) {
  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    try {
      await ensureBackend();
    } catch (error) {
      dialog.showErrorBox('YAH', error.message || String(error));
      app.quit();
      return;
    }
    createWindow();

    ipcMain.on('window:content-ready', (event, payload) => {
      const perf = windowOpenPerf.get(event.sender.id);
      if (!perf) return;
      const first = !perf.contentMs;
      perf.contentMs = Date.now() - perf.startedAt;
      appendPerfLog({
        ts: Date.now(),
        page: perf.key,
        title: perf.title,
        event: first ? 'content-ready' : 'content-refresh',
        ms: perf.contentMs,
        shellMs: perf.shellMs,
        shownMs: perf.shownMs,
        totalMs: payload?.totalMs ?? null,
        marks: payload?.marks || null,
      });
    });
    ipcMain.on('window:perf-report', (event, payload) => {
      if (!payload || typeof payload !== 'object') return;
      const perf = windowOpenPerf.get(event.sender.id);
      const entry = {
        ts: Date.now(),
        page: payload.page || perf?.key || 'unknown',
        event: payload.event || 'page-report',
        ms: payload.event ? payload.ms : payload.totalMs,
        totalMs: payload.totalMs ?? null,
        marks: payload.marks || null,
        extra: payload.extra || null,
      };
      appendPerfLog(entry);
    });

    ipcMain.on('window:minimize', event => {
      const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
      win?.minimize();
    });
    ipcMain.on('window:maximize', event => {
      const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
      if (!win) return;
      if (win.isMaximized()) win.unmaximize();
      else win.maximize();
    });
    ipcMain.on('window:close', event => {
      const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
      win?.close();
    });
    ipcMain.handle('window:is-maximized', event => {
      const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
      return win?.isMaximized() ?? false;
    });
    ipcMain.handle('window:get-bounds', event => {
      const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
      if (!win || win.isDestroyed()) return null;
      const bounds = win.getBounds();
      return { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
    });
    ipcMain.on('window:move', (event, payload = {}) => {
      const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
      if (!win || win.isDestroyed() || win.isMaximized() || win.isFullScreen()) return;
      const x = Number(payload?.x);
      const y = Number(payload?.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      win.setPosition(Math.round(x), Math.round(y));
    });
    ipcMain.on('window:resize', (event, payload = {}) => {
      const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
      if (!win || win.isDestroyed() || win.isMaximized() || win.isFullScreen()) return;
      const rawWidth = Number(payload?.width);
      const rawHeight = Number(payload?.height);
      if (!Number.isFinite(rawWidth) || !Number.isFinite(rawHeight)) return;
      const bounds = win.getBounds();
      const display = screen.getDisplayMatching(bounds).workArea;
      const maxWidth = Math.max(900, display.x + display.width - bounds.x);
      const maxHeight = Math.max(560, display.y + display.height - bounds.y);
      const width = Math.min(maxWidth, Math.max(900, Math.round(rawWidth)));
      const height = Math.min(maxHeight, Math.max(560, Math.round(rawHeight)));
      win.setSize(width, height);
    });
    ipcMain.handle('app:version', () => app.getVersion());
    ipcMain.handle('window:capture-rect', async (event, payload = {}) => {
      const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
      if (!win || win.isDestroyed()) return null;
      const bounds = win.getContentBounds();
      const x = Math.max(0, Math.round(Number(payload?.x) || 0));
      const y = Math.max(0, Math.round(Number(payload?.y) || 0));
      const width = Math.min(bounds.width - x, Math.max(1, Math.round(Number(payload?.width) || 0)));
      const height = Math.min(bounds.height - y, Math.max(1, Math.round(Number(payload?.height) || 0)));
      if (width <= 1 || height <= 1) return null;
      try {
        const image = await event.sender.capturePage({ x, y, width, height });
        if (!image || image.isEmpty()) return null;
        return image.toDataURL();
      } catch (_) {
        return null;
      }
    });
    ipcMain.handle('dialog:pick-directories', async event => {
      const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
      const result = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'multiSelections'] });
      return result.canceled ? [] : result.filePaths;
    });
    ipcMain.handle('fs:is-directory', (_event, target) => {
      try { return fs.statSync(String(target || '')).isDirectory(); } catch (_) { return false; }
    });
    ipcMain.handle('worktree:open', async (_event, payload = {}) => {
      const blockId = String(payload?.blockId || '').trim();
      if (!blockId) return { ok: false, error: 'blockId is required' };
      try {
        const response = await fetch(`${LOCAL_URL}/api/blocks/${encodeURIComponent(blockId)}/worktree`);
        const data = await response.json().catch(() => null);
        if (!response.ok || !data?.path) return { ok: false, error: data?.error || 'worktree not found' };
        if (!fs.existsSync(data.path)) return { ok: false, error: 'worktree folder not found' };
        const error = await shell.openPath(data.path);
        return { ok: !error, path: data.path, branch: data.branch || '', worktreeId: data.worktreeId || '', error: error || '' };
      } catch (error) {
        return { ok: false, error: error?.message || String(error) };
      }
    });
    ipcMain.handle('worktree:open-path', async (_event, payload = {}) => {
      const target = String(payload?.path || '').trim();
      if (!target) return { ok: false, error: 'path is required' };
      try {
        if (!fs.existsSync(target)) return { ok: false, error: 'folder not found' };
        const error = await shell.openPath(target);
        return { ok: !error, path: target, error: error || '' };
      } catch (error) {
        return { ok: false, error: error?.message || String(error) };
      }
    });
    ipcMain.handle('window:open-agent-config', (_event, payload = {}) => {
      const requested = String(payload?.agentId || 'worker').trim() || 'worker';
      const role = /(?:^|\.)orch$/.test(requested) ? 'orch' : 'worker';
      const projectId = String(payload?.projectId || '').trim();
      const scope = projectId ? 'project' : 'system';
      const query = new URLSearchParams({ window: 'agent-config', agentId: role, scope, shell: 'electron' });
      if (projectId) query.set('projectId', projectId);
      // One reusable Agent window per project + role (plus one per System Agent
      // template role), so opening a specific Agent always selects that Agent.
      const key = projectId ? `agent-config:project:${projectId}:${role}` : `agent-config:system:${role}`;
      return openChildWindow(key, query.toString(), {
        title: scope === 'project' ? 'Agent' : 'System Agent',
        width: 1180,
        height: 700,
        minWidth: 860,
        minHeight: 560,
      });
    });
    ipcMain.handle('window:open-sandbox', (_event, payload = {}) => {
      const chainId = String(payload?.chainId || '').trim();
      if (!chainId) return { ok: false, error: 'chainId is required' };
      const conversationId = String(payload?.conversationId || '').trim();
      const projectId = String(payload?.projectId || '').trim();
      const query = `window=sandbox&chainId=${encodeURIComponent(chainId)}&conversationId=${encodeURIComponent(conversationId)}&projectId=${encodeURIComponent(projectId)}&shell=electron`;
      return openChildWindow(`sandbox:${chainId}`, query, { title: 'Sandbox', width: 720, height: 640, minWidth: 540, minHeight: 420 });
    });
    ipcMain.handle('window:take-seed', (_event, key) => {
      const id = String(key || '');
      const seed = windowSeeds.get(id) || null;
      windowSeeds.delete(id);
      return seed;
    });
    ipcMain.handle('window:open-block', (_event, payload = {}) => {
      const blockId = String(payload?.blockId || '').trim();
      if (!blockId) return { ok: false };
      const conversationId = String(payload?.conversationId || '').trim();
      const projectId = String(payload?.projectId || '').trim();
      const seedKey = `block:${blockId}`;
      if (payload?.seed && typeof payload.seed === 'object') windowSeeds.set(seedKey, payload.seed);
      const query = `window=block&blockId=${encodeURIComponent(blockId)}&conversationId=${encodeURIComponent(conversationId)}&projectId=${encodeURIComponent(projectId)}&shell=electron`;
      const result = openChildWindow(`block:${blockId}`, query, { title: 'Block', width: 940, height: 660, minWidth: 620, minHeight: 440 });
      if (result?.reused) windowSeeds.delete(seedKey);
      return result;
    });
    ipcMain.handle('window:open-report', (_event, payload = {}) => {
      const blockId = String(payload?.blockId || '').trim();
      if (!blockId) return { ok: false };
      const seedKey = `report:${blockId}`;
      if (payload?.seed && typeof payload.seed === 'object') windowSeeds.set(seedKey, payload.seed);
      const query = `window=report&blockId=${encodeURIComponent(blockId)}&shell=electron`;
      const result = openChildWindow(`report:${blockId}`, query, { title: 'Final Result', width: 860, height: 720, minWidth: 600, minHeight: 420 });
      if (result?.reused) windowSeeds.delete(seedKey);
      return result;
    });
    ipcMain.handle('window:open-compact', (_event, payload = {}) => {
      const blockId = String(payload?.blockId || '').trim();
      if (!blockId) return { ok: false };
      const conversationId = String(payload?.conversationId || '').trim();
      const projectId = String(payload?.projectId || '').trim();
      const query = `blockId=${encodeURIComponent(blockId)}&conversationId=${encodeURIComponent(conversationId)}&projectId=${encodeURIComponent(projectId)}&shell=electron`;
      return openChildWindow(`compact:${blockId}`, query, { title: 'Compact Node', page: 'compact.html', width: 1080, height: 720, minWidth: 760, minHeight: 520 });
    });
    ipcMain.handle('window:open-work-memory', (_event, payload = {}) => {
      const projectId = String(payload?.projectId || '').trim();
      if (!projectId) return { ok: false };
      const query = `window=work-memory&projectId=${encodeURIComponent(projectId)}&shell=electron`;
      return openChildWindow(`work-memory:${projectId}`, query, { title: 'Long-term Memory', width: 980, height: 680, minWidth: 720, minHeight: 480 });
    });
    ipcMain.handle('window:open-goal-board', (_event, payload = {}) => {
      const projectId = String(payload?.projectId || '').trim();
      if (!projectId) return { ok: false };
      const query = `window=goal-board&projectId=${encodeURIComponent(projectId)}&shell=electron`;
      return openChildWindow(`goal-board:${projectId}`, query, { title: 'Goal Board', width: 860, height: 760, minWidth: 620, minHeight: 480 });
    });
    ipcMain.handle('window:open-env', (_event, payload = {}) => {
      const projectId = String(payload?.projectId || '').trim();
      if (!projectId) return { ok: false };
      const query = `window=env&projectId=${encodeURIComponent(projectId)}&shell=electron`;
      return openChildWindow(`env:${projectId}`, query, { title: 'Environment Variables', width: 620, height: 360, minWidth: 520, minHeight: 300 });
    });
    ipcMain.handle('window:open-tools', () => openChildWindow('tools', 'window=tools&shell=electron', { title: 'Tools', width: 920, height: 750, minWidth: 680, minHeight: 510 }));
    ipcMain.handle('window:open-provider', () => openProviderWindow());
    ipcMain.handle('window:open-settings', () => openChildWindow('settings', 'window=settings&shell=electron', { title: 'Setting', width: 760, height: 700, minWidth: 560, minHeight: 460 }));

    app.on('activate', async () => {
      if (BrowserWindow.getAllWindows().length) return;
      try { await ensureBackend(); createWindow(); } catch (error) {
        appendPerfLog({ ts: Date.now(), page: 'main', event: 'activate-error', message: String(error?.message || error) });
      }
    });
  });

  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });

  app.on('window-all-closed', () => app.quit());
  app.on('will-quit', () => {
    if (spawnedBackend && backendProcess && backendProcess.exitCode === null) {
      try { backendProcess.kill(); } catch (_) {}
    }
  });
}
