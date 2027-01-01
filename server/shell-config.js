'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// Too Many Fish for Windows ships its own official Git Bash under vendor/git-bash and
// never reads the system Git / Shell configuration. The settings window only
// reports this bundled runtime and checks whether a newer official release is
// available on GitHub.
const INSTALL_ROOT = path.resolve(__dirname, '..');
const BUNDLED_GIT_ROOT = path.join(INSTALL_ROOT, 'vendor', 'git-bash');
const GITHUB_RELEASES_URL = 'https://api.github.com/repos/git-for-windows/git/releases?per_page=30';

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

function bundledGitRoot() {
  return BUNDLED_GIT_ROOT;
}

function bundledGitBashPath() {
  if (cachedGitBash && fileExists(cachedGitBash)) return cachedGitBash;
  const candidates = [
    path.join(BUNDLED_GIT_ROOT, 'bin', 'bash.exe'),
    path.join(BUNDLED_GIT_ROOT, 'usr', 'bin', 'bash.exe'),
  ];
  cachedGitBash = candidates.find(fileExists) || '';
  return cachedGitBash;
}

function findGitBash() {
  return bundledGitBashPath();
}

function bundledGitExePath() {
  const candidates = [
    path.join(BUNDLED_GIT_ROOT, 'cmd', 'git.exe'),
    path.join(BUNDLED_GIT_ROOT, 'mingw64', 'bin', 'git.exe'),
    path.join(BUNDLED_GIT_ROOT, 'ucrt64', 'bin', 'git.exe'),
  ];
  return candidates.find(fileExists) || '';
}

function normalizeDisplayVersion(raw) {
  return String(raw || '')
    .trim()
    .replace(/^git version\s+/i, '')
    .replace(/^v/i, '')
    .replace(/\.(rc\d+)(?=\.|$)/i, '-$1');
}

function readGitBashVersion() {
  const exe = bundledGitExePath();
  if (!exe) return '';
  try {
    const result = spawnSync(exe, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    const text = String(result.stdout || result.stderr || '').trim();
    const match = text.match(/git version\s+([^\s]+)/i);
    return match ? normalizeDisplayVersion(match[1]) : '';
  } catch (_) {
    return '';
  }
}

function gitBashStatus() {
  const platform = process.platform;
  const root = BUNDLED_GIT_ROOT;
  if (platform !== 'win32') {
    return {
      ok: false,
      bundled: true,
      platform,
      root,
      path: '',
      version: '',
      error: 'Bundled Git Bash is only used on Windows',
    };
  }
  const exe = bundledGitBashPath();
  if (!exe) {
    return {
      ok: false,
      bundled: true,
      platform,
      root,
      path: '',
      version: '',
      error: `Bundled Git Bash not found: ${root}`,
    };
  }
  const version = readGitBashVersion();
  return {
    ok: true,
    bundled: true,
    platform,
    root,
    path: exe,
    version,
    error: '',
  };
}

// Compare Git for Windows release versions like "2.98.0-rc1.windows.1" or
// "2.56.1.windows.2" using [major, minor, patch, stage, rc, windowsBuild].
function parseGitBashVersion(value) {
  const text = normalizeDisplayVersion(value);
  const match = text.match(/^(\d+)\.(\d+)\.(\d+)(?:[.-]rc(\d+))?(?:[.-]windows[.-]?(\d+))?/i);
  if (!match) return null;
  const rc = match[4] != null ? Number(match[4]) : 0;
  return [
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
    match[4] != null ? 0 : 1,
    rc,
    match[5] != null ? Number(match[5]) : 0,
  ];
}

function compareVersions(left, right) {
  if (!left || !right) return 0;
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    const a = Number(left[i]) || 0;
    const b = Number(right[i]) || 0;
    if (a !== b) return a < b ? -1 : 1;
  }
  return 0;
}

async function checkGitBashLatest(options = {}) {
  const current = gitBashStatus();
  const headers = {
    'User-Agent': 'TMF-Harness',
    'Accept': 'application/vnd.github+json',
  };
  const token = String(options.token || '').trim();
  if (token) headers.Authorization = `Bearer ${token}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const res = await fetch(GITHUB_RELEASES_URL, { headers, signal: controller.signal });
    if (!res.ok) throw new Error(`GitHub API ${res.status}`);
    const releases = await res.json();
    const candidates = (Array.isArray(releases) ? releases : [])
      .filter(release => release && !release.draft)
      .map(release => {
        const tag = String(release.tag_name || '').trim();
        const version = normalizeDisplayVersion(tag);
        const parsed = parseGitBashVersion(version);
        const hasPortable = Array.isArray(release.assets)
          && release.assets.some(asset => /^PortableGit-.*-64-bit\.7z\.exe$/i.test(String(asset?.name || '')));
        return {
          tag,
          version,
          parsed,
          hasPortable,
          prerelease: !!release.prerelease,
          publishedAt: String(release.published_at || ''),
          url: String(release.html_url || ''),
        };
      })
      .filter(item => item.parsed && item.hasPortable);
    if (!candidates.length) throw new Error('Official Git Bash release package not found');
    candidates.sort((a, b) => compareVersions(b.parsed, a.parsed));
    const latest = candidates[0];
    const currentParsed = parseGitBashVersion(current.version);
    const comparison = currentParsed ? compareVersions(currentParsed, latest.parsed) : -1;
    return {
      ok: true,
      checkedAt: Date.now(),
      current: {
        ok: current.ok,
        version: current.version,
        path: current.path,
        root: current.root,
        error: current.error || '',
      },
      latest: {
        tag: latest.tag,
        version: latest.version,
        prerelease: latest.prerelease,
        publishedAt: latest.publishedAt,
        url: latest.url,
      },
      isLatest: current.ok && comparison >= 0,
      updateAvailable: comparison < 0,
      aheadOfLatest: current.ok && comparison > 0,
    };
  } catch (error) {
    const message = error?.name === 'AbortError'
      ? 'Update check timed out; please try again later'
      : String(error?.message || error || 'Update check failed');
    return {
      ok: false,
      checkedAt: Date.now(),
      error: message,
      current: {
        ok: current.ok,
        version: current.version,
        path: current.path,
        root: current.root,
        error: current.error || '',
      },
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolve the fixed shell runtime. On Windows this is always the bundled
 * official Git Bash; on Linux it remains bash/sh. Settings can no longer pick
 * a shell type or custom executable.
 * Modes: posix (temp .sh file), sh (inline `sh -c` for fallback).
 */
function resolveShell() {
  const isWin = process.platform === 'win32';
  if (isWin) {
    const exe = bundledGitBashPath();
    if (!exe) {
      return {
        ok: false,
        type: 'git-bash',
        error: `Bundled Git Bash not found: please restore ${BUNDLED_GIT_ROOT}`,
      };
    }
    return { ok: true, type: 'git-bash', mode: 'posix', path: exe, label: 'Git Bash', bundled: true };
  }
  for (const candidate of ['/bin/bash', '/usr/bin/bash', '/bin/sh']) {
    if (fileExists(candidate)) {
      return {
        ok: true,
        type: 'bash',
        mode: 'posix',
        path: candidate,
        label: candidate === '/bin/sh' ? 'sh' : 'bash',
        bundled: false,
      };
    }
  }
  return { ok: true, type: 'sh', mode: 'sh', path: process.env.SHELL || '/bin/sh', label: 'sh', bundled: false };
}

function describeShell() {
  try {
    const resolved = resolveShell();
    if (!resolved.ok) return { ok: false, type: resolved.type, error: resolved.error };
    return { ok: true, type: resolved.type, mode: resolved.mode, path: resolved.path, label: resolved.label, bundled: !!resolved.bundled };
  } catch (error) {
    return { ok: false, error: String(error?.message || error) };
  }
}

module.exports = {
  SHELL_TYPES,
  DEFAULT_SHELL_TYPE,
  BUNDLED_GIT_ROOT,
  normalizeShellType,
  bundledGitRoot,
  findGitBash,
  resolveShell,
  describeShell,
  gitBashStatus,
  parseGitBashVersion,
  compareVersions,
  checkGitBashLatest,
};
