'use strict';

// Chain execution sandbox (Windows first): every shell command, custom Python
// tool and background service runs through server/bin/yah-sandbox.exe as an
// AppContainer process. Each chain gets its own AppContainer SID:
//   - file permissions come from ACLs granted to shared file capabilities
//     (user directory + detected toolchains) and the per-chain SID
//     (current project + worktree + extra read-only paths);
//   - network mode is enforced by AppContainer capabilities (none / lan /
//     internet) plus a loopback exemption so local adb/dev servers keep working;
//   - every spawned command lives in a Job Object with process/memory limits
//     and kill-on-close, so cancelling a Block or switching network mode kills
//     the whole process tree.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const store = require('./store');
const worktrees = require('./worktrees');

const IS_WIN = process.platform === 'win32';
const HELPER = path.join(__dirname, 'bin', IS_WIN ? 'yah-sandbox.exe' : 'yah-sandbox');
const NETWORK_MODES = ['none', 'lan', 'internet'];
const DEFAULT_NETWORK_MODE = 'internet';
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
// under YAH data instead and are readable through the shared tools capability.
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
  return {
    chainId,
    blockId: String(block.id || ''),
    rootBlockId: String(root.id || ''),
    conversationId: conv?.id || convId,
    projectId: project?.id || conv?.projectId || '',
    project,
    projectDirs,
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
  return {
    chainId: id,
    blockId: '',
    rootBlockId: '',
    conversationId: conversationId || conv?.id || '',
    projectId: project?.id || projectId,
    project,
    projectDirs: uniqueDirs(project?.directories || []),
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
    networkMode: DEFAULT_NETWORK_MODE,
    readonlyPaths: [],
    isDefault: true,
  };
  return {
    ...base,
    networkMode: NETWORK_MODES.includes(base.networkMode) ? base.networkMode : DEFAULT_NETWORK_MODE,
    readonlyPaths: Array.isArray(base.readonlyPaths) ? base.readonlyPaths.slice() : [],
    conversationId: base.conversationId || ctx.conversationId || '',
    projectId: base.projectId || ctx.projectId || '',
  };
}

function profileNameFor(chainId) {
  const hash = crypto.createHash('sha256').update(String(chainId || '')).digest('hex').slice(0, 24);
  return `yah.sandbox.${hash}`;
}

function limitsInfo() {
  const total = Number(os.totalmem()) || 0;
  const memoryBytes = Math.max(2 * GB, Math.min(8 * GB, Math.floor(total * 0.5) || 4 * GB));
  return { maxProcesses: 256, memoryBytes };
}

function chainWritableDirsForContext(ctx) {
  return uniqueDirs([
    ...(ctx.projectDirs || []),
    ...(ctx.rootWorktreePath ? [ctx.rootWorktreePath] : []),
    ...(ctx.blockWorktreePath ? [ctx.blockWorktreePath] : []),
    ...(ctx.worktreePath ? [ctx.worktreePath] : []),
    ...(ctx.rootWorkspaceDirs || []),
    ...(ctx.workspaceDirs || []),
  ]);
}

// User-writable locations are granted as an explicit list of hot directories
// instead of recursively rewriting the ACL of the whole profile (which holds
// >1M unrelated files, caches and 400GB+ of data). These cover the paths dev
// tooling actually writes: desktop/downloads, git config, package-manager and
// build caches.
function userWritablePaths() {
  const home = userHome();
  const dirs = [
    'Desktop', 'Downloads', 'Pictures', 'Videos', 'Music', 'Favorites', 'Contacts',
    '.cargo', '.rustup', '.gradle', '.android', '.m2', '.npm', '.yarn', '.bun',
    '.config', '.cache', '.local', '.dotnet', '.expo', '.matplotlib', '.swc-cache',
    '.ssh', '.claude', '.codex', '.vscode', 'go',
    path.join('AppData', 'Local', 'npm-cache'),
    path.join('AppData', 'Local', 'Yarn'),
    path.join('AppData', 'Local', 'pnpm'),
    path.join('AppData', 'Local', 'pip'),
    path.join('AppData', 'Local', 'Pub'),
    path.join('AppData', 'Local', 'Android'),
    path.join('AppData', 'Local', 'Google'),
    path.join('AppData', 'Local', 'Programs'),
    path.join('AppData', 'Roaming', 'npm'),
    path.join('AppData', 'Roaming', 'nvm'),
  ];
  const files = ['.gitconfig', '.npmrc', '.yarnrc', '.yarnrc.yml', '.git-credentials'];
  const out = [];
  for (const rel of dirs) {
    const dir = normPath(path.join(home, rel));
    if (dir && existsDir(dir)) out.push(dir);
  }
  for (const rel of files) {
    const file = normPath(path.join(home, rel));
    if (file && existsFile(file)) out.push(file);
  }
  // Cargo needs to write its registry/download cache (CARGO_HOME) while
  // resolving new dependencies, so the cargo home is writable rather than
  // read-only toolchain material.
  const cargoHome = normPath(process.env.CARGO_HOME || '');
  if (cargoHome && existsDir(cargoHome) && !systemDirs().some(root => isInsideOrEqual(root, cargoHome))) {
    out.push(cargoHome);
  }
  return uniqueDirs(out, { mustExist: false }).filter(dir => existsDir(dir) || existsFile(dir));
}

function writableScopeRoots(ctx) {
  return [userHome(), ...userWritablePaths(), ...chainWritableDirsForContext(ctx)];
}

function readonlyDirsForContext(ctx, policy) {
  const writable = writableScopeRoots(ctx);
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
  if (!IS_WIN) return false;
  try { return fs.statSync(HELPER).isFile(); } catch (_) { return false; }
}

function specPath(spec) {
  const file = path.join(os.tmpdir(), `yah-sandbox-${process.pid}-${crypto.randomUUID().slice(0, 12)}.json`);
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
      const errorText = String(stderr || '').replace(/\[yah-sandbox\]\s*/g, '').trim().split(/\r?\n/).filter(Boolean).slice(-1)[0] || '';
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

function buildBaseSpec(ctx, policy) {
  return {
    chainId: ctx.chainId || '',
    profile: profileNameFor(ctx.chainId),
    networkMode: policy.networkMode,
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
        networkMode: base.networkMode,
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
  if (!IS_WIN) {
    return spawn(String(command), cmdArgs, plainOptions);
  }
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
  const base = buildBaseSpec(ctx, policy);
  const cwd = normPath(options.cwd) || ctx.worktreePath || ctx.projectDirs[0] || userHome();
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
      data: { kind, label, cwd, error: message, networkMode: policy.networkMode },
    });
    throw new Error(`沙箱不可用：${message}`);
  }

  const runSpec = {
    ...base,
    blockId: meta.blockId,
    cwd,
    command: String(command),
    args: cmdArgs,
    env: normalizeEnv(options.env || process.env),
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
      data: { kind, label, cwd, error: runtime.lastError, networkMode: policy.networkMode },
    });
    throw new Error(`沙箱启动失败：${runtime.lastError}`);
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
    data: { pid: child.pid || null, kind, label, cwd, networkMode: policy.networkMode },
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
  const chainDirs = chainWritableDirsForContext(ctx);
  const projectDirs = uniqueDirs(ctx.projectDirs || []);
  const worktreesList = uniqueDirs([ctx.rootWorktreePath, ctx.blockWorktreePath, ctx.worktreePath]);
  const extras = uniqueDirs(chainDirs.filter(dir => !isInsideOrEqual(home, dir)
    && !projectDirs.some(root => isInsideOrEqual(root, dir))
    && !worktreesList.some(root => isInsideOrEqual(root, dir))));
  return {
    ok: true,
    enabled: true,
    platform: process.platform,
    available: helperAvailable(),
    error: runtime.lastError || '',
    chainId: ctx.chainId || '',
    conversationId: ctx.conversationId || '',
    projectId: ctx.projectId || '',
    networkMode: policy.networkMode,
    modes: [
      { id: 'none', label: '禁止网络' },
      { id: 'lan', label: '允许内网' },
      { id: 'internet', label: '允许外网' },
    ],
    userDir: home,
    projectDirs,
    worktreeDirs: worktreesList,
    extraWritableDirs: extras,
    readonlyPaths: readonlyDirsForContext(ctx, policy),
    systemDirs: systemDirs(),
    toolDirs: detectToolDirs(),
    limits: limitsInfo(),
    readonly: true,
  };
}

function setNetworkMode(input = {}) {
  const ctx = resolveChainContext(input);
  const chainId = String(input.chainId || ctx.chainId || '').trim();
  if (!chainId) throw Object.assign(new Error('chainId is required'), { status: 400 });
  const mode = String(input.networkMode || '').trim().toLowerCase();
  if (!NETWORK_MODES.includes(mode)) {
    throw Object.assign(new Error('networkMode must be one of: none, lan, internet'), { status: 400 });
  }
  const before = policyForContext(ctx);
  let changed = before.networkMode !== mode;
  let policy = before;
  if (changed) {
    policy = store.setSandboxNetworkMode(chainId, mode, {
      conversationId: ctx.conversationId || input.conversationId || '',
      projectId: ctx.projectId || input.projectId || '',
    });
    invalidatePrepared(chainId);
  }
  const killed = changed ? killChainProcesses(chainId, 'network_mode_changed') : 0;
  if (changed) {
    audit('sandbox.network_changed', {
      ...contextMeta(ctx),
      chainId,
      data: { from: before.networkMode, to: mode, killed },
    });
  }
  return {
    ok: true,
    changed,
    killed,
    policy,
    status: status({ chainId, conversationId: ctx.conversationId, projectId: ctx.projectId }),
  };
}

function describePathRole(ctx, target) {
  const home = userHome();
  if (pathKey(target) === pathKey(home)) return '用户目录';
  if ((ctx.projectDirs || []).some(dir => pathKey(dir) === pathKey(target))) return '当前项目';
  if ([ctx.rootWorktreePath, ctx.blockWorktreePath, ctx.worktreePath].filter(Boolean).some(dir => pathKey(dir) === pathKey(target))) return '当前 worktree';
  if (ctx.rootWorkspaceDirs?.some(dir => pathKey(dir) === pathKey(target)) || ctx.workspaceDirs?.some(dir => pathKey(dir) === pathKey(target))) return '当前工作目录';
  return '';
}

function addReadonlyPath(input = {}) {
  const ctx = resolveChainContext(input);
  const chainId = String(input.chainId || ctx.chainId || '').trim();
  if (!chainId) throw Object.assign(new Error('chainId is required'), { status: 400 });
  const raw = String(input.path || '').trim();
  if (!raw) throw Object.assign(new Error('path is required'), { status: 400 });
  const target = normPath(raw);
  if (!target || !existsDir(target)) throw Object.assign(new Error('目录不存在'), { status: 400 });
  const parsed = path.parse(target);
  if (parsed.root === target) throw Object.assign(new Error('不能添加整个磁盘为只读路径'), { status: 400 });
  const forbiddenRoots = [
    process.env.SystemRoot || process.env.windir || 'C:\\Windows',
    process.env.ProgramFiles || 'C:\\Program Files',
    process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
  ];
  if (forbiddenRoots.some(root => isInsideOrEqual(root, target))) {
    throw Object.assign(new Error('系统目录已默认只读，无需添加'), { status: 400 });
  }
  const writable = writableScopeRoots(ctx);
  if (writable.some(root => isInsideOrEqual(root, target))) {
    const role = describePathRole(ctx, target) || '可写范围';
    throw Object.assign(new Error(`该路径已在可写范围内（${role}）`), { status: 400 });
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

function chainCleanupDirs(ctx, policy) {
  return uniqueDirs([
    ...(ctx.projectDirs || []),
    ...(ctx.rootWorktreePath ? [ctx.rootWorktreePath] : []),
    ...(ctx.blockWorktreePath ? [ctx.blockWorktreePath] : []),
    ...(ctx.worktreePath ? [ctx.worktreePath] : []),
    ...(ctx.rootWorkspaceDirs || []),
    ...(ctx.workspaceDirs || []),
    ...(policy?.readonlyPaths || []),
  ]);
}

async function cleanupPolicies(policies = [], ctxHint = {}) {
  const list = Array.isArray(policies) ? policies : [];
  if (!list.length) return 0;
  let cleaned = 0;
  for (const policy of list) {
    const chainId = String(policy.chainId || '');
    if (!chainId) continue;
    killChainProcesses(chainId, 'chain_cleanup');
    invalidatePrepared(chainId);
    const ctx = contextFromChainId(chainId, {
      conversationId: policy.conversationId || ctxHint.conversationId || '',
      projectId: policy.projectId || ctxHint.projectId || '',
    });
    if (IS_WIN && helperAvailable()) {
      const dirs = chainCleanupDirs(ctx, policy);
      const projectDirs = uniqueDirs(ctx.projectDirs || []);
      const worktreesList = uniqueDirs([ctx.rootWorktreePath, ctx.blockWorktreePath, ctx.worktreePath]);
      const rwDirs = uniqueDirs([...projectDirs, ...worktreesList, ...(ctx.rootWorkspaceDirs || []), ...(ctx.workspaceDirs || [])]);
      const roDirs = uniqueDirs(policy.readonlyPaths || []);
      try {
        await runHelperJson(['cleanup'], {
          chainId,
          profile: profileNameFor(chainId),
          rwDirs,
          roDirs: roDirs.filter(dir => !rwDirs.some(root => isInsideOrEqual(root, dir))),
        });
      } catch (_) {}
      void dirs;
    }
    audit('sandbox.cleaned', {
      chainId,
      conversationId: policy.conversationId || ctx.conversationId || '',
      projectId: policy.projectId || ctx.projectId || '',
      data: { profile: profileNameFor(chainId) },
    });
    cleaned += 1;
  }
  try { store.deleteSandboxPolicies(list.map(policy => policy.chainId)); } catch (_) {}
  return cleaned;
}

async function cleanupConversation(conversationId) {
  const id = String(conversationId || '').trim();
  if (!id) return 0;
  let policies = [];
  try { policies = store.listSandboxPolicies({ conversationId: id }); } catch (_) {}
  return cleanupPolicies(policies, { conversationId: id });
}

async function cleanupProject(projectId) {
  const id = String(projectId || '').trim();
  if (!id) return 0;
  let policies = [];
  try { policies = store.listSandboxPolicies({ projectId: id }); } catch (_) {}
  return cleanupPolicies(policies, { projectId: id });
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
  NETWORK_MODES,
  DEFAULT_NETWORK_MODE,
  chainIdForBlock,
  resolveChainContext,
  policyForContext,
  profileNameFor,
  detectToolDirs,
  invalidateToolDirsCache,
  spawn: spawnSandboxed,
  status,
  setNetworkMode,
  addReadonlyPath,
  removeReadonlyPath,
  cleanupConversation,
  cleanupProject,
  killChainProcesses,
  activeProcesses,
  helperAvailable,
  shutdown,
  audit,
  userHome,
  systemDirs,
  scratchRoot,
};
