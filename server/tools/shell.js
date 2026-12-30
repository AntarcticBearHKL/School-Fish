'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');
const store = require('../store');
const shellConfig = require('../shell-config');
const githubAuth = require('../github-token');
const { MAX_OUTPUT, workspace, resolvePath, assertInside, truncate } = require('./common');
const { needsApproval } = require('./shell-approval');
const processGuard = require('./process-guard');
const sandbox = require('../sandbox');

function writeTempScript(extension, body, bom = false) {
  let root = '';
  try { root = sandbox.scratchRoot(); } catch (_) { root = ''; }
  const dir = fs.mkdtempSync(path.join(root || os.tmpdir(), 'yah-shell-'));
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

function shellCommands(args = {}) {
  const raw = args && args.commands !== undefined ? args.commands : args?.command;
  if (Array.isArray(raw)) return raw.map(value => String(value ?? ''));
  if (typeof raw === 'string') return [raw];
  return [];
}

async function runOneShellCommand(command, { cwd, resolved, isWin, signal, blockId, ctx }) {
  if (signal?.aborted) return 'command cancelled';
  let invocation;
  try {
    invocation = prepareInvocation(resolved, command, isWin);
  } catch (error) {
    throw error;
  }
  let child;
  try {
    // Every model-issued shell command runs inside the chain sandbox; fail
    // closed if the sandbox helper / UAC authorization is unavailable.
    child = await sandbox.spawn(invocation.command, invocation.args, {
      ctx,
      blockId,
      cwd,
      env: commandEnvironment(),
      windowsHide: true,
      stdio: 'pipe',
      kind: 'shell',
    });
  } catch (error) {
    removeDir(invocation.temp?.dir);
    throw new Error(`Failed to start shell (${resolved.label} · ${resolved.path}) in sandbox: ${error.message}`);
  }
  return new Promise((resolve, reject) => {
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
}

function cancelledBatch(commands) {
  const list = commands.length ? commands : [''];
  const subResults = list.map(command => ({ command, ok: true, output: 'command cancelled', durationMs: 0 }));
  const text = subResults.map((result, index) => `[${index + 1}/${subResults.length}] ${result.command}\n${result.output}`).join('\n\n');
  return { __yahShellBatch: true, text: truncate(text), subResults, durationMs: 0 };
}

const shell = {
  name: 'shell',
  description: 'Execute one or more shell commands in parallel in the project workspace and return each command\'s stdout, stderr and exit code unchanged. Put multiple independent commands in the `commands` array of one call; they run concurrently and behave like separate shell calls. Leftover processes are killed when the Block reaches any terminal state; when timeoutMs elapses, ask the user whether to continue waiting.',
  parameters: {
    type: 'object',
    properties: {
      commands: {
        type: 'array',
        items: { type: 'string' },
        minItems: 1,
        description: 'Shell command strings to execute in parallel',
      },
      workdir: { type: 'string', description: 'Optional working directory, relative to the project directory' },
      timeoutMs: { type: 'integer', description: 'Milliseconds to wait before asking whether to continue (default 120000; 0 disables)' },
    },
    required: ['commands'],
  },
  parallelSafe: true,
  requiresApproval(args, ctx = null) {
    const commands = shellCommands(args).filter(cmd => String(cmd).trim());
    if (!commands.length) return false;
    let cwd = '';
    try {
      const dirArg = args?.workdir || args?.cwd;
      cwd = dirArg ? resolvePath(ctx, dirArg) : workspace(ctx);
    } catch (_) { cwd = ''; }
    const roots = Array.isArray(ctx?.workspaceDirs)
      ? ctx.workspaceDirs.map(dir => String(dir || '').trim()).filter(Boolean)
      : (cwd ? [cwd] : []);
    return commands.some(cmd => needsApproval(cmd, { workspaceDirs: roots, cwd: cwd || undefined }));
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
    const dirArg = args?.workdir || args?.cwd;
    const cwd = dirArg ? resolvePath(ctx, dirArg) : workspace(ctx);
    assertInside(ctx, cwd);
    const commands = shellCommands(args);
    if (!commands.length) throw new Error('commands must contain at least one shell command');
    const signal = ctx?.signal && typeof ctx.signal.addEventListener === 'function' ? ctx.signal : null;
    if (signal?.aborted) return commands.length === 1 ? 'command cancelled' : cancelledBatch(commands);
    const resolved = shellInvocation();
    const isWin = process.platform === 'win32';
    const blockId = String(ctx?.blockId || '').trim();
    if (commands.length === 1) {
      return await runOneShellCommand(commands[0], { cwd, resolved, isWin, signal, blockId, ctx });
    }
    const startedAt = Date.now();
    const results = await Promise.all(commands.map(async (command, index) => {
      const commandStartedAt = Date.now();
      try {
        const output = await runOneShellCommand(command, { cwd, resolved, isWin, signal, blockId, ctx });
        return { index, command, ok: true, output, durationMs: Math.max(0, Date.now() - commandStartedAt) };
      } catch (error) {
        return {
          index,
          command,
          ok: false,
          output: '',
          error: String(error?.message || error || 'shell failed'),
          durationMs: Math.max(0, Date.now() - commandStartedAt),
        };
      }
    }));
    const text = results.map((result, index) => {
      const head = `[${index + 1}/${results.length}] ${result.command}`;
      return `${head}\n${result.ok !== false ? result.output : `shell error: ${result.error}`}`;
    }).join('\n\n');
    return {
      __yahShellBatch: true,
      text: truncate(text),
      subResults: results.map(result => ({
        command: result.command,
        ok: result.ok !== false,
        output: result.ok !== false ? truncate(result.output) : '',
        ...(result.ok === false ? { error: result.error, errorKind: 'tool_error' } : {}),
        durationMs: Math.max(0, Number(result.durationMs) || 0),
      })),
      durationMs: Math.max(0, Date.now() - startedAt),
    };
  },
};

// Run a fixed project verification command inside a worktree (used by the
// verification pipeline, not by the model). Resolves with exit code + output.
async function runShellCommand(command, cwd, options = {}) {
  const signal = options.signal && typeof options.signal.addEventListener === 'function' ? options.signal : null;
  if (signal?.aborted) {
    return { ok: false, exitCode: -1, output: '', timedOut: false, aborted: true, durationMs: 0 };
  }
  let resolved;
  try { resolved = shellInvocation(); } catch (error) {
    return { ok: false, exitCode: -1, output: String(error?.message || error), timedOut: false };
  }
  const timeout = Math.max(1000, Math.min(600000, Number(options.timeoutMs) || 120000));
  const isWin = process.platform === 'win32';
  let invocation;
  try { invocation = prepareInvocation(resolved, String(command ?? ''), isWin); }
  catch (error) {
    return { ok: false, exitCode: -1, output: String(error?.message || error), timedOut: false };
  }
  const startedAt = Date.now();
  let child;
  try {
    child = options.ctx
      ? await sandbox.spawn(invocation.command, invocation.args, {
          ctx: options.ctx,
          blockId: options.ctx?.blockId || '',
          cwd,
          env: commandEnvironment(),
          windowsHide: true,
          stdio: 'pipe',
          kind: 'verify',
        })
      : spawn(invocation.command, invocation.args, { cwd, env: commandEnvironment(), windowsHide: true });
  } catch (error) {
    removeDir(invocation.temp?.dir);
    return { ok: false, exitCode: -1, output: String(error?.message || error), timedOut: false, durationMs: Date.now() - startedAt };
  }
  return new Promise(resolve => {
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

module.exports = { shell, shellCommands, runShellCommand };
