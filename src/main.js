'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, screen, shell } = require('electron');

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
  backendProcess.on('error', error => console.error('backend spawn failed', error));
  for (let i = 0; i < 80; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 200));
    if (await backendHealthy()) return;
    if (backendProcess.exitCode !== null) break;
  }
  throw new Error('本地后端没有启动成功');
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
  const pageName = options.page || 'window.html';
  win.loadURL(`${LOCAL_URL}/${pageName}?${query}`);
  // Open the window immediately; renderers paint a skeleton right away and
  // fill real content asynchronously (never gate window display on content).
  win.show();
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
  win.loadURL(`${LOCAL_URL}/provider`);
  win.show();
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
    ipcMain.handle('app:version', () => app.getVersion());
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
      const agentId = String(payload?.agentId || 'worker').trim() || 'worker';
      const query = `window=agent-config&agentId=${encodeURIComponent(agentId)}&shell=electron`;
      return openChildWindow('agent-config', query, { title: 'Agent', width: 1180, height: 700, minWidth: 860, minHeight: 560 });
    });
    ipcMain.handle('window:open-merge-manager', (_event, payload = {}) => {
      const projectId = String(payload?.projectId || '').trim();
      if (!projectId) return { ok: false };
      const query = `projectId=${encodeURIComponent(projectId)}&shell=electron`;
      return openChildWindow(`merge-manager:${projectId}`, query, {
        title: 'MergeManager', page: 'merge-manager.html', width: 1240, height: 790, minWidth: 980, minHeight: 620,
      });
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
      const result = openChildWindow(`report:${blockId}`, query, { title: '最终结果', width: 860, height: 720, minWidth: 600, minHeight: 420 });
      if (result?.reused) windowSeeds.delete(seedKey);
      return result;
    });
    ipcMain.handle('window:open-compact', (_event, payload = {}) => {
      const blockId = String(payload?.blockId || '').trim();
      if (!blockId) return { ok: false };
      const conversationId = String(payload?.conversationId || '').trim();
      const projectId = String(payload?.projectId || '').trim();
      const query = `blockId=${encodeURIComponent(blockId)}&conversationId=${encodeURIComponent(conversationId)}&projectId=${encodeURIComponent(projectId)}&shell=electron`;
      return openChildWindow(`compact:${blockId}`, query, { title: '压缩节点', page: 'compact.html', width: 1080, height: 720, minWidth: 760, minHeight: 520 });
    });
    ipcMain.handle('window:open-folded', (_event, payload = {}) => {
      const conversationId = String(payload?.conversationId || '').trim();
      const blockIds = Array.isArray(payload?.blockIds) ? payload.blockIds.map(String).filter(Boolean) : [];
      if (!conversationId || !blockIds.length) return { ok: false };
      const unitId = String(payload?.unitId || '');
      const query = `conversationId=${encodeURIComponent(conversationId)}&blockIds=${encodeURIComponent(blockIds.join(','))}&shell=electron`;
      return openChildWindow(`folded:${conversationId}:${unitId || blockIds[0]}`, query, { title: '折叠节点', page: 'folded.html', width: 640, height: 720, minWidth: 420, minHeight: 360 });
    });
    ipcMain.handle('window:open-memory', (_event, payload = {}) => {
      const projectId = String(payload?.projectId || '').trim();
      if (!projectId) return { ok: false };
      const query = `window=memory&projectId=${encodeURIComponent(projectId)}&shell=electron`;
      return openChildWindow(`memory:${projectId}`, query, { title: '短期记忆', width: 860, height: 620, minWidth: 600, minHeight: 420 });
    });
    ipcMain.handle('window:open-work-memory', (_event, payload = {}) => {
      const projectId = String(payload?.projectId || '').trim();
      if (!projectId) return { ok: false };
      const query = `window=work-memory&projectId=${encodeURIComponent(projectId)}&shell=electron`;
      return openChildWindow(`work-memory:${projectId}`, query, { title: '工作检索与记忆', width: 980, height: 680, minWidth: 720, minHeight: 480 });
    });
    ipcMain.handle('window:open-env', (_event, payload = {}) => {
      const projectId = String(payload?.projectId || '').trim();
      if (!projectId) return { ok: false };
      const query = `window=env&projectId=${encodeURIComponent(projectId)}&shell=electron`;
      return openChildWindow(`env:${projectId}`, query, { title: '环境变量', width: 620, height: 360, minWidth: 520, minHeight: 300 });
    });
    ipcMain.handle('window:open-tools', () => openChildWindow('tools', 'window=tools&shell=electron', { title: '工具', width: 920, height: 750, minWidth: 680, minHeight: 510 }));
    ipcMain.handle('window:open-provider', () => openProviderWindow());
    ipcMain.handle('window:open-settings', () => openChildWindow('settings', 'window=settings&shell=electron', { title: 'Setting', width: 760, height: 700, minWidth: 560, minHeight: 460 }));

    app.on('activate', async () => {
      if (BrowserWindow.getAllWindows().length) return;
      try { await ensureBackend(); createWindow(); } catch (error) { console.error(error); }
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
