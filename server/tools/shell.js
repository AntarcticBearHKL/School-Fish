'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');
const store = require('../store');
const shellConfig = require('../shell-config');
const githubAuth = require('../github-token');
const { MAX_OUTPUT, text, workspace, resolvePath, assertInside, truncate } = require('./common');
const { needsApproval } = require('./shell-approval');
const processGuard = require('./process-guard');

function writeTempScript(extension, body, bom = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yah-shell-'));
  const file = path.join(dir, `run.${extension}`);
  fs.writeFileSync(file, `${bom ? '\uFEFF' : ''}${body}`, 'utf8');
  return { dir, file };
}

function removeDir(dir) {
  if (!dir) return;
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
}

function commandEnvironment() {
  const env = { ...process.env };
  try {
    const { token } = githubAuth.resolveToken();
    if (token) {
      env.GITHUB_TOKEN = token;
      env.GH_TOKEN = token;
    }
  } catch (_) { /* settings/shell still work without a token */ }
  return env;
}

function normalizeLf(command) {
  return String(command ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function prepareInvocation(resolved, command, isWin) {
  if (resolved.mode === 'cmd') {
    const body = `@echo off\r\nchcp 65001>nul\r\n${String(command ?? '').replace(/\r?\n/g, '\r\n')}\r\n`;
    const temp = writeTempScript('cmd', body);
    return { temp, command: resolved.path, args: ['/d', '/c', temp.file] };
  }
  if (resolved.mode === 'powershell') {
    const temp = writeTempScript('ps1', `${normalizeLf(command)}\r\n`, true);
    return { temp, command: resolved.path, args: ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', temp.file] };
  }
  if (resolved.mode === 'posix') {
    const temp = writeTempScript('sh', `${normalizeLf(command)}\n`);
    return { temp, command: resolved.path, args: isWin ? ['-l', temp.file] : [temp.file] };
  }
  return { temp: null, command: resolved.path, args: ['-c', String(command ?? '')] };
}

function shellInvocation() {
  let settings = {};
  try { settings = store.loadSettings(); } catch (_) { settings = {}; }
  const resolved = shellConfig.resolveShell(settings);
  if (!resolved.ok) throw new Error(resolved.error);
  return resolved;
}

const shell = {
  name: 'shell',
  description: 'Run a shell command in the project workspace and return its stdout, stderr and exit code unchanged. Leftover processes are killed when the Block reaches any terminal state; when timeoutMs elapses, ask the user whether to continue waiting.',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string' },
      cwd: { type: 'string', description: 'Optional working directory, relative to the project directory' },
      timeoutMs: { type: 'integer', description: 'Milliseconds to wait before asking whether to continue (default 120000; 0 disables)' },
    },
    required: ['command'],
  },
  parallelSafe: false,
  requiresApproval(args, ctx = null) {
    const cmd = text(args.command);
    let cwd = '';
    try {
      cwd = args.cwd ? resolvePath(ctx, args.cwd) : workspace(ctx);
    } catch (_) { cwd = ''; }
    const roots = Array.isArray(ctx?.workspaceDirs)
      ? ctx.workspaceDirs.map(dir => String(dir || '').trim()).filter(Boolean)
      : (cwd ? [cwd] : []);
    return needsApproval(cmd, { workspaceDirs: roots, cwd: cwd || undefined });
  },
  timeoutMs: 0,
  timeoutFor(args = {}) {
    if (args.timeoutMs != null && args.timeoutMs !== '') {
      const value = Number(args.timeoutMs);
      return Number.isFinite(value) && value > 0 ? value : 0;
    }
    if (args.timeout != null && args.timeout !== '') {
      const value = Number(args.timeout);
      const ms = value > 0 && value < 1000 ? value * 1000 : value;
      return Number.isFinite(ms) && ms > 0 ? ms : 0;
    }
    return 120000;
  },
  async execute(args, ctx) {
    const cwd = args.cwd ? resolvePath(ctx, args.cwd) : workspace(ctx);
    assertInside(ctx, cwd);
    const command = String(args.command ?? '');
    const signal = ctx?.signal && typeof ctx.signal.addEventListener === 'function' ? ctx.signal : null;
    if (signal?.aborted) return 'command cancelled';
    const resolved = shellInvocation();
    const isWin = process.platform === 'win32';
    const invocation = prepareInvocation(resolved, command, isWin);
    return await new Promise((resolve, reject) => {
      const child = spawn(invocation.command, invocation.args, {
        cwd,
        env: commandEnvironment(),
        windowsHide: true,
      });
      const blockId = String(ctx?.blockId || '').trim();
      processGuard.trackProcess(blockId, child.pid, { kind: 'shell' });
      const releaseRoot = () => {
        if (blockId && child.pid) processGuard.forgetProcess(blockId, child.pid);
      };
      const snapshotChildren = () => {
        if (!blockId || !child.pid) { releaseRoot(); return; }
        processGuard.captureDescendants(blockId, child.pid)
          .catch(() => {})
          .finally(releaseRoot);
      };
      const killTree = () => {
        if (blockId && child.pid) {
          processGuard.killPidTree(child.pid);
          releaseRoot();
        } else {
          try { child.kill(); } catch (_) {}
        }
      };
      let output = '';
      let settled = false;
      let onAbort = null;
      const decoders = { out: new StringDecoder('utf8'), err: new StringDecoder('utf8') };
      const append = (chunk, stream) => {
        const piece = decoders[stream].write(chunk);
        if (!piece) return;
        output += piece;
        if (output.length > MAX_OUTPUT * 2) output = output.slice(0, MAX_OUTPUT * 2);
      };
      child.stdout.on('data', chunk => append(chunk, 'out'));
      child.stderr.on('data', chunk => append(chunk, 'err'));
      const cleanup = () => {
        if (signal && onAbort) {
          try { signal.removeEventListener('abort', onAbort); } catch (_) {}
          onAbort = null;
        }
        if (!invocation.temp) return;
        const dir = invocation.temp.dir;
        invocation.temp = null;
        removeDir(dir);
      };
      if (signal) {
        onAbort = () => {
          if (settled) return;
          settled = true;
          killTree();
          resolve(truncate(`command cancelled\n${output}`));
          cleanup();
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
      child.on('error', (error) => {
        if (settled) return;
        settled = true;
        releaseRoot();
        cleanup();
        reject(new Error(`Failed to start shell (${resolved.label} · ${resolved.path}): ${error.message}`));
      });
      child.on('close', (code) => {
        if (settled) { cleanup(); return; }
        settled = true;
        output += decoders.out.end() + decoders.err.end();
        snapshotChildren();
        resolve(truncate(`exit ${code}\n${output}`));
        cleanup();
      });
    });
  },
};

// Run a fixed project verification command inside a worktree (used by the
// MergeManager pipeline, not by the model). Resolves with exit code + output.
function runShellCommand(command, cwd, options = {}) {
  return new Promise(resolve => {
    const signal = options.signal && typeof options.signal.addEventListener === 'function' ? options.signal : null;
    if (signal?.aborted) {
      resolve({ ok: false, exitCode: -1, output: '', timedOut: false, aborted: true, durationMs: 0 });
      return;
    }
    let resolved;
    try { resolved = shellInvocation(); } catch (error) {
      resolve({ ok: false, exitCode: -1, output: String(error?.message || error), timedOut: false });
      return;
    }
    const timeout = Math.max(1000, Math.min(600000, Number(options.timeoutMs) || 120000));
    const isWin = process.platform === 'win32';
    let invocation;
    try { invocation = prepareInvocation(resolved, String(command ?? ''), isWin); }
    catch (error) {
      resolve({ ok: false, exitCode: -1, output: String(error?.message || error), timedOut: false });
      return;
    }
    const startedAt = Date.now();
    let child;
    try {
      child = spawn(invocation.command, invocation.args, { cwd, env: commandEnvironment(), windowsHide: true });
    } catch (error) {
      removeDir(invocation.temp?.dir);
      resolve({ ok: false, exitCode: -1, output: String(error?.message || error), timedOut: false });
      return;
    }
    let output = '';
    let settled = false;
    let timer = null;
    let onAbort = null;
    const decoders = { out: new StringDecoder('utf8'), err: new StringDecoder('utf8') };
    const append = (chunk, stream) => {
      const piece = decoders[stream].write(chunk);
      if (!piece) return;
      output += piece;
      if (output.length > MAX_OUTPUT * 2) output = output.slice(0, MAX_OUTPUT * 2);
    };
    child.stdout.on('data', chunk => append(chunk, 'out'));
    child.stderr.on('data', chunk => append(chunk, 'err'));
    const cleanup = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      if (signal && onAbort) {
        try { signal.removeEventListener('abort', onAbort); } catch (_) {}
        onAbort = null;
      }
      if (invocation.temp) {
        const dir = invocation.temp.dir;
        invocation.temp = null;
        removeDir(dir);
      }
    };
    if (signal) {
      onAbort = () => {
        if (settled) return;
        settled = true;
        try { child.kill(); } catch (_) {}
        const result = { ok: false, exitCode: -1, output: truncate(output), timedOut: false, aborted: true, durationMs: Date.now() - startedAt };
        cleanup();
        resolve(result);
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch (_) {}
      cleanup();
      resolve({ ok: false, exitCode: -1, output: truncate(output), timedOut: true, durationMs: Date.now() - startedAt });
    }, timeout);
    child.on('error', error => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ ok: false, exitCode: -1, output: `${String(error?.message || error)}\n${output}`.trim(), timedOut: false, durationMs: Date.now() - startedAt });
    });
    child.on('close', code => {
      if (settled) { cleanup(); return; }
      settled = true;
      output += decoders.out.end() + decoders.err.end();
      cleanup();
      resolve({ ok: code === 0, exitCode: Number.isInteger(code) ? code : -1, output: truncate(output), timedOut: false, durationMs: Date.now() - startedAt });
    });
  });
}

module.exports = { shell, runShellCommand };
