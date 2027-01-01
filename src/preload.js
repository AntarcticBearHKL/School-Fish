'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('yah', {
  minimize: () => ipcRenderer.send('window:minimize'),
  maximize: () => ipcRenderer.send('window:maximize'),
  close: () => ipcRenderer.send('window:close'),
  isMaximized: () => ipcRenderer.invoke('window:is-maximized'),
  getWindowBounds: () => ipcRenderer.invoke('window:get-bounds'),
  captureRect: (rect) => ipcRenderer.invoke('window:capture-rect', rect || {}),
  moveWindow: (x, y) => ipcRenderer.send('window:move', { x, y }),
  resizeWindow: (width, height) => ipcRenderer.send('window:resize', { width, height }),
  version: () => ipcRenderer.invoke('app:version'),
  pickDirectories: () => ipcRenderer.invoke('dialog:pick-directories'),
  isDirectory: (target) => ipcRenderer.invoke('fs:is-directory', target),
  openWorktreeFolder: (payload) => ipcRenderer.invoke('worktree:open', payload),
  openWorktreePath: (payload) => ipcRenderer.invoke('worktree:open-path', payload),
  openAgentConfigWindow: (payload) => ipcRenderer.invoke('window:open-agent-config', payload),
  openSandboxWindow: (payload) => ipcRenderer.invoke('window:open-sandbox', payload),
  getWindowSeed: (key) => ipcRenderer.invoke('window:take-seed', key),
  contentReady: (payload) => ipcRenderer.send('window:content-ready', payload || null),
  perfReport: (payload) => ipcRenderer.send('window:perf-report', payload || null),
  openBlockWindow: (payload) => ipcRenderer.invoke('window:open-block', payload),
  openReportWindow: (payload) => ipcRenderer.invoke('window:open-report', payload),
  openCompactWindow: (payload) => ipcRenderer.invoke('window:open-compact', payload),
  openWorkMemoryWindow: (payload) => ipcRenderer.invoke('window:open-work-memory', payload),
  openGoalBoardWindow: (payload) => ipcRenderer.invoke('window:open-goal-board', payload),
  openEnvWindow: (payload) => ipcRenderer.invoke('window:open-env', payload),
  openToolsWindow: () => ipcRenderer.invoke('window:open-tools'),
  openProviderWindow: () => ipcRenderer.invoke('window:open-provider'),
  openSettingsWindow: () => ipcRenderer.invoke('window:open-settings'),
  onWindowActivity: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = () => callback();
    ipcRenderer.on('window:activity', listener);
    return () => ipcRenderer.removeListener('window:activity', listener);
  },
  platform: process.platform,
});
