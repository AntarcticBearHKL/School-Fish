'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SHELL_TYPES = ['git-bash', 'cmd', 'powershell', 'custom'];
const DEFAULT_SHELL_TYPE = 'git-bash';

function normalizeShellType(value) {
  const type = String(value || '').trim().toLowerCase();
  return SHELL_TYPES.includes(type) ? type : DEFAULT_SHELL_TYPE;
}

function fileExists(target) {
  try { return fs.statSync(target).isFile(); } catch (_) { return false; }
}

let cachedGitBash = '';

function gitBashCandidates() {
  const out = [];
  const seen = new Set();
  const add = value => {
    const text = String(value || '').trim();
    if (!text) return;
    const resolved = path.resolve(text);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    out.push(resolved);
  };
  const env = process.env;
  for (const key of ['ProgramW6432', 'ProgramFiles', 'ProgramFiles(x86)']) {
    if (!env[key]) continue;
    add(path.join(env[key], 'Git', 'bin', 'bash.exe'));
    add(path.join(env[key], 'Git', 'usr', 'bin', 'bash.exe'));
  }
  if (env.LOCALAPPDATA) {
    add(path.join(env.LOCALAPPDATA, 'Programs', 'Git', 'bin', 'bash.exe'));
    add(path.join(env.LOCALAPPDATA, 'Programs', 'Git', 'usr', 'bin', 'bash.exe'));
  }
  // Derive the Git root from `where git` so custom install roots work too.
  try {
    const result = spawnSync('where.exe', ['git'], { encoding: 'utf8', windowsHide: true, timeout: 3000 });
    for (const line of String(result.stdout || '').split(/\r?\n/)) {
      const git = line.trim();
      if (!git) continue;
      const root = path.resolve(path.dirname(git), '..');
      add(path.join(root, 'bin', 'bash.exe'));
      add(path.join(root, 'usr', 'bin', 'bash.exe'));
      const parent = path.resolve(path.dirname(root), '..');
      add(path.join(parent, 'bin', 'bash.exe'));
    }
  } catch (_) {}
  return out;
}

function findGitBash() {
  if (cachedGitBash && fileExists(cachedGitBash)) return cachedGitBash;
  cachedGitBash = gitBashCandidates().find(fileExists) || '';
  return cachedGitBash;
}

/**
 * Resolve the configured shell into a concrete executable and execution mode.
 * Modes: posix (temp .sh file), cmd (temp .cmd file), powershell (temp .ps1
 * file), sh (inline `sh -c` for fallback).
 */
function resolveShell(settings = {}) {
  const type = normalizeShellType(settings.shellType);
  const customPath = String(settings.shellPath || '').trim();
  const isWin = process.platform === 'win32';

  if (isWin) {
    if (type === 'cmd') {
      return { ok: true, type, mode: 'cmd', path: customPath || process.env.ComSpec || 'cmd.exe', label: 'cmd.exe' };
    }
    if (type === 'powershell') {
      return { ok: true, type, mode: 'powershell', path: customPath || 'powershell.exe', label: 'PowerShell' };
    }
    const exe = customPath || (type === 'git-bash' ? findGitBash() : '');
    if (!exe) {
      return {
        ok: false,
        type,
        error: type === 'custom'
          ? '自定义 Shell 需要填写可执行文件路径（例如 bash.exe）'
          : '未找到 Git Bash：请安装 Git for Windows，或在 Setting → 命令行 中填写 bash.exe 路径',
      };
    }
    if (path.isAbsolute(exe) && !fileExists(exe)) {
      return { ok: false, type, error: `Shell 可执行文件不存在：${exe}` };
    }
    return { ok: true, type, mode: 'posix', path: exe, label: type === 'custom' ? '自定义 Shell' : 'Git Bash' };
  }

  if (type === 'custom' && customPath) {
    if (path.isAbsolute(customPath) && !fileExists(customPath)) {
      return { ok: false, type, error: `Shell 可执行文件不存在：${customPath}` };
    }
    return { ok: true, type, mode: 'posix', path: customPath, label: '自定义 Shell' };
  }
  for (const candidate of ['/bin/bash', '/usr/bin/bash', '/bin/sh']) {
    if (fileExists(candidate)) {
      return { ok: true, type, mode: 'posix', path: candidate, label: candidate === '/bin/sh' ? 'sh' : 'bash' };
    }
  }
  return { ok: true, type, mode: 'sh', path: process.env.SHELL || '/bin/sh', label: 'sh' };
}

function describeShell(settings = {}) {
  try {
    const resolved = resolveShell(settings);
    if (!resolved.ok) return { ok: false, type: resolved.type, error: resolved.error };
    return { ok: true, type: resolved.type, mode: resolved.mode, path: resolved.path, label: resolved.label };
  } catch (error) {
    return { ok: false, error: String(error?.message || error) };
  }
}

module.exports = {
  SHELL_TYPES,
  DEFAULT_SHELL_TYPE,
  normalizeShellType,
  findGitBash,
  resolveShell,
  describeShell,
};
