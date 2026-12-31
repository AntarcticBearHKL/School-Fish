'use strict';

// Tracks OS processes started by a Block's tool calls. When the Block reaches
// any terminal state (done, error, cancelled, paused or deleted), every tracked
// process tree is killed and registered cleanup hooks run. Background services
// started with background_start/adopt are deliberately NOT tracked here.
const { spawnSync, execFile } = require('node:child_process');

const IS_WIN = process.platform === 'win32';
const processes = new Map(); // blockId -> Map(key -> { pid, kind, at })
const cleanups = new Map(); // blockId -> Map(key -> async fn)
let asyncTableCache = new Map();
let asyncTableCachedAt = 0;
let asyncTablePromise = null;

function validPid(value) {
  const pid = Number(value);
  return Number.isInteger(pid) && pid > 0 ? pid : 0;
}

function processTable() {
  const table = new Map(); // pid -> ppid
  try {
    if (IS_WIN) {
      const script = "$ProgressPreference='SilentlyContinue'; Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId),$($_.ParentProcessId)\" }";
      const result = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 8000,
      });
      for (const line of String(result.stdout || '').split(/\r?\n/)) {
        const match = line.trim().match(/^(\d+),(\d+)$/);
        if (match) table.set(Number(match[1]), Number(match[2]));
      }
    } else {
      const result = spawnSync('ps', ['-eo', 'pid=,ppid='], { encoding: 'utf8', timeout: 4000 });
      for (const line of String(result.stdout || '').split(/\r?\n/)) {
        const match = line.trim().match(/^(\d+)\s+(\d+)$/);
        if (match) table.set(Number(match[1]), Number(match[2]));
      }
    }
  } catch (_) {
    /* best effort */
  }
  return table;
}

// Non-blocking process table lookup for normal shell completion. The old
// spawnSync PowerShell query ran on the Node event loop for every finished
// shell command, freezing SSE and workspace-switch API requests while several
// agents worked in parallel. Coalesce concurrent scans and cache briefly.
function fetchProcessTableAsync() {
  return new Promise(resolve => {
    const table = new Map();
    const done = stdout => {
      for (const line of String(stdout || '').split(/\r?\n/)) {
        const match = line.trim().match(IS_WIN ? /^(\d+),(\d+)$/ : /^(\d+)\s+(\d+)$/);
        if (match) table.set(Number(match[1]), Number(match[2]));
      }
      resolve(table);
    };
    try {
      if (IS_WIN) {
        const script = "$ProgressPreference='SilentlyContinue'; Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId),$($_.ParentProcessId)\" }";
        execFile('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
          encoding: 'utf8',
          windowsHide: true,
          timeout: 8000,
          maxBuffer: 4 * 1024 * 1024,
        }, (error, stdout) => done(error ? '' : stdout));
      } else {
        execFile('ps', ['-eo', 'pid=,ppid='], { encoding: 'utf8', timeout: 4000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => done(error ? '' : stdout));
      }
    } catch (_) {
      resolve(table);
    }
  });
}

async function processTableAsync() {
  const now = Date.now();
  if (asyncTableCachedAt && now - asyncTableCachedAt < 500 && asyncTableCache.size) return asyncTableCache;
  if (!asyncTablePromise) {
    asyncTablePromise = fetchProcessTableAsync()
      .then(table => {
        asyncTableCache = table;
        asyncTableCachedAt = Date.now();
        return table;
      })
      .finally(() => { asyncTablePromise = null; });
  }
  return asyncTablePromise;
}

function descendantsOf(rootPid, table) {
  const root = validPid(rootPid);
  if (!root || !table || !table.size) return [];
  const children = new Map();
  for (const [pid, ppid] of table) {
    if (!children.has(ppid)) children.set(ppid, []);
    children.get(ppid).push(pid);
  }
  const out = [];
  const seen = new Set([root]);
  const queue = [root];
  for (let i = 0; i < queue.length; i += 1) {
    for (const pid of children.get(queue[i]) || []) {
      if (seen.has(pid)) continue;
      seen.add(pid);
      out.push(pid);
      queue.push(pid);
    }
  }
  return out;
}

function trackProcess(blockId, pid, meta = {}) {
  const block = String(blockId || '').trim();
  const id = validPid(pid);
  if (!block || !id) return '';
  const key = meta.key ? String(meta.key) : `pid:${id}`;
  let map = processes.get(block);
  if (!map) {
    map = new Map();
    processes.set(block, map);
  }
  if (!map.has(key)) map.set(key, { pid: id, kind: String(meta.kind || ''), at: Date.now() });
  return key;
}

function forgetProcess(blockId, pid) {
  const block = String(blockId || '').trim();
  const id = validPid(pid);
  const map = processes.get(block);
  if (!map || !id) return;
  for (const [key, entry] of [...map.entries()]) {
    if (entry.pid === id) map.delete(key);
  }
  if (!map.size) processes.delete(block);
}

function registerCleanup(blockId, key, fn) {
  const block = String(blockId || '').trim();
  if (!block || typeof fn !== 'function') return;
  let map = cleanups.get(block);
  if (!map) {
    map = new Map();
    cleanups.set(block, map);
  }
  map.set(String(key || 'cleanup'), fn);
}

async function captureDescendants(blockId, rootPid) {
  const block = String(blockId || '').trim();
  const root = validPid(rootPid);
  if (!block || !root) return [];
  const descendants = descendantsOf(root, await processTableAsync());
  for (const pid of descendants) trackProcess(block, pid, { kind: 'shell-child' });
  return descendants;
}

function killPidTree(pid) {
  const id = validPid(pid);
  if (!id) return false;
  if (IS_WIN) {
    try {
      const result = spawnSync('taskkill', ['/PID', String(id), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 6000,
      });
      return result.status === 0;
    } catch (_) {
      return false;
    }
  }
  try {
    const table = processTable();
    const descendants = descendantsOf(id, table).reverse();
    for (const pid of descendants) {
      try { process.kill(pid, 'SIGKILL'); } catch (_) {}
    }
    process.kill(id, 'SIGKILL');
    return true;
  } catch (_) {
    return false;
  }
}

// When a shell-started process is adopted as a background service, remove it
// (and its current descendants) from Block cleanup tracking so it stays alive.
function releaseProcessTree(pid) {
  const root = validPid(pid);
  if (!root) return 0;
  const pids = new Set([root, ...descendantsOf(root, processTable())]);
  let removed = 0;
  for (const map of processes.values()) {
    for (const [key, entry] of [...map.entries()]) {
      if (pids.has(entry.pid)) {
        map.delete(key);
        removed += 1;
      }
    }
  }
  return removed;
}

async function cleanupBlock(blockId) {
  const block = String(blockId || '').trim();
  if (!block) return;
  // Kill tracked process trees synchronously first so nothing survives even if
  // a cleanup hook (Chrome over CDP) needs a moment.
  const tracked = processes.get(block);
  processes.delete(block);
  if (tracked) {
    for (const entry of tracked.values()) {
      try { killPidTree(entry.pid); } catch (_) {}
    }
  }
  const hooks = cleanups.get(block);
  cleanups.delete(block);
  if (!hooks) return;
  for (const fn of hooks.values()) {
    try { await fn(); } catch (_) {}
  }
}

module.exports = {
  trackProcess,
  forgetProcess,
  registerCleanup,
  captureDescendants,
  killPidTree,
  releaseProcessTree,
  cleanupBlock,
};
