'use strict';

// Chain execution sandbox: every shell command, custom Python tool and
// background service runs through server/bin/sfh-sandbox.exe.
//   - reads use the user's normal token (everything the user can read);
//   - writes use a Windows WRITE_RESTRICTED token: the home directory is
//     writable through the existing user SID, while each other allowed
//     directory (project, worktree, chain temp) gets a stable path SID ACE.
//     A chain's token only contains the SIDs for its own allowed directories,
//     so ACLs grow with directories rather than chains;
//   - every spawned command lives in a Job Object with process/memory limits
//     and kill-on-close, so cancelling a Block kills the whole process tree.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const store = require('./store');
const worktrees = require('./worktrees');

const IS_WIN = process.platform === 'win32';
const HELPER = path.join(__dirname, 'bin', IS_WIN ? 'sfh-sandbox.exe' : 'sfh-sandbox');
const GB = 1024 * 1024 * 1024;
const PREPARE_TIMEOUT_MS = 6 * 60 * 1000;

// helper pid -> active process metadata
const active = new Map();
// base-spec signature -> { chainId, at }
const prepared = new Map();
let prepareTail = Promise.resolve();
let toolDirsCache = null;
const runtime = { lastError: '', lastErrorAt: 0 };

/* ------------------------------- path helpers ------------------------------- */

function normPath(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  try { return path.resolve(text); } catch (_) { return ''; }
}

function pathKey(value) {
  const resolved = normPath(value);
  return IS_WIN ? resolved.toLowerCase() : resolved;
}

function existsDir(value) {
  const target = normPath(value);
  if (!target) return false;
  try { return fs.statSync(target).isDirectory(); } catch (_) { return false; }
}

function existsFile(value) {
  const target = normPath(value);
  if (!target) return false;
  try { return fs.statSync(target).isFile(); } catch (_) { return false; }
}

function isInsideOrEqual(parent, child) {
  const root = pathKey(parent);
  const target = pathKey(child);
  if (!root || !target) return false;
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function uniqueDirs(list, { mustExist = true } = {}) {
  const out = [];
  const seen = new Set();
  for (const value of Array.isArray(list) ? list : []) {
    const dir = normPath(value);
    if (!dir) continue;
    if (mustExist && !existsDir(dir)) continue;
    const key = pathKey(dir);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(dir);
  }
  return out;
}

function systemDirs() {
  const roots = [
    process.env.SystemRoot || process.env.windir || 'C:\\Windows',
    process.env.ProgramFiles || 'C:\\Program Files',
    process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
    process.env.ProgramData || 'C:\\ProgramData',
  ];
  return uniqueDirs(roots);
}

function userHome() {
  const home = normPath(os.homedir());
  return home || normPath(process.env.USERPROFILE) || process.cwd();
}

function agentToolsRoot() {
  try {
    const dir = normPath(store.dataPath(path.join('agent')));
    return existsDir(dir) ? dir : '';
  } catch (_) { return ''; }
}

// Sandbox-readable scratch directory for host-generated shell scripts. Host
// TEMP is intentionally not granted to AppContainer processes, so scripts live
// under SFH data instead and are readable through the shared tools capability.
function scratchRoot() {
  const dir = normPath(store.dataPath('sandbox-tmp'));
  try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
  return dir;
}

/* ------------------------------- chain context ------------------------------- */

function chainIdForBlock(block) {
  if (!block) return '';
  let cur = block;
  const seen = new Set();
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    if (cur.kind === 'agent') return cur.id;
    if (!cur.parentBlockId) break;
    try { cur = store.getBlock(cur.parentBlockId); } catch (_) { cur = null; }
  }
  return String(block.id || '');
}

function contextFromBlock(block) {
  if (!block) return null;
  const chainId = chainIdForBlock(block);
  let root = block;
  if (chainId && chainId !== block.id) {
    try { root = store.getBlock(chainId) || block; } catch (_) { root = block; }
  }
  const convId = root.conversationId || block.conversationId || '';
  let conv = null;
  let project = null;
  try { conv = convId ? store.getConversation(convId) : null; } catch (_) {}
  try { project = conv ? store.getProject(conv.projectId) : null; } catch (_) {}
  const projectDirs = uniqueDirs(project?.directories || []);
  const rootIsolated = uniqueDirs(root.inputMeta?.workspaceDirs || []);
  const blockIsolated = uniqueDirs(block.inputMeta?.workspaceDirs || []);
  let rootWorktree = '';
  let blockWorktree = '';
  try { rootWorktree = normPath(worktrees.worktreePathForBlock(root) || ''); } catch (_) {}
  try { blockWorktree = normPath(worktrees.worktreePathForBlock(block) || ''); } catch (_) {}
  let projectRepoDir = '';
  try {
    if (project) projectRepoDir = normPath(worktrees.projectRepoDir(project, store.listProjects()) || '');
  } catch (_) {}
  return {
    chainId,
    blockId: String(block.id || ''),
    rootBlockId: String(root.id || ''),
    conversationId: conv?.id || convId,
    projectId: project?.id || conv?.projectId || '',
    project,
    projectDirs,
    projectRepoDir,
    workspaceDirs: blockIsolated,
    rootWorkspaceDirs: rootIsolated,
    worktreePath: blockWorktree || rootWorktree || '',
    rootWorktreePath: rootWorktree || '',
    blockWorktreePath: blockWorktree || '',
  };
}

function contextFromChainId(chainId, fallback = {}) {
  const id = String(chainId || '').trim();
  let root = null;
  if (id) {
    try { root = store.getBlock(id); } catch (_) { root = null; }
  }
  if (root) return contextFromBlock(root);
  let policy = null;
  if (id) {
    try { policy = store.getSandboxPolicy(id); } catch (_) {}
  }
  const conversationId = String(fallback.conversationId || policy?.conversationId || '').trim();
  let conv = null;
  if (conversationId) { try { conv = store.getConversation(conversationId); } catch (_) {} }
  const projectId = String(fallback.projectId || policy?.projectId || conv?.projectId || '').trim();
  let project = null;
  if (projectId) { try { project = store.getProject(projectId); } catch (_) {} }
  let projectRepoDir = '';
  try {
    if (project) projectRepoDir = normPath(worktrees.projectRepoDir(project, store.listProjects()) || '');
  } catch (_) {}
  return {
    chainId: id,
    blockId: '',
    rootBlockId: '',
    conversationId: conversationId || conv?.id || '',
    projectId: project?.id || projectId,
    project,
    projectDirs: uniqueDirs(project?.directories || []),
    projectRepoDir,
    workspaceDirs: [],
    rootWorkspaceDirs: [],
    worktreePath: '',
    rootWorktreePath: '',
    blockWorktreePath: '',
  };
}

function resolveChainContext(input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  let block = source.block || null;
  if (!block && source.blockId) {
    try { block = store.getBlock(String(source.blockId)); } catch (_) { block = null; }
  }
  if (block) {
    const ctx = contextFromBlock(block);
    if (ctx) return ctx;
  }
  const chainId = String(source.chainId || source.chain || '').trim();
  return contextFromChainId(chainId, source);
}

function contextMeta(ctx) {
  return {
    chainId: ctx?.chainId || '',
    conversationId: ctx?.conversationId || '',
    projectId: ctx?.projectId || '',
    blockId: ctx?.blockId || '',
  };
}

/* ---------------------------------- policy ---------------------------------- */

function policyForContext(ctx) {
  let existing = null;
  if (ctx.chainId) {
    try { existing = store.getSandboxPolicy(ctx.chainId); } catch (_) {}
  }
  const base = existing || {
    chainId: ctx.chainId || '',
    conversationId: '',
    projectId: '',
    readonlyPaths: [],
    isDefault: true,
  };
  return {
    ...base,
    readonlyPaths: Array.isArray(base.readonlyPaths) ? base.readonlyPaths.slice() : [],
    conversationId: base.conversationId || ctx.conversationId || '',
    projectId: base.projectId || ctx.projectId || '',
  };
}

function profileNameFor(chainId) {
  const hash = crypto.createHash('sha256').update(String(chainId || '')).digest('hex').slice(0, 24);
  return `sfh.sandbox.${hash}`;
}

function limitsInfo() {
  const total = Number(os.totalmem()) || 0;
  const memoryBytes = Math.max(2 * GB, Math.min(8 * GB, Math.floor(total * 0.5) || 4 * GB));
  return { maxProcesses: 256, memoryBytes };
}

function chainWritableDirsForContext(ctx, opts = {}) {
  const tempDir = chainTempDir(ctx, opts);
  return uniqueDirs([
    ...(ctx.projectDirs || []),
    ...(ctx.projectRepoDir ? [ctx.projectRepoDir] : []),
    ...(tempDir ? [tempDir] : []),
  ]);
}

// Default writable scope is the whole user profile (resolved dynamically from
// the current OS user, never a hard-coded account name). Project and worktree
// directories are added per chain below; tool caches live under the profile.
function userWritablePaths() {
  const home = userHome();
  return home && existsDir(home) ? [home] : [];
}

function chainTempDirPath(ctx) {
  const keyId = String(ctx?.projectId || ctx?.chainId || '').trim();
  if (!keyId) return '';
  const key = crypto.createHash('sha256').update(keyId).digest('hex').slice(0, 16);
  return normPath(path.join(os.tmpdir(), 'sfh-sandbox', key));
}

function chainTempDir(ctx, opts = {}) {
  const dir = chainTempDirPath(ctx);
  if (!dir) return '';
  if (opts.create !== false) {
    try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
  }
  return existsDir(dir) ? dir : '';
}

function writableScopeRoots(ctx, opts = {}) {
  return [userHome(), ...userWritablePaths(), ...chainWritableDirsForContext(ctx, opts)];
}

function readonlyDirsForContext(ctx, policy) {
  const writable = writableScopeRoots(ctx, { create: false });
  const out = [];
  for (const raw of policy.readonlyPaths || []) {
    const dir = normPath(raw);
    if (!dir || !existsDir(dir)) continue;
    if (writable.some(root => isInsideOrEqual(root, dir))) continue;
    out.push(dir);
  }
  return uniqueDirs(out);
}

/* ------------------------------- toolchains ------------------------------- */

function detectToolDirs() {
  if (toolDirsCache) return toolDirsCache;
  const home = userHome();
  const sys = systemDirs();
  const winRoot = normPath(process.env.SystemRoot || process.env.windir || 'C:\\Windows');
  const pf = [
    normPath(process.env.ProgramFiles || 'C:\\Program Files'),
    normPath(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'),
  ];
  const programData = normPath(process.env.ProgramData || 'C:\\ProgramData');
  const installRoot = normPath(path.join(__dirname, '..'));
  const rawPath = process.env.PATH || process.env.Path || '';
  const roots = [];
  const seen = new Set();
  for (const entry of String(rawPath).split(path.delimiter)) {
    const dir = normPath(entry.replace(/^"|"$/g, ''));
    if (!dir || !existsDir(dir)) continue;
    if (isInsideOrEqual(home, dir)) continue;
    if (isInsideOrEqual(installRoot, dir)) continue;
    if (pf.some(root => isInsideOrEqual(root, dir))) continue;
    if (isInsideOrEqual(programData, dir)) continue;
    if (isInsideOrEqual(winRoot, dir)) continue;
    // PATH usually points at <tool>\bin, <tool>\cmd or <tool>\Scripts; grant
    // the tool root so its DLLs/libraries/runtime files are readable too.
    let root = dir;
    const base = path.basename(dir).toLowerCase();
    if (base === 'bin' || base === 'cmd' || base === 'scripts') {
      const parent = normPath(path.dirname(dir));
      const parentBase = path.basename(parent).toLowerCase();
      // Do not widen to broad shared roots such as C:\ProgramData.
      if (parent && parent !== path.dirname(parent) && !['programdata', 'programs', 'program files', 'windows'].includes(parentBase)) {
        root = parent;
      }
    }
    const key = pathKey(root);
    if (seen.has(key)) continue;
    seen.add(key);
    roots.push(root);
  }
  // Toolchain homes that are not on PATH themselves but are needed by PATH
  // proxies (rustup proxies need RUSTUP_HOME toolchains; GOROOT for Go).
  for (const envDir of [process.env.RUSTUP_HOME, process.env.GOROOT]) {
    const dir = normPath(envDir || '');
    if (!dir || !existsDir(dir)) continue;
    if (isInsideOrEqual(home, dir)) continue;
    if (pf.some(p => isInsideOrEqual(p, dir)) || isInsideOrEqual(programData, dir) || isInsideOrEqual(winRoot, dir)) continue;
    const key = pathKey(dir);
    if (!seen.has(key)) { seen.add(key); roots.push(dir); }
  }
  // Cargo home is writable (user capability); no separate RX grant is needed.
  const cargoHomeKey = pathKey(process.env.CARGO_HOME || '');
  const visibleRoots = cargoHomeKey ? roots.filter(dir => pathKey(dir) !== cargoHomeKey) : roots;
  // Toolchains under C:\Programs are granted per root: Python (user-owned) is
  // applied directly, while roots owned by SYSTEM/Administrators go through the
  // one-time elevated grant helper.
  // Drop nested roots when a parent root is already present.
  const compressed = visibleRoots.filter((dir, index) => !visibleRoots.some((other, j) => j !== index && isInsideOrEqual(other, dir) && pathKey(other) !== pathKey(dir)));
  const extra = agentToolsRoot();
  if (extra) compressed.push(extra);
  compressed.push(scratchRoot());
  toolDirsCache = uniqueDirs(compressed);
  return toolDirsCache;
}

function invalidateToolDirsCache() {
  toolDirsCache = null;
}

/* ---------------------------------- audit ---------------------------------- */

function audit(type, fields = {}) {
  const event = {
    type: String(type || 'event'),
    severity: fields.severity || 'info',
    source: fields.source || 'host',
    chainId: fields.chainId || '',
    conversationId: fields.conversationId || '',
    projectId: fields.projectId || '',
    blockId: fields.blockId || '',
    data: fields.data && typeof fields.data === 'object' ? fields.data : {},
  };
  try { store.addSandboxEvent(event); } catch (_) {}
  try {
    const dir = store.dataPath('logs');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'sandbox.log');
    try { if (fs.statSync(file).size > 4 * 1024 * 1024) fs.renameSync(file, `${file}.old`); } catch (_) {}
    fs.appendFileSync(file, `${JSON.stringify({ ts: Date.now(), ...event })}\n`, 'utf8');
  } catch (_) {}
}

/* ------------------------------ helper bridge ------------------------------ */

function helperAvailable() {
  try { return fs.statSync(HELPER).isFile(); } catch (_) { return false; }
}

function specPath(spec) {
  const file = path.join(os.tmpdir(), `sfh-sandbox-${process.pid}-${crypto.randomUUID().slice(0, 12)}.json`);
  fs.writeFileSync(file, JSON.stringify(spec), { encoding: 'utf8', mode: 0o600 });
  return file;
}

function cleanupSpecFile(file) {
  if (!file) return;
  try { fs.unlinkSync(file); } catch (_) {}
}

function runHelperJson(args, spec) {
  return new Promise(resolve => {
    let file = '';
    let child = null;
    let settled = false;
    let stdout = '';
    let stderr = '';
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupSpecFile(file);
      resolve(value);
    };
    try {
      file = specPath(spec);
      child = spawn(HELPER, [...args, '--spec', file], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: process.env,
      });
    } catch (error) {
      finish({ ok: false, error: `failed to start sandbox helper: ${error?.message || error}` });
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill(); } catch (_) {}
      finish({ ok: false, error: 'sandbox helper timed out' });
    }, PREPARE_TIMEOUT_MS);
    timer.unref?.();
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    child.on('error', error => {
      finish({ ok: false, error: `failed to start sandbox helper: ${error?.message || error}` });
    });
    child.on('close', code => {
      cleanupSpecFile(file);
      const lines = stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
      let parsed = null;
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        try {
          const value = JSON.parse(lines[i]);
          if (value && typeof value === 'object') { parsed = value; break; }
        } catch (_) {}
      }
      const errorText = String(stderr || '').replace(/\[sfh-sandbox\]\s*/g, '').trim().split(/\r?\n/).filter(Boolean).slice(-1)[0] || '';
      if (parsed) {
        if (code !== 0) {
          parsed.ok = false;
          if (!parsed.error) parsed.error = errorText || `sandbox helper exited with code ${code}`;
        }
        finish(parsed);
        return;
      }
      if (code === 0) finish({ ok: true });
      else finish({ ok: false, error: errorText || `sandbox helper exited with code ${code}` });
    });
  });
}

// Serialize every helper operation that may read or write grants.json.
function enqueueHelper(args, spec) {
  const run = prepareTail.then(() => runHelperJson(args, spec));
  prepareTail = run.catch(() => {});
  return run;
}

function buildBaseSpec(ctx, policy) {
  return {
    chainId: ctx.chainId || '',
    profile: profileNameFor(ctx.chainId),
    userDir: userHome(),
    userDirs: userWritablePaths(),
    rwDirs: chainWritableDirsForContext(ctx),
    roDirs: readonlyDirsForContext(ctx, policy),
    toolDirs: detectToolDirs(),
    limits: limitsInfo(),
  };
}

function baseSignature(base) {
  const normalized = {
    ...base,
    userDirs: [...(base.userDirs || [])].sort(),
    rwDirs: [...base.rwDirs].sort(),
    roDirs: [...base.roDirs].sort(),
    toolDirs: [...base.toolDirs].sort(),
  };
  return crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

function invalidatePrepared(chainId) {
  const target = String(chainId || '');
  if (!target) return;
  for (const [sig, info] of [...prepared.entries()]) {
    if (info.chainId === target) prepared.delete(sig);
  }
}

async function prepareBase(ctx, policy, base) {
  if (!IS_WIN) return;
  if (!helperAvailable()) {
    throw new Error(`sandbox helper not found: ${HELPER}`);
  }
  const sig = baseSignature(base);
  if (prepared.has(sig)) return;
  const run = prepareTail.then(async () => {
    if (prepared.has(sig)) return;
    const startedAt = Date.now();
    const result = await runHelperJson(['prepare'], base);
    if (!result || result.ok !== true) {
      throw new Error(result?.error || 'sandbox preparation failed');
    }
    prepared.set(sig, { chainId: ctx.chainId, at: Date.now() });
    runtime.lastError = '';
    runtime.lastErrorAt = 0;
    audit('sandbox.prepared', {
      ...contextMeta(ctx),
      data: {
        profile: base.profile,
        elapsedMs: Date.now() - startedAt,
        grantedCount: Array.isArray(result.granted) ? result.granted.length : 0,
        rwDirs: base.rwDirs,
        roDirs: base.roDirs,
      },
    });
  });
  prepareTail = run.catch(() => {});
  return run;
}

function normalizeEnv(env) {
  const source = env && typeof env === 'object' ? env : process.env;
  const out = {};
  for (const [rawKey, rawValue] of Object.entries(source)) {
    const key = String(rawKey || '');
    if (!key || key.includes('=') || key.includes('\0')) continue;
    let value = rawValue == null ? '' : String(rawValue);
    if (value.includes('\0')) value = value.replace(/\0/g, '');
    if (Buffer.byteLength(value, 'utf8') > 32000) continue;
    out[key] = value;
  }
  return out;
}

function commandLabel(command, args) {
  const list = Array.isArray(args) ? args : [];
  const text = [command, ...list].map(value => String(value ?? '')).join(' ').replace(/\s+/g, ' ').trim();
  return text.length > 180 ? `${text.slice(0, 177)}...` : text;
}

async function spawnSandboxed(command, args = [], options = {}) {
  const cmdArgs = (Array.isArray(args) ? args : [args]).map(value => String(value ?? ''));
  const plainOptions = {
    cwd: options.cwd,
    env: options.env,
    windowsHide: options.windowsHide !== false,
    stdio: options.stdio || 'pipe',
    detached: options.detached === true,
  };
  const ctx = resolveChainContext({
    block: options.block || null,
    blockId: options.blockId || options.ctx?.blockId || '',
    chainId: options.chainId || options.ctx?.chainId || '',
    conversationId: options.conversationId || options.ctx?.conversationId || '',
    projectId: options.projectId || options.ctx?.projectId || '',
  });
  if (!ctx || !ctx.chainId) {
    throw new Error('sandbox context is missing for this command');
  }
  const policy = policyForContext(ctx);
  if (!helperAvailable()) {
    throw new Error(`Sandbox unavailable: sandbox helper not found: ${HELPER}`);
  }
  const base = buildBaseSpec(ctx, policy);
  const cwd = normPath(options.cwd) || ctx.projectDirs[0] || userHome();
  const kind = String(options.kind || 'process');
  const label = commandLabel(command, cmdArgs);
  const meta = { ...contextMeta(ctx), blockId: options.blockId || ctx.blockId || '' };

  try {
    await prepareBase(ctx, policy, base);
  } catch (error) {
    const message = String(error?.message || error || 'sandbox preparation failed');
    runtime.lastError = message;
    runtime.lastErrorAt = Date.now();
    audit('sandbox.spawn_failed', {
      ...meta,
      severity: 'error',
      data: { kind, label, cwd, error: message },
    });
    throw new Error(`Sandbox unavailable: ${message}`);
  }

  const runEnv = normalizeEnv(options.env || process.env);
  const tempDir = chainTempDir(ctx);
  if (tempDir) {
    for (const key of Object.keys(runEnv)) {
      if (/^(temp|tmp|tmpdir)$/i.test(key)) delete runEnv[key];
    }
    runEnv.TEMP = tempDir;
    runEnv.TMP = tempDir;
    runEnv.TMPDIR = tempDir;
    runEnv.SFH_SANDBOX_TEMP = tempDir;
  }
  const runSpec = {
    ...base,
    blockId: meta.blockId,
    cwd,
    command: String(command),
    args: cmdArgs,
    env: runEnv,
  };
  let file = '';
  let child;
  try {
    file = specPath(runSpec);
    child = spawn(HELPER, ['run', '--spec', file], {
      stdio: options.stdio || 'pipe',
      windowsHide: true,
      detached: options.detached === true,
      env: process.env,
    });
  } catch (error) {
    cleanupSpecFile(file);
    runtime.lastError = `sandbox helper failed to start: ${error?.message || error}`;
    runtime.lastErrorAt = Date.now();
    audit('sandbox.spawn_failed', {
      ...meta,
      severity: 'error',
      data: { kind, label, cwd, error: runtime.lastError },
    });
    throw new Error(`Sandbox failed to start: ${runtime.lastError}`);
  }
  // The helper reads and removes the spec; this timer only cleans up residue
  // if the helper is killed before it gets to read it.
  const cleanupTimer = setTimeout(() => cleanupSpecFile(file), 60000);
  cleanupTimer.unref?.();

  const entry = {
    pid: child.pid,
    chainId: ctx.chainId,
    conversationId: ctx.conversationId,
    projectId: ctx.projectId,
    blockId: meta.blockId,
    kind,
    label,
    startedAt: Date.now(),
  };
  if (child.pid) active.set(child.pid, entry);
  audit('sandbox.process_started', {
    ...meta,
    data: { pid: child.pid || null, kind, label, cwd },
  });
  const finish = (code, signal, error) => {
    clearTimeout(cleanupTimer);
    cleanupSpecFile(file);
    if (child.pid) active.delete(child.pid);
    if (error) {
      runtime.lastError = `sandbox helper error: ${error?.message || error}`;
      runtime.lastErrorAt = Date.now();
      audit('sandbox.spawn_failed', {
        ...meta,
        severity: 'error',
        data: { pid: child.pid || null, kind, label, error: runtime.lastError },
      });
      return;
    }
    audit('sandbox.process_exited', {
      ...meta,
      data: {
        pid: child.pid || null,
        kind,
        label,
        exitCode: Number.isInteger(code) ? code : null,
        signal: signal || '',
        durationMs: Date.now() - entry.startedAt,
      },
    });
  };
  child.once('exit', (code, signal) => finish(code, signal, null));
  child.once('error', error => finish(null, '', error));
  return child;
}

/* ------------------------------ chain operations ------------------------------ */

function killChainProcesses(chainId, reason = '') {
  const target = String(chainId || '');
  let killed = 0;
  for (const [pid, entry] of [...active.entries()]) {
    if (entry.chainId !== target) continue;
    active.delete(pid);
    try {
      process.kill(pid);
      killed += 1;
    } catch (_) {}
    audit('sandbox.process_killed', {
      chainId: entry.chainId,
      conversationId: entry.conversationId,
      projectId: entry.projectId,
      blockId: entry.blockId,
      severity: 'warn',
      data: { pid, kind: entry.kind, reason, label: entry.label },
    });
  }
  return killed;
}

function status(input = {}) {
  const ctx = resolveChainContext(input || {});
  const policy = policyForContext(ctx);
  const home = userHome();
  const chainDirs = chainWritableDirsForContext(ctx, { create: false });
  const projectDirs = uniqueDirs(ctx.projectDirs || []);
  const projectRepoDirs = uniqueDirs(ctx.projectRepoDir ? [ctx.projectRepoDir] : []);
  const extras = uniqueDirs(chainDirs.filter(dir => !isInsideOrEqual(home, dir)
    && !projectDirs.some(root => isInsideOrEqual(root, dir))
    && !projectRepoDirs.some(root => isInsideOrEqual(root, dir))));
  return {
    ok: true,
    enabled: true,
    platform: process.platform,
    available: helperAvailable(),
    error: runtime.lastError || '',
    chainId: ctx.chainId || '',
    conversationId: ctx.conversationId || '',
    projectId: ctx.projectId || '',
    userDir: home,
    projectDirs,
    projectRepoDirs,
    worktreeDirs: [],
    extraWritableDirs: extras,
    readonlyPaths: readonlyDirsForContext(ctx, policy),
    systemDirs: systemDirs(),
    toolDirs: detectToolDirs(),
    limits: limitsInfo(),
    readonly: true,
  };
}

function describePathRole(ctx, target) {
  const home = userHome();
  if (pathKey(target) === pathKey(home)) return 'User home';
  if ((ctx.projectDirs || []).some(dir => pathKey(dir) === pathKey(target))) return 'Current project';
  if ([ctx.rootWorktreePath, ctx.blockWorktreePath, ctx.worktreePath].filter(Boolean).some(dir => pathKey(dir) === pathKey(target))) return 'Current worktree';
  if (ctx.rootWorkspaceDirs?.some(dir => pathKey(dir) === pathKey(target)) || ctx.workspaceDirs?.some(dir => pathKey(dir) === pathKey(target))) return 'Current working directory';
  return '';
}

function addReadonlyPath(input = {}) {
  const ctx = resolveChainContext(input);
  const chainId = String(input.chainId || ctx.chainId || '').trim();
  if (!chainId) throw Object.assign(new Error('chainId is required'), { status: 400 });
  const raw = String(input.path || '').trim();
  if (!raw) throw Object.assign(new Error('path is required'), { status: 400 });
  const target = normPath(raw);
  if (!target || !existsDir(target)) throw Object.assign(new Error('Directory does not exist'), { status: 400 });
  const parsed = path.parse(target);
  if (parsed.root === target) throw Object.assign(new Error('Cannot add an entire drive as a read-only path'), { status: 400 });
  const forbiddenRoots = [
    process.env.SystemRoot || process.env.windir || 'C:\\Windows',
    process.env.ProgramFiles || 'C:\\Program Files',
    process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
  ];
  if (forbiddenRoots.some(root => isInsideOrEqual(root, target))) {
    throw Object.assign(new Error('System directories are read-only by default and do not need to be added'), { status: 400 });
  }
  const writable = writableScopeRoots(ctx, { create: false });
  if (writable.some(root => isInsideOrEqual(root, target))) {
    const role = describePathRole(ctx, target) || 'writable scope';
    throw Object.assign(new Error(`This path is already within the writable scope (${role})`), { status: 400 });
  }
  const before = policyForContext(ctx);
  if (before.readonlyPaths.some(p => pathKey(p) === pathKey(target))) {
    return { ok: true, changed: false, policy: before, status: status({ chainId, conversationId: ctx.conversationId, projectId: ctx.projectId }) };
  }
  const policy = store.setSandboxReadonlyPaths(chainId, [...before.readonlyPaths, target], {
    conversationId: ctx.conversationId || input.conversationId || '',
    projectId: ctx.projectId || input.projectId || '',
  });
  invalidatePrepared(chainId);
  audit('sandbox.path_added', {
    ...contextMeta(ctx),
    chainId,
    data: { path: target, access: 'read-only' },
  });
  return {
    ok: true,
    changed: true,
    policy,
    status: status({ chainId, conversationId: ctx.conversationId, projectId: ctx.projectId }),
  };
}

async function removeReadonlyPath(input = {}) {
  const ctx = resolveChainContext(input);
  const chainId = String(input.chainId || ctx.chainId || '').trim();
  if (!chainId) throw Object.assign(new Error('chainId is required'), { status: 400 });
  const target = normPath(input.path || '');
  const before = policyForContext(ctx);
  const next = before.readonlyPaths.filter(item => pathKey(item) !== pathKey(target));
  if (next.length === before.readonlyPaths.length) {
    return { ok: true, changed: false, policy: before, status: status({ chainId, conversationId: ctx.conversationId, projectId: ctx.projectId }) };
  }
  const policy = store.setSandboxReadonlyPaths(chainId, next, {
    conversationId: ctx.conversationId || input.conversationId || '',
    projectId: ctx.projectId || input.projectId || '',
  });
  invalidatePrepared(chainId);
  // Remove the chain SID ACE from the directory so revoking is real, not just
  // a UI removal. If the helper is unavailable the policy stays removed and
  // the next full chain cleanup will sweep the ACL residue.
  if (IS_WIN && helperAvailable() && existsDir(target)) {
    try {
      await runHelperJson(['revoke'], { profile: profileNameFor(chainId), chainId, roDirs: [target] });
    } catch (_) {}
  }
  audit('sandbox.path_removed', {
    ...contextMeta(ctx),
    chainId,
    data: { path: target, access: 'read-only' },
  });
  return {
    ok: true,
    changed: true,
    policy,
    status: status({ chainId, conversationId: ctx.conversationId, projectId: ctx.projectId }),
  };
}

// Every directory that may still legitimately hold a sandbox path SID ACE:
// project directories and project repo roots (all task worktrees inherit),
// plus dirs referenced by remaining policies or active processes.
function collectKnownWritableDirs(options = {}) {
  const excludeProjectId = String(options.excludeProjectId || '');
  const keep = [];
  const add = value => {
    const dir = normPath(value);
    if (dir && existsDir(dir) && !keep.some(existing => pathKey(existing) === pathKey(dir))) {
      keep.push(dir);
    }
  };
  let projects = [];
  try { projects = store.listProjects() || []; } catch (_) { projects = []; }
  for (const project of projects) {
    if (!project || (excludeProjectId && project.id === excludeProjectId)) continue;
    for (const dir of project.directories || []) add(dir);
    try { add(worktrees.projectRepoDir(project, projects)); } catch (_) {}
  }
  let policies = [];
  try { policies = store.listSandboxPolicies() || []; } catch (_) { policies = []; }
  for (const policy of policies) {
    if (excludeProjectId && policy.projectId === excludeProjectId) continue;
    const ctx = contextFromChainId(policy.chainId, {
      conversationId: policy.conversationId || '',
      projectId: policy.projectId || '',
    });
    for (const dir of chainWritableDirsForContext(ctx, { create: false })) add(dir);
  }
  for (const entry of active.values()) {
    if (excludeProjectId && entry.projectId === excludeProjectId) continue;
    const ctx = contextFromChainId(entry.chainId, {
      conversationId: entry.conversationId || '',
      projectId: entry.projectId || '',
    });
    for (const dir of chainWritableDirsForContext(ctx, { create: false })) add(dir);
  }
  return keep;
}

// Ask the helper to remove every cached path SID ACE not present in keepDirs,
// then drop its grants cache entries. Directories that are still active keep
// their ACE; future chains re-add an ACE on demand if it was removed.
function pruneOrphanTempDirs() {
  const root = normPath(path.join(os.tmpdir(), 'sfh-sandbox'));
  if (!root || !existsDir(root)) return 0;
  let projects = [];
  try { projects = store.listProjects() || []; } catch (_) { projects = []; }
  const keep = new Set(projects.map(project => crypto.createHash('sha256').update(String(project.id)).digest('hex').slice(0, 16)));
  let removed = 0;
  let entries = [];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch (_) { entries = []; }
  for (const entry of entries) {
    if (!entry.isDirectory() || keep.has(entry.name)) continue;
    try {
      fs.rmSync(path.join(root, entry.name), { recursive: true, force: true });
      removed += 1;
    } catch (_) {}
  }
  return removed;
}

async function pruneOrphanAcls(options = {}) {
  pruneOrphanTempDirs();
  if (!IS_WIN || !helperAvailable()) return { ok: true, skipped: true, removed: [] };
  const keepDirs = collectKnownWritableDirs(options);
  const result = await enqueueHelper(['cleanup'], {
    chainId: 'maintenance',
    profile: 'sfh.sandbox.maintenance',
    prune: true,
    keepDirs,
  });
  audit('sandbox.acl_pruned', {
    conversationId: options.excludeConversationId || '',
    projectId: options.excludeProjectId || '',
    severity: result?.ok === false ? 'error' : 'info',
    data: {
      keptCount: keepDirs.length,
      removed: Array.isArray(result?.removed) ? result.removed : [],
      error: result?.ok === false ? String(result.error || 'acl prune failed') : '',
    },
  });
  return result;
}

function cleanupChainRuntime(chainIds = [], options = {}) {
  const ids = [...new Set((Array.isArray(chainIds) ? chainIds : []).map(value => String(value || '').trim()).filter(Boolean))];
  for (const chainId of ids) {
    killChainProcesses(chainId, 'chain_cleanup');
    invalidatePrepared(chainId);
    const oldTemp = chainTempDirPath({ chainId });
    if (oldTemp) {
      try { fs.rmSync(oldTemp, { recursive: true, force: true }); } catch (_) {}
    }
  }
  const projectTemp = options.projectId ? chainTempDirPath({ projectId: options.projectId }) : '';
  if (projectTemp) {
    try { fs.rmSync(projectTemp, { recursive: true, force: true }); } catch (_) {}
  }
  return ids;
}

async function cleanupConversation(conversationId) {
  const id = String(conversationId || '').trim();
  if (!id) return 0;
  let policies = [];
  try { policies = store.listSandboxPolicies({ conversationId: id }); } catch (_) {}
  const chainIds = new Set(policies.map(policy => String(policy.chainId || '')).filter(Boolean));
  let conv = null;
  try { conv = store.getConversation(id); } catch (_) { conv = null; }
  for (const block of conv?.blocks || []) {
    try { chainIds.add(chainIdForBlock(block)); } catch (_) {}
  }
  const cleaned = cleanupChainRuntime([...chainIds]);
  try { store.deleteSandboxPolicies(cleaned); } catch (_) {}
  await pruneOrphanAcls();
  audit('sandbox.cleaned', {
    conversationId: id,
    data: { chains: cleaned },
  });
  return cleaned.length;
}

async function cleanupProject(projectId) {
  const id = String(projectId || '').trim();
  if (!id) return 0;
  let policies = [];
  try { policies = store.listSandboxPolicies({ projectId: id }); } catch (_) {}
  const chainIds = new Set(policies.map(policy => String(policy.chainId || '')).filter(Boolean));
  let project = null;
  try { project = store.getProject(id); } catch (_) { project = null; }
  if (project) {
    let rows = [];
    try { rows = store.listConversationRows(id) || []; } catch (_) { rows = []; }
    for (const row of rows) {
      let conv = null;
      try { conv = store.getConversation(row.id); } catch (_) { conv = null; }
      for (const block of conv?.blocks || []) {
        try { chainIds.add(chainIdForBlock(block)); } catch (_) {}
      }
    }
  }
  const cleaned = cleanupChainRuntime([...chainIds], { projectId: id });
  try { store.deleteSandboxPolicies(cleaned); } catch (_) {}
  await pruneOrphanAcls({ excludeProjectId: id });
  audit('sandbox.cleaned', {
    projectId: id,
    data: { chains: cleaned },
  });
  return cleaned.length;
}

function activeProcesses(chainId = '') {
  const target = String(chainId || '');
  return [...active.values()].filter(entry => !target || entry.chainId === target).map(entry => ({ ...entry }));
}

function shutdown() {
  for (const [pid, entry] of [...active.entries()]) {
    active.delete(pid);
    try { process.kill(pid); } catch (_) {}
    audit('sandbox.process_killed', {
      chainId: entry.chainId,
      conversationId: entry.conversationId,
      projectId: entry.projectId,
      blockId: entry.blockId,
      data: { pid, kind: entry.kind, reason: 'host_shutdown', label: entry.label },
    });
  }
}

// If the host exits, closing each helper kills the complete Job tree.
process.on('exit', () => {
  for (const pid of [...active.keys()]) {
    try { process.kill(pid); } catch (_) {}
  }
});

module.exports = {
  IS_WIN,
  HELPER,
  chainIdForBlock,
  resolveChainContext,
  policyForContext,
  profileNameFor,
  detectToolDirs,
  invalidateToolDirsCache,
  spawn: spawnSandboxed,
  status,
  addReadonlyPath,
  removeReadonlyPath,
  cleanupConversation,
  cleanupProject,
  pruneOrphanAcls,
  killChainProcesses,
  activeProcesses,
  helperAvailable,
  shutdown,
  audit,
  userHome,
  systemDirs,
  scratchRoot,
};
