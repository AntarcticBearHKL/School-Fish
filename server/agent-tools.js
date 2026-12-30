'use strict';

// Per-Agent custom Python tools. Each Agent owns <dataDir>/agent/<agentId>/tools/.
// Every non-underscore .py file in that directory becomes a callable tool for
// that Agent only (never for other Agents). A file may start with a metadata
// header `# yah-tool: {"name":...,"description":...,"parameters":{...}}`;
// without it the sanitized file name is the tool name, the first docstring
// line is the description, and the schema takes no arguments.
//
// Script contract: read one JSON object from stdin (the tool arguments), print
// the result to stdout, write errors to stderr and exit non-zero to fail. The
// working directory is the current workspace/worktree.
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const connection = require('./db/connection');
const agentMemory = require('./agent-memory');
const agentScope = require('./agent-scope');
const sandbox = require('./sandbox');
const processGuard = require('./tools/process-guard');

const TOOL_NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,47}$/;
const REGISTER_NAME_RE = /^[a-z][a-z0-9_]{0,47}$/;
const MAX_CODE_BYTES = 256 * 1024;
const MAX_DESCRIPTION = 2000;
const MAX_PARAMS_JSON = 32 * 1024;
const MAX_STDOUT_BYTES = 2 * 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
const HEADER_PREFIX = '# yah-tool:';
const CUSTOM_TIMEOUT_MS = 60000;

function toolsDir(agentId) {
  return path.join(agentMemory.rootDir(agentId), 'tools');
}

function ensureToolsDir(agentId) {
  const dir = toolsDir(agentId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function ensureAll() {
  const { AGENTS } = require('./agent-defaults');
  for (const agent of AGENTS) {
    try { ensureToolsDir(agent.id); } catch (_) {}
  }
}

function normalizeParameters(raw, { strict = false } = {}) {
  let schema = raw;
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) schema = {};
    else {
      try { schema = JSON.parse(text); }
      catch (_) {
        if (strict) throw Object.assign(new Error('parameters must be a valid JSON Schema object'), { status: 400 });
        schema = {};
      }
    }
  }
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    if (strict && schema !== undefined && schema !== null) {
      throw Object.assign(new Error('parameters must be a JSON Schema object'), { status: 400 });
    }
    schema = {};
  }
  if (!schema.type && !schema.properties) {
    const keys = Object.keys(schema);
    if (keys.length && keys.every(key => schema[key] && typeof schema[key] === 'object' && !Array.isArray(schema[key]) && (schema[key].type || schema[key].description))) {
      schema = { type: 'object', properties: schema };
    }
  }
  const out = { ...schema, type: 'object' };
  if (!out.properties || typeof out.properties !== 'object' || Array.isArray(out.properties)) out.properties = {};
  if (out.required !== undefined && (!Array.isArray(out.required) || out.required.some(item => typeof item !== 'string'))) {
    if (strict) throw Object.assign(new Error('parameters.required must be an array of strings'), { status: 400 });
    delete out.required;
  }
  if (strict && JSON.stringify(out).length > MAX_PARAMS_JSON) {
    throw Object.assign(new Error('parameters schema is too large'), { status: 400 });
  }
  return out;
}

function parseToolFile(filePath) {
  const fileName = path.basename(filePath);
  let stat = null;
  let content = '';
  try {
    stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > MAX_CODE_BYTES) return null;
    content = fs.readFileSync(filePath, 'utf8');
  } catch (_) { return null; }
  const fallbackName = fileName.replace(/\.py$/i, '').replace(/[^A-Za-z0-9_]/g, '_').replace(/^[^A-Za-z]+/, '');
  let name = fallbackName;
  let description = '';
  let parameters = { type: 'object', properties: {} };
  const head = content.slice(0, 8192);
  const match = head.match(/^\s*#\s*yah-tool\s*:\s*(\{.*\})\s*$/m);
  if (match) {
    try {
      const meta = JSON.parse(match[1]);
      if (meta && typeof meta === 'object') {
        if (typeof meta.name === 'string' && meta.name.trim()) name = meta.name.trim();
        if (typeof meta.description === 'string') description = meta.description.trim();
        if (meta.parameters !== undefined) {
          try { parameters = normalizeParameters(meta.parameters); } catch (_) {}
        }
      }
    } catch (_) {}
  }
  if (!description) {
    const doc = head.match(/(?:"""|''')([\s\S]*?)(?:"""|''')/);
    if (doc) description = String(doc[1] || '').split(/\r?\n/).map(line => line.trim()).find(Boolean) || '';
  }
  if (!description) description = `Custom Python tool: ${name}`;
  if (!TOOL_NAME_RE.test(name)) return null;
  return {
    name,
    description: description.slice(0, MAX_DESCRIPTION),
    parameters,
    fileName,
    path: filePath,
    updatedAt: stat.mtimeMs,
    size: stat.size,
    code: content,
  };
}

function listCustomTools(agentId, options = {}) {
  const includeCode = options.includeCode === true;
  let dir = '';
  try { dir = ensureToolsDir(agentId); } catch (_) { return []; }
  let items = [];
  try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return []; }
  const byName = new Map();
  for (const item of items.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!item.isFile() || !/\.py$/i.test(item.name) || item.name.startsWith('_')) continue;
    const parsed = parseToolFile(path.join(dir, item.name));
    if (!parsed || byName.has(parsed.name)) continue;
    byName.set(parsed.name, parsed);
  }
  return [...byName.values()]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(tool => {
      const base = {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        fileName: tool.fileName,
        path: tool.path,
        updatedAt: tool.updatedAt,
        size: tool.size,
      };
      if (includeCode) base.code = tool.code;
      return base;
    });
}

function customToolNames(agentId) {
  return listCustomTools(agentId).map(tool => tool.name);
}

function getCustomTool(agentId, name, { includeCode = false } = {}) {
  const toolName = String(name || '').trim();
  if (!toolName) return null;
  return listCustomTools(agentId, { includeCode }).find(tool => tool.name === toolName) || null;
}

function registerCustomTool(agentId, input = {}) {
  const safeAgent = agentMemory.safeAgentId(agentId);
  const name = String(input.name || '').trim();
  if (!REGISTER_NAME_RE.test(name)) {
    throw Object.assign(new Error('tool name must start with a lowercase letter and contain only lowercase letters, digits and underscores (max 48 chars)'), { status: 400 });
  }
  const registry = require('./tools/registry');
  const lowered = name.toLowerCase();
  if (registry.names().some(builtin => builtin.toLowerCase() === lowered)) {
    throw Object.assign(new Error(`tool name "${name}" is reserved by a built-in tool`), { status: 400 });
  }
  const description = String(input.description ?? '').trim();
  if (!description) throw Object.assign(new Error('description is required'), { status: 400 });
  const code = String(input.code ?? '');
  if (!code.trim()) throw Object.assign(new Error('code is required'), { status: 400 });
  if (Buffer.byteLength(code, 'utf8') > MAX_CODE_BYTES) {
    throw Object.assign(new Error('code is too large (max 256KB)'), { status: 400 });
  }
  const parameters = normalizeParameters(input.parameters, { strict: true });
  const meta = { name, description: description.slice(0, MAX_DESCRIPTION), parameters };
  const content = `${HEADER_PREFIX} ${JSON.stringify(meta)}\n${code}${code.endsWith('\n') ? '' : '\n'}`;
  const dir = ensureToolsDir(safeAgent);
  const filePath = path.join(dir, `${name}.py`);
  connection.atomicWrite(filePath, content);
  const parsed = parseToolFile(filePath);
  if (!parsed) throw Object.assign(new Error('failed to write custom tool'), { status: 500 });
  return parsed;
}

function deleteCustomTool(agentId, name) {
  const safeAgent = agentMemory.safeAgentId(agentId);
  const toolName = String(name || '').trim();
  if (!TOOL_NAME_RE.test(toolName)) throw Object.assign(new Error('invalid tool name'), { status: 400 });
  const dir = ensureToolsDir(safeAgent);
  const resolvedDir = path.resolve(dir);
  const candidates = [];
  const direct = path.join(dir, `${toolName}.py`);
  if (fs.existsSync(direct)) candidates.push(direct);
  for (const tool of listCustomTools(safeAgent)) {
    if (tool.name === toolName && fs.existsSync(tool.path)) candidates.push(tool.path);
  }
  const target = candidates.find(file => path.dirname(path.resolve(file)) === resolvedDir);
  if (!target) throw Object.assign(new Error(`custom tool not found: ${toolName}`), { status: 404 });
  fs.unlinkSync(target);
  return true;
}

function existingDir(ctx) {
  const dirs = Array.isArray(ctx?.workspaceDirs) ? ctx.workspaceDirs : [];
  for (const dir of dirs) {
    try { if (fs.statSync(dir).isDirectory()) return path.resolve(dir); } catch (_) {}
  }
  return process.cwd();
}

function pythonCandidates() {
  const configured = String(process.env.YAH_PYTHON || '').trim();
  const list = [];
  if (configured) list.push({ cmd: configured, args: [] });
  if (process.platform === 'win32') {
    list.push({ cmd: 'python', args: [] });
    list.push({ cmd: 'py', args: ['-3'] });
    list.push({ cmd: 'python3', args: [] });
  } else {
    list.push({ cmd: 'python3', args: [] });
    list.push({ cmd: 'python', args: [] });
  }
  return list;
}

async function runPython(candidates, index, scriptPath, cwd, env, input, signal, ctx = null, blockId = '') {
  if (signal?.aborted) throw new Error('Operation aborted');
  const candidate = candidates[index];
  if (!candidate) throw new Error('Python executable not found');
  let child;
  try {
    // Custom Python tools execute inside the same chain sandbox as shell
    // commands; a missing helper/service fails closed with a clear error.
    child = await sandbox.spawn(candidate.cmd, [...candidate.args, scriptPath], {
      ctx,
      blockId,
      cwd,
      env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      kind: 'custom_tool',
    });
  } catch (error) {
    if (error?.code === 'ENOENT' && index + 1 < candidates.length) {
      return runPython(candidates, index + 1, scriptPath, cwd, env, input, signal, ctx, blockId);
    }
    throw new Error(`failed to start Python in sandbox: ${error?.message || error}`);
  }
  processGuard.trackProcess(blockId, child.pid, { kind: 'custom-tool' });
  return new Promise((resolve, reject) => {
    let settled = false;
    const outChunks = [];
    const errChunks = [];
    let outBytes = 0;
    let errBytes = 0;
    const onAbort = () => { try { child.kill(); } catch (_) {} };
    const cleanup = () => {
      if (!signal) return;
      try { signal.removeEventListener('abort', onAbort); } catch (_) {}
    };
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    child.on('error', error => {
      finish(reject, new Error(`failed to start Python in sandbox: ${error?.message || error}`));
    });
    child.stdout.on('data', chunk => {
      if (outBytes >= MAX_STDOUT_BYTES) return;
      const remaining = MAX_STDOUT_BYTES - outBytes;
      const piece = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      outChunks.push(piece);
      outBytes += piece.length;
    });
    child.stderr.on('data', chunk => {
      if (errBytes >= MAX_STDERR_BYTES) return;
      const remaining = MAX_STDERR_BYTES - errBytes;
      const piece = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      errChunks.push(piece);
      errBytes += piece.length;
    });
    child.stdin.on('error', () => {});
    child.on('close', code => {
      if (signal?.aborted) { finish(reject, new Error('Operation aborted')); return; }
      const stdout = Buffer.concat(outChunks).toString('utf8');
      const stderr = Buffer.concat(errChunks).toString('utf8');
      if (code === 0) { finish(resolve, stdout); return; }
      const detail = (stderr.trim() || stdout.trim()).slice(0, 2000);
      finish(reject, new Error(`custom tool "${path.basename(scriptPath, '.py')}" exited with code ${code}${detail ? `: ${detail}` : ''}`));
    });
    try { child.stdin.end(input, 'utf8'); } catch (_) {}
  });
}

function executeCustomTool(agentId, tool, args, ctx) {
  const cwd = existingDir(ctx);
  const env = {
    ...process.env,
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
    YAH_AGENT_ID: String(agentId || ''),
    YAH_TOOL_NAME: tool.name,
    YAH_AGENT_TOOLS_DIR: toolsDir(agentId),
    YAH_WORKSPACE: cwd,
    YAH_BLOCK_ID: String(ctx?.blockId || ''),
    YAH_CONVERSATION_ID: String(ctx?.conversationId || ''),
    YAH_PROJECT_ID: String(ctx?.projectId || ''),
  };
  const input = JSON.stringify(args && typeof args === 'object' ? args : {});
  return runPython(pythonCandidates(), 0, tool.path, cwd, env, input, ctx?.signal, ctx, String(ctx?.blockId || ''));
}

function toolDefinition(tool) {
  return {
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  };
}

function resolveTool(agentId, name) {
  const toolName = String(name || '').trim();
  if (!toolName || !TOOL_NAME_RE.test(toolName)) return null;
  let registry = null;
  try { registry = require('./tools/registry'); } catch (_) {}
  if (registry?.isBuiltin?.(toolName)) return null;
  const tool = listCustomTools(agentId).find(item => item.name === toolName);
  if (!tool) return null;
  return {
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    parallelSafe: true,
    requiresApproval: false,
    timeoutMs: CUSTOM_TIMEOUT_MS,
    control: null,
    custom: true,
    execute: (args, ctx) => executeCustomTool(agentId, tool, args, ctx),
  };
}

function catalogForAgent(agentId) {
  return listCustomTools(agentId).map(tool => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    parallelSafe: true,
    requiresApproval: false,
    timeoutMs: CUSTOM_TIMEOUT_MS,
    control: null,
    group: 'custom',
    groupLabel: 'Agent Tools',
    custom: true,
    path: tool.path,
    updatedAt: tool.updatedAt,
  }));
}

// Globally unique agent key of the agent that owns this Block: the project
// agent (<projectId>.<role>) for project Blocks, or the system role fallback.
function agentKeyForBlock(block) {
  try {
    const agents = require('./agents');
    const agent = agents.agentForBlock(block);
    if (agent?.id) return agent.id;
  } catch (_) {}
  return agentScope.normalizeRole(block?.inputMeta?.agentId, 'worker');
}

// Every agent can call every global built-in tool. On top of that it can call
// its own custom Python tools (resolved live, so a tool registered mid-task is
// callable in the next round). block.tools is kept as an additive snapshot for
// older blocks / future dedicated tool sets.
function effectiveToolNamesForBlock(block) {
  const registry = require('./tools/registry');
  const { WORKER_TOOLS, ORCH_TOOLS, ORCH_ONLY_TOOLS } = require('./agent-defaults');
  const agentId = agentKeyForBlock(block);
  const parsed = agentScope.parseAgentKey(agentId);
  const role = parsed?.role || agentScope.normalizeRole(block?.inputMeta?.agentId, 'worker');
  const baseTools = role === 'orch' ? ORCH_TOOLS : WORKER_TOOLS;
  const customNames = customToolNames(agentId);
  const names = [];
  const seen = new Set();
  const push = name => {
    const value = String(name || '').trim();
    if (!value || seen.has(value)) return;
    seen.add(value);
    names.push(value);
  };
  for (const name of baseTools) push(name);
  for (const name of customNames) push(name);
  // Additive snapshot for older blocks; Orchestrator-only tools are never
  // exposed to Worker subtasks even if frozen in an older block snapshot.
  for (const name of Array.isArray(block?.tools) ? block.tools : []) {
    if (role !== 'orch' && ORCH_ONLY_TOOLS.includes(name)) continue;
    if (registry.isBuiltin(name) || customNames.includes(name)) push(name);
  }
  return names;
}

function definitionsForBlock(block) {
  const registry = require('./tools/registry');
  const names = effectiveToolNamesForBlock(block);
  const defs = registry.definitionsForNames(names);
  const agentId = agentKeyForBlock(block);
  const seen = new Set(defs.map(def => def.function?.name));
  for (const tool of listCustomTools(agentId)) {
    if (seen.has(tool.name)) continue;
    seen.add(tool.name);
    defs.push(toolDefinition(tool));
  }
  return defs;
}

module.exports = {
  toolsDir,
  ensureToolsDir,
  ensureAll,
  listCustomTools,
  customToolNames,
  getCustomTool,
  registerCustomTool,
  deleteCustomTool,
  resolveTool,
  catalogForAgent,
  agentKeyForBlock,
  agentIdForBlock: agentKeyForBlock,
  effectiveToolNamesForBlock,
  definitionsForBlock,
};
