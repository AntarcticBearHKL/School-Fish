'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const store = require('./store');
const engine = require('./engine');
const tools = require('./tools');
const agents = require('./agents');
const agentTools = require('./agent-tools');
const providerStore = require('./provider-store');
const providerRuntimeService = require('./provider-runtime-service');
const workIndex = require('./work-index');
const workAsk = require('./work-ask');
const publish = require('./publish');
const board = require('./board');
const designs = require('./designs');
const summaryJobs = require('./engine/summary');
const agentMemory = require('./agent-memory');
const projectLayout = require('./project-layout');
const worktrees = require('./worktrees');
const shellConfig = require('./shell-config');
const githubAuth = require('./github-token');
const rhsi = require('./rhsi');
const automation = require('./automation');
const pairing = require('./pairing');
const sandbox = require('./sandbox');
const sandboxApi = require('./sandbox-api');
const featurePrompts = require('./feature-prompts');

const ROOT = path.resolve(__dirname, '..');
const STATIC_DIR = path.join(ROOT, 'src');
const ASSETS_DIR = path.join(ROOT, 'assets');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

function json(res, status, data) {
  const body = JSON.stringify(data ?? null);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

function sendError(res, error) {
  const status = Number(error?.status) || 400;
  json(res, status, { error: String(error?.message || error || 'request failed') });
}

function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('request body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', reject);
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (_) { reject(Object.assign(new Error('invalid JSON body'), { status: 400 })); }
    });
  });
}

function serveStatic(req, res, pathname) {
  let base = null;
  let rel = '';
  if (pathname === '/' || pathname === '/index.html') {
    base = STATIC_DIR;
    rel = 'index.html';
  } else if (pathname.startsWith('/assets/')) {
    base = ASSETS_DIR;
    rel = pathname.slice('/assets/'.length);
  } else {
    base = STATIC_DIR;
    rel = pathname.replace(/^\/+/, '');
  }
  const target = path.resolve(base, rel);
  if (!target.startsWith(base + path.sep) && target !== base) {
    res.writeHead(403); res.end('forbidden'); return;
  }
  fs.stat(target, (error, stat) => {
    if (error || !stat.isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('not found');
      return;
    }
    const ext = path.extname(target).toLowerCase();
    res.writeHead(200, {
      'content-type': MIME[ext] || 'application/octet-stream',
      'cache-control': ext === '.html' || ext === '.js' || ext === '.css' ? 'no-store' : 'public, max-age=3600',
      ...(rel.startsWith('fonts/') ? { 'access-control-allow-origin': '*' } : {}),
    });
    fs.createReadStream(target).pipe(res);
  });
}

function safeProviderSummary() {
  try { return providerStore.activeSummary(); }
  catch { return { ok: false }; }
}

function sanitizeSettings() {
  const settings = store.loadSettings();
  const github = githubAuth.resolveToken(settings);
  return {
    reasoningEffort: settings.reasoningEffort || 'low',
    hasApiKey: !!(settings.apiKey || process.env.OPENCODE_API_KEY),
    hasGithubToken: !!github.token,
    githubTokenSource: github.source,
    gitBash: shellConfig.gitBashStatus(),
    resolvedShell: shellConfig.describeShell(),
    featurePrompts: featurePrompts.getFeaturePrompts(settings),
  };
}

function settingsPayload(settings = store.loadSettings()) {
  return {
    settings: sanitizeSettings(),
    provider: safeProviderSummary(),
    featurePromptCatalog: featurePrompts.featurePromptCatalog(),
  };
}

// Mobile (Too Many Fish Mobile) only needs the compact middle-column fields for the chain
// list. A light Block omits process/groupInputs/result bodies so switching
// tasks over LAN stays fast; the detail/report window still fetches the full
// block from /api/blocks/:id.
function lightBlockForMobile(block) {
  if (!block || typeof block !== 'object') return block;
  const meta = { ...(block.inputMeta || {}) };
  delete meta.groupInputs;
  if (typeof meta.question === 'string' && meta.question.length > 600) meta.question = `${meta.question.slice(0, 600)}…`;
  const input = String(block.input == null ? '' : block.input);
  const compactSkills = Array.isArray(block.compactSkills)
    ? block.compactSkills.map(row => ({ name: row && row.name ? row.name : '' }))
    : [];
  return {
    id: block.id,
    conversationId: block.conversationId,
    parentBlockId: block.parentBlockId || null,
    kind: block.kind,
    seq: block.seq,
    input: input.length > 800 ? `${input.slice(0, 800)}…` : input,
    inputMeta: meta,
    status: block.status,
    pending: block.pending || null,
    error: block.error || null,
    archivedAt: block.archivedAt || null,
    compactedInto: block.compactedInto || null,
    createdAt: block.createdAt,
    startedAt: block.startedAt || null,
    endedAt: block.endedAt || null,
    updatedAt: block.updatedAt,
    stats: block.stats || {},
    skills: Array.isArray(block.skills) ? block.skills : [],
    tools: Array.isArray(block.tools) ? block.tools : [],
    compactSkills,
    hasResult: Boolean(String(block.result == null ? '' : block.result).trim()),
    summary: block.summary || '',
    facts: Array.isArray(block.facts) ? block.facts : [],
    keywords: Array.isArray(block.keywords) ? block.keywords : [],
    reviewed: !!block.reviewed,
    reviewCount: Number(block.reviewCount) || 0,
    summaryStatus: block.summaryStatus || '',
  };
}

function createAppServer(options = {}) {
  const authToken = String(options.authToken || '');
  const apiOnly = options.apiOnly === true;
  return http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = decodeURIComponent(url.pathname);
    const method = String(req.method || 'GET').toUpperCase();
    const isApi = pathname.startsWith('/api/');

    if (authToken) {
      if (isApi && !pairing.isAuthorized(req)) {
        res.writeHead(401, {
          'content-type': 'application/json; charset=utf-8',
          'www-authenticate': 'Bearer realm="tmf"',
          'cache-control': 'no-store',
        });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      if (!isApi && apiOnly) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('not found');
        return;
      }
    }

    if (pathname === '/api/events' && method === 'GET') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      const light = url.searchParams.get('light') === '1';
      res.write(`data: ${JSON.stringify({ type: 'hello', ts: Date.now() })}\n\n`);
      const unsubscribe = engine.subscribe(event => {
        try {
          let payload = event;
          if (light && event && event.type === 'block' && event.block) {
            payload = { ...event, block: lightBlockForMobile(event.block) };
          }
          res.write(`data: ${JSON.stringify(payload)}\n\n`);
        } catch (_) {}
      });
      const timer = setInterval(() => {
        try { res.write(`: ping ${Date.now()}\n\n`); } catch (_) {}
      }, 20000);
      req.on('close', () => { clearInterval(timer); unsubscribe(); });
      return;
    }

    if (pathname.startsWith('/api/')) {
      try {
        const bodyLimit = /^\/api\/blocks\/[^/]+\/resolve$/.test(pathname) ? 32 * 1024 * 1024 : 2 * 1024 * 1024;
        const body = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) ? await readBody(req, bodyLimit) : {};
        return await handleApi({ req, res, method, pathname, url, body });
      } catch (error) {
        sendError(res, error);
        return;
      }
    }

    if (pathname === '/provider' || pathname === '/provider/') {
      if (method !== 'GET' && method !== 'HEAD') {
        res.writeHead(405); res.end('method not allowed'); return;
      }
      try {
        const info = await providerRuntimeService.ensureProviderRuntime();
        res.writeHead(302, { location: `${info.baseUrl}/index.html`, 'cache-control': 'no-store' });
        res.end();
      } catch (error) {
        res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(`provider runtime unavailable: ${error?.message || error}`);
      }
      return;
    }

    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405); res.end('method not allowed'); return;
    }
    serveStatic(req, res, pathname);
  });
}

async function handleApi({ req, res, method, pathname, url, body }) {
  const segments = pathname.split('/').filter(Boolean).map(decodeURIComponent);
  // segments[0] === 'api'

  if (method === 'GET' && pathname === '/api/health') {
    return json(res, 200, { ok: true, name: 'tmf', version: '0.4.0', runtime: process.versions.electron ? 'electron' : 'node' });
  }

  if (pathname === '/api/sandbox' || pathname.startsWith('/api/sandbox/')) {
    return await sandboxApi.handle({ req, res, method, pathname, url, body });
  }

  if (method === 'GET' && pathname === '/api/pairing') {
    return json(res, 200, await pairing.pairingInfo());
  }

  if (method === 'GET' && pathname === '/api/pairing/status') {
    return json(res, 200, pairing.status());
  }

  // Page/window open performance samples appended by the Electron main process
  // and server startup timings (data/logs/perf.log).
  if (method === 'GET' && pathname === '/api/perf') {
    const limit = Math.max(1, Math.min(500, Number(url.searchParams.get('limit')) || 100));
    let entries = [];
    try {
      const file = path.join(store.dataPath('logs'), 'perf.log');
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).slice(-limit);
      entries = lines.map(line => { try { return JSON.parse(line); } catch (_) { return null; } }).filter(Boolean);
    } catch (_) {}
    return json(res, 200, { entries });
  }

  // Human-waiting items across every project/conversation (question, approval
  // and tool-timeout confirmation). Used by the titlebar notification badge.
  if (method === 'GET' && pathname === '/api/pending') {
    const items = [];
    for (const block of store.listBlocksWithStatus('waiting')) {
      const pending = block.pending;
      if (!pending || (pending.type !== 'question' && pending.type !== 'approval' && pending.type !== 'design_review')) continue;
      const conv = store.getConversation(block.conversationId);
      const project = conv ? store.getProject(conv.projectId) : null;
      items.push({
        blockId: block.id,
        conversationId: block.conversationId,
        projectId: conv?.projectId || '',
        projectName: project?.name || '',
        conversationTitle: conv?.title || conv?.requirementInput || '',
        title: block.inputMeta?.title || String(block.input || '').split(/\r?\n/)[0].slice(0, 80) || block.id,
        type: pending.type,
        timeout: !!pending.payload?.timeout,
        pendingId: pending.id,
        designId: pending.type === 'design_review' ? String(pending.payload?.designId || '') : '',
        createdAt: Number(pending.createdAt) || Number(block.updatedAt) || 0,
      });
    }
    items.sort((a, b) => a.createdAt - b.createdAt);
    return json(res, 200, { items, count: items.length });
  }

  if (method === 'GET' && pathname === '/api/notifications') {
    const limit = Number(url.searchParams.get('limit')) || 200;
    const type = String(url.searchParams.get('type') || '').trim();
    const items = store.listNotifications({ limit, type });
    return json(res, 200, { items, count: items.length });
  }

  if (method === 'GET' && pathname === '/api/bootstrap') {
    return json(res, 200, {
      projects: store.listProjects(),
      agents: agents.listAgents(),
      skills: store.listSkills(),
      tools: tools.catalog(),
      provider: safeProviderSummary(),
      settings: sanitizeSettings(),
    });
  }

  if (pathname === '/api/automations' && method === 'GET') {
    return json(res, 200, {
      automations: store.listAutomations(),
      runs: store.listAutomationRuns({ limit: 30 }),
      metrics: automation.metricDefs(),
      operators: automation.operatorDefs(),
      rhsiProjectId: rhsi.getRhsiProject()?.id || rhsi.RHSI_PROJECT_ID,
    });
  }
  if (pathname === '/api/automations' && method === 'POST') {
    const created = automation.createAutomation(body || {});
    return json(res, 201, { automation: created, automations: store.listAutomations() });
  }
  if (pathname === '/api/automations/check' && method === 'POST') {
    const triggered = await automation.evaluate();
    return json(res, 200, {
      triggered,
      automations: store.listAutomations(),
      runs: store.listAutomationRuns({ limit: 30 }),
      projects: store.listProjects(),
    });
  }
  if (pathname === '/api/automation-stats' && method === 'GET') {
    return json(res, 200, { stats: automation.computeStats() });
  }
  if (pathname === '/api/automation-runs' && method === 'GET') {
    return json(res, 200, {
      runs: store.listAutomationRuns({
        limit: Number(url.searchParams.get('limit')) || 30,
        automationId: url.searchParams.get('automationId') || '',
      }),
    });
  }
  if (segments[1] === 'automations' && segments[2] && segments[3] === 'run' && !segments[4] && method === 'POST') {
    const result = automation.runAutomationNow(segments[2]);
    return json(res, 200, {
      ...result,
      automations: store.listAutomations(),
      runs: store.listAutomationRuns({ limit: 30 }),
      projects: store.listProjects(),
    });
  }
  if (segments[1] === 'automations' && segments[2] && !segments[3] && method === 'PATCH') {
    const updated = automation.updateAutomation(segments[2], body || {});
    return json(res, 200, { automation: updated, automations: store.listAutomations() });
  }
  if (segments[1] === 'automations' && segments[2] && !segments[3] && method === 'DELETE') {
    automation.deleteAutomation(segments[2]);
    return json(res, 200, { ok: true, automations: store.listAutomations() });
  }

  if (segments[1] === 'agents' && segments[2] && segments[3] === 'memory') {
    const agent = agents.getAgent(segments[2]);
    if (!agent) throw Object.assign(new Error('agent not found'), { status: 404 });
    if (!segments[4] && method === 'GET') {
      return json(res, 200, {
        agentId: agent.id,
        role: agent.role,
        scope: agent.scope,
        projectId: agent.projectId,
        entries: agentMemory.listEntries(agent.id),
        memories: store.listAgentMemories(agent.id, { limit: 100 }),
      });
    }
    if (segments[4] === 'file' && !segments[5] && method === 'GET') {
      return json(res, 200, { entry: agentMemory.readEntry(agent.id, url.searchParams.get('path') || '') });
    }
  }

  if (pathname === '/api/projects' && method === 'GET') {
    return json(res, 200, { projects: store.listProjects() });
  }
  if (pathname === '/api/projects' && method === 'POST') {
    const created = store.createProject({ name: body.name, directories: body.directories });
    const before = store.listProjects();
    projectLayout.ensureProjectLayout(created, before);
    // Every new project starts with its own fixed pair of Agents cloned from
    // the System Agent templates.
    try { agents.ensureProjectAgents(store.getProject(created.id) || created); }
    catch (error) { console.error('project agent init failed:', error?.message || error); }
    rhsi.syncProjects();
    const projects = store.listProjects();
    const project = store.getProject(created.id);
    return json(res, 201, { project, projects });
  }
  if (segments[1] === 'projects' && segments[2] && segments[3] === 'conversations' && method === 'POST') {
    const result = engine.createTask(segments[2], { agentId: body.agentId || '' });
    return json(res, 201, { ...result, projects: store.listProjects() });
  }
  if (segments[1] === 'projects' && segments[2] && segments[3] === 'workspaces' && segments[4] === 'configure' && !segments[5] && method === 'POST') {
    const result = engine.configureProjectWorkspaces(segments[2], body || {});
    return json(res, 200, result);
  }
  if (segments[1] === 'projects' && segments[2] && segments[3] === 'requirements' && !segments[4] && method === 'POST') {
    const result = engine.createRequirement(segments[2], body.conversationId, body.input);
    return json(res, 201, result);
  }
  if (segments[1] === 'projects' && segments[2] && segments[3] === 'raw-requirements' && !segments[4] && method === 'POST') {
    const result = engine.submitRawRequirement(segments[2], body?.conversationId, body?.input);
    return json(res, 201, result);
  }
  if (pathname === '/api/work/ask-default' && method === 'GET') {
    return json(res, 200, { prompt: workAsk.WORK_ASK_PROMPT });
  }
  if (pathname === '/api/work/ask' && method === 'POST') {
    const blockId = String(body?.blockId || '').trim();
    if (!blockId) throw Object.assign(new Error('blockId is required'), { status: 400 });
    const trace = await workAsk.askBlock({
      blockId,
      questions: body?.questions ?? body?.question ?? '',
      prompt: body?.prompt ?? '',
    });
    if (trace.ok) {
      // Successful UI asks become durable "Ask" records of the Block.
      try {
        const block = store.getBlock(blockId);
        const projectId = block ? (store.getConversationRow(block.conversationId)?.project_id || '') : '';
        trace.ask = store.saveBlockAsk({
          blockId,
          projectId,
          prompt: trace.systemPrompt,
          questions: trace.questions,
          output: trace.output,
          model: trace.model,
          inputTokens: Number(trace.usage?.inputTokens) || 0,
          outputTokens: Number(trace.usage?.outputTokens) || 0,
          durationMs: trace.durationMs,
          customPrompt: trace.customPrompt,
        });
      } catch (error) {
        console.error('save block ask failed:', error?.message || error);
      }
    }
    return json(res, 200, trace);
  }
  if (segments[1] === 'projects' && segments[2] && segments[3] === 'designs' && !segments[4] && method === 'GET') {
    const project = store.getProject(segments[2]);
    if (!project) throw Object.assign(new Error('project not found'), { status: 404 });
    const items = designs.listForProject(project.id, {
      requirementId: url.searchParams.get('requirementId') || '',
      status: url.searchParams.get('status') || '',
    });
    return json(res, 200, { projectId: project.id, designs: items });
  }
  if (segments[1] === 'designs' && segments[2]) {
    const designId = segments[2];
    if (!segments[3] && method === 'GET') {
      return json(res, 200, { design: designs.getSummary(designId) });
    }
    if (segments[3] === 'preview' && !segments[4] && method === 'GET') {
      const preview = designs.preview(designId, url.searchParams.get('version'), {
        annotate: url.searchParams.get('annotate') === '1',
        bridge: url.searchParams.get('bridge') === '1',
      });
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      res.end(preview.html);
      return;
    }
    if (segments[3] === 'close' && !segments[4] && method === 'POST') {
      const summary = designs.getSummary(designId);
      const active = summary?.activeReview;
      if (active?.blockId) {
        const block = await engine.resolveBlock(active.blockId, {
          pendingId: active.pendingId,
          action: 'closed',
          version: body?.version,
          instruction: body?.instruction,
          annotations: body?.annotations,
        });
        return json(res, 200, { ok: true, block, design: designs.getSummary(designId) });
      }
      return json(res, 200, designs.close(designId));
    }
    if (segments[3] === 'assets' && segments[4] && method === 'GET') {
      const asset = designs.assetPath(designId, segments[4]);
      if (!asset) throw Object.assign(new Error('asset not found'), { status: 404 });
      res.writeHead(200, {
        'content-type': asset.mime,
        'cache-control': 'private, max-age=3600',
      });
      fs.createReadStream(asset.path).pipe(res);
      return;
    }
  }
  if (segments[1] === 'projects' && segments[2] && segments[3] === 'goals' && !segments[4] && method === 'GET') {
    const project = store.getProject(segments[2]);
    if (!project) throw Object.assign(new Error('project not found'), { status: 404 });
    const options = {};
    if (url.searchParams.has('limit')) options.requirementsLimit = Number(url.searchParams.get('limit'));
    if (url.searchParams.has('offset')) options.requirementsOffset = Number(url.searchParams.get('offset'));
    return json(res, 200, {
      ...store.goalViewBoardForProject(project.id, options),
      projectName: project.name || '',
    });
  }
  if (segments[1] === 'projects' && segments[2] && segments[3] === 'goals' && segments[4] === 'requirements' && !segments[5] && method === 'GET') {
    const project = store.getProject(segments[2]);
    if (!project) throw Object.assign(new Error('project not found'), { status: 404 });
    return json(res, 200, store.goalRequirementsForProject(project.id, {
      limit: url.searchParams.get('limit') || 12,
      offset: url.searchParams.get('offset') || 0,
    }));
  }
  if (segments[1] === 'projects' && segments[2] && segments[3] === 'goals' && segments[4] === 'archived' && !segments[5] && method === 'GET') {
    const project = store.getProject(segments[2]);
    if (!project) throw Object.assign(new Error('project not found'), { status: 404 });
    return json(res, 200, store.archivedRequirementsForProject(project.id, {
      limit: url.searchParams.get('limit') || 10,
      offset: url.searchParams.get('offset') || 0,
    }));
  }
  if (segments[1] === 'projects' && segments[2] && segments[3] === 'backgrounds' && !segments[4] && method === 'GET') {
    const project = store.getProject(segments[2]);
    if (!project) throw Object.assign(new Error('project not found'), { status: 404 });
    return json(res, 200, { projectId: project.id, jobs: require('./tools/legacy/process').listJobs(project.id) });
  }
  if (segments[1] === 'projects' && segments[2] && segments[3] === 'backgrounds' && segments[4] && segments[5] === 'stop' && !segments[6] && method === 'POST') {
    const project = store.getProject(segments[2]);
    if (!project) throw Object.assign(new Error('project not found'), { status: 404 });
    const result = require('./tools/legacy/process').stopBackgroundJob(project.id, segments[4]);
    if (!result) throw Object.assign(new Error('background task not found'), { status: 404 });
    return json(res, 200, { ok: true, ...result, jobs: require('./tools/legacy/process').listJobs(project.id) });
  }
  if (segments[1] === 'goals' && segments[2] && !segments[3] && method === 'PATCH') {
    const current = store.getGoal(segments[2]);
    if (!current) throw Object.assign(new Error('goal not found'), { status: 404 });
    const patch = {};
    for (const key of ['status', 'title', 'description', 'priority', 'testBundle']) {
      if (body && Object.prototype.hasOwnProperty.call(body, key)) patch[key] = body[key];
    }
    const goal = store.updateGoal(current.id, patch);
    const project = store.getProject(current.projectId);
    engine.publish({ type: 'goals', projectId: current.projectId, conversationId: current.conversationId });
    return json(res, 200, { ok: true, goal, board: project ? store.boardForProject(project.id) : null });
  }
  if (segments[1] === 'projects' && segments[2] && segments[3] === 'work-index' && !segments[4] && method === 'GET') {
    const project = store.getProject(segments[2]);
    if (!project) throw Object.assign(new Error('project not found'), { status: 404 });
    const includeArchived = url.searchParams.get('includeArchived') !== 'false';
    return json(res, 200, { items: workIndex.listWork(project.id, { includeArchived }) });
  }
  if (segments[1] === 'projects' && segments[2] && segments[3] === 'work-search' && !segments[4] && method === 'POST') {
    const project = store.getProject(segments[2]);
    if (!project) throw Object.assign(new Error('project not found'), { status: 404 });
    const query = String(body?.query ?? '');
    // Long-term memory is strictly project-scoped: never search other projects.
    const results = workIndex.search(query, {
      projectId: project.id,
      scope: 'project',
      limit: body?.limit,
      includeArchived: body?.includeArchived !== false,
      sourceBlockId: '',
    });
    return json(res, 200, { query, results });
  }
  if (segments[1] === 'projects' && segments[2] && segments[3] === 'work-restore' && !segments[4] && method === 'POST') {
    const project = store.getProject(segments[2]);
    if (!project) throw Object.assign(new Error('project not found'), { status: 404 });
    const result = workIndex.restoreArchive({ groupId: body?.groupId || '', blockId: body?.blockId || '' });
    for (const id of result.blockIds) {
      const updated = store.getBlock(id);
      if (updated) engine.publish({ type: 'block', block: updated });
    }
    engine.publish({ type: 'work-index', projectId: project.id });
    return json(res, 200, { ok: true, ...result, items: workIndex.listWork(project.id) });
  }
  if (segments[1] === 'projects' && segments[2] && segments[3] === 'branches' && !segments[4] && method === 'GET') {
    const project = store.getProject(segments[2]);
    if (!project) throw Object.assign(new Error('project not found'), { status: 404 });
    return json(res, 200, { projectId: project.id, ...publish.listBranches(project.id) });
  }
  if (segments[1] === 'conversations' && segments[2] && segments[3] === 'publish' && !segments[4] && method === 'POST') {
    const mainChain = require('./main-chain');
    const job = mainChain.triggerWorkspacePublish(segments[2], body?.targetBranch);
    engine.scheduleProjects();
    return json(res, 200, { ok: true, queued: true, conversationId: segments[2], targetBranch: String(body?.targetBranch || '').trim(), job: job || null, projects: store.listProjects() });
  }
  if (segments[1] === 'conversations' && segments[2] && segments[3] === 'workspace' && segments[4] === 'init' && !segments[5] && method === 'POST') {
    const mainChain = require('./main-chain');
    mainChain.triggerWorkspaceInit(segments[2], { force: body?.force === true });
    return json(res, 200, { ok: true, queued: true, conversationId: segments[2] });
  }
  if (segments[1] === 'conversations' && segments[2] && segments[3] === 'workspace' && segments[4] === 'integrate' && !segments[5] && method === 'POST') {
    const mainChain = require('./main-chain');
    const queued = mainChain.checkAndQueueMerges(segments[2]);
    return json(res, 200, { ok: true, queued, conversationId: segments[2] });
  }
  if (segments[1] === 'conversations' && segments[2] && segments[3] === 'workspace' && segments[4] === 'merge' && !segments[5] && method === 'POST') {
    const mainChain = require('./main-chain');
    const chainId = String(body?.chainId || '').trim();
    const result = mainChain.triggerChainMerge(segments[2], chainId);
    return json(res, 200, { ok: true, queued: !!result, conversationId: segments[2], chainId });
  }
  if (segments[1] === 'conversations' && segments[2] && segments[3] === 'workspace' && segments[4] === 'publish' && !segments[5] && method === 'POST') {
    const mainChain = require('./main-chain');
    const job = mainChain.triggerWorkspacePublish(segments[2], body?.targetBranch);
    return json(res, 200, { ok: true, queued: true, conversationId: segments[2], targetBranch: String(body?.targetBranch || '').trim(), job: job || null });
  }
  if (segments[1] === 'projects' && segments[2] && segments[3] === 'board') {
    if (!segments[4] && method === 'GET') {
      return json(res, 200, { items: board.listItems(segments[2]) });
    }
    if (segments[4] === 'items' && !segments[5] && method === 'POST') {
      return json(res, 201, { item: board.createItem(segments[2], body || {}) });
    }
    if (segments[4] === 'clear' && !segments[5] && method === 'POST') {
      const cleared = board.clearItems(segments[2], body?.kinds);
      return json(res, 200, { ok: true, cleared, items: board.listItems(segments[2]) });
    }
  }
  if (segments[1] === 'board' && segments[2] === 'items' && segments[3]) {
    const itemId = segments[3];
    if (!segments[4] && method === 'PATCH') {
      return json(res, 200, { item: board.updateItem(itemId, body || {}) });
    }
    if (!segments[4] && method === 'DELETE') {
      return json(res, 200, { ok: board.deleteItem(itemId) });
    }
    if (segments[4] === 'send' && method === 'POST') {
      return json(res, 200, board.sendNote(itemId));
    }
  }
  if (segments[1] === 'projects' && segments[2] && segments[3] === 'env' && !segments[4] && method === 'PUT') {
    const project = store.updateProjectEnv(segments[2], body?.env ?? []);
    if (!project) throw Object.assign(new Error('project not found'), { status: 404 });
    engine.scheduleProjects();
    return json(res, 200, { project, projects: store.listProjects() });
  }
  if (segments[1] === 'projects' && segments[2] && segments[3] === 'blocks' && method === 'POST') {
    const block = engine.submitBlock({
      projectId: segments[2],
      input: body.input,
      agentId: body.agentId,
      skills: body.skills,
      tools: body.tools,
      forkWorktree: body.forkWorktree,
      inputMeta: body.inputMeta || {},
      sender: body.sender || { kind: 'user', name: 'User' },
    });
    const conv = store.getConversation(block.conversationId);
    return json(res, 201, { block, conversation: conv, projects: store.listProjects() });
  }
  if (segments[1] === 'projects' && segments[2] && !segments[3]) {
    if (method === 'PATCH') {
      const projectsBefore = store.listProjects();
      const previous = store.getProject(segments[2]);
      if (rhsi.isRhsi(previous)) throw Object.assign(new Error('RHSI projects are system-managed and cannot be modified'), { status: 400 });
      const project = store.updateProject(segments[2], body || {});
      if (!project) throw Object.assign(new Error('project not found'), { status: 404 });
      let projects = store.listProjects();
      if (!sandbox.activeProcesses().length) {
        try { await sandbox.pruneOrphanAcls(); } catch (_) {}
      }
      if (previous) projectLayout.syncProjectLayout(previous, project, projectsBefore, projects);
      rhsi.syncProjects();
      const fresh = store.getProject(segments[2]);
      projects = store.listProjects();
      return json(res, 200, { project: fresh, projects });
    }
    if (method === 'DELETE') {
      const project = store.getProject(segments[2]);
      if (!project) throw Object.assign(new Error('project not found'), { status: 404 });
      if (rhsi.isRhsi(project)) throw Object.assign(new Error('RHSI projects are system-managed and cannot be deleted'), { status: 400 });
      const projectsBefore = store.listProjects();
      const summary = projectsBefore.find(item => item.id === project.id);
      for (const root of summary?.roots || []) {
        const conv = store.getConversation(root.id);
        for (const block of conv?.blocks || []) {
          if (['done', 'error', 'cancelled'].includes(block.status)) continue;
          try { await engine.cancelBlock(block.id); } catch (_) {}
        }
      }
      try { await sandbox.cleanupProject(segments[2]); } catch (_) {}
      projectLayout.removeProjectLayout(project, projectsBefore);
      try { agents.removeProjectAgents(project); } catch (error) { console.error('project agents cleanup failed:', error?.message || error); }
      try { board.clearProject(segments[2]); } catch (_) {}
      store.deleteProject(segments[2]);
      rhsi.syncProjects();
      engine.scheduleProjects();
      return json(res, 200, { ok: true, projects: store.listProjects() });
    }
  }

  if (segments[1] === 'conversations' && segments[2] && segments[3] === 'agents' && !segments[4] && method === 'POST') {
    const result = engine.addAgentNode(segments[2], body.agentId || 'worker');
    return json(res, 201, result);
  }
  if (segments[1] === 'conversations' && segments[2] && !segments[3] && method === 'GET') {
    const conversation = store.getConversation(segments[2]);
    if (!conversation) throw Object.assign(new Error('conversation not found'), { status: 404 });
    if (url.searchParams.get('light') === '1') {
      return json(res, 200, {
        conversation: { ...conversation, blocks: (conversation.blocks || []).map(lightBlockForMobile) },
      });
    }
    return json(res, 200, { conversation });
  }
  if (segments[1] === 'conversations' && segments[2] && !segments[3] && method === 'PATCH') {
    const existing = store.getConversationRow(segments[2]);
    if (!existing) throw Object.assign(new Error('conversation not found'), { status: 404 });
    const ownerProject = store.getProject(existing.project_id);
    if (ownerProject && ownerProject.kind !== 'rhsi') {
      throw Object.assign(new Error('Workspace cannot be renamed'), { status: 403 });
    }
    const conversation = store.updateConversationTitle(segments[2], body.title || '');
    engine.scheduleProjects();
    return json(res, 200, { conversation });
  }
  if (segments[1] === 'conversations' && segments[2] && segments[3] === 'workspace' && !segments[4] && method === 'GET') {
    const info = worktrees.workspaceInfoForConversation(segments[2]);
    if (!info?.path) throw Object.assign(new Error('workspace not found'), { status: 404 });
    return json(res, 200, info);
  }
  if (segments[1] === 'conversations' && segments[2] && !segments[3] && method === 'DELETE') {
    const conv = store.getConversation(segments[2]);
    if (!conv) throw Object.assign(new Error('conversation not found'), { status: 404 });
    for (const block of conv.blocks) {
      if (['done', 'error', 'cancelled'].includes(block.status)) continue;
      try { await engine.cancelBlock(block.id); } catch (_) {}
    }
    try { await sandbox.cleanupConversation(segments[2]); } catch (_) {}
    const project = store.getProject(conv.projectId);
    if (project) {
      try { worktrees.removeConversationWorktrees(segments[2], project, store.listProjects()); } catch (error) {
        console.error(`remove conversation worktrees failed for ${segments[2]}:`, error?.message || error);
      }
      try { worktrees.removeConversationWorkspace(conv, project, store.listProjects()); } catch (error) {
        console.error(`remove conversation workspace failed for ${segments[2]}:`, error?.message || error);
      }
    }
    try { board.clearConversation(segments[2]); } catch (_) {}
    store.deleteConversation(segments[2]);
    engine.scheduleProjects();
    return json(res, 200, { ok: true, projects: store.listProjects() });
  }
  if (segments[1] === 'conversations' && segments[2] && segments[3] === 'blocks' && method === 'POST') {
    const block = engine.submitBlock({
      conversationId: segments[2],
      parentBlockId: body.parentBlockId || null,
      input: body.input,
      agentId: body.agentId,
      skills: body.skills,
      tools: body.tools,
      forkWorktree: body.forkWorktree,
      sender: body.sender || { kind: 'user', name: 'User' },
      inputMeta: body.inputMeta || {},
    });
    return json(res, 201, { block, conversation: store.getConversation(segments[2]) });
  }
  if (segments[1] === 'conversations' && segments[2] && segments[3] === 'compacts' && !segments[4] && method === 'POST') {
    const result = engine.createCompactBlock({
      conversationId: segments[2],
      parentBlockId: body.parentBlockId || null,
      compactSkills: body.compactSkills || body.skills || body.rows,
      sourceBlockIds: body.sourceBlockIds,
    });
    return json(res, 201, { ...result, projects: store.listProjects() });
  }

  if (segments[1] === 'blocks' && segments[2]) {
    const blockId = segments[2];
    if (segments[3] === 'fork' && !segments[4] && method === 'POST') {
      const result = engine.forkTaskFromBlock(blockId, body?.input);
      return json(res, 201, result);
    }
    if (segments[3] === 'compacted' && method === 'GET') {
      const compact = store.getBlock(blockId);
      if (!compact) throw Object.assign(new Error('block not found'), { status: 404 });
      if (compact.kind !== 'compact') return json(res, 200, { compact, blocks: [] });
      const archived = store.getCompactedBlocks(compact.id);
      const ids = new Set(archived.map(item => item.id));
      const blocks = archived.map(item => ({
        ...item,
        parentBlockId: item.parentBlockId && ids.has(item.parentBlockId) ? item.parentBlockId : null,
      }));
      return json(res, 200, { compact, blocks });
    }
    if (segments[3] === 'worktree' && !segments[4] && method === 'GET') {
      const block = store.getBlock(blockId);
      if (!block) throw Object.assign(new Error('block not found'), { status: 404 });
      const info = worktrees.getBlockWorktree(block);
      if (!info?.path) throw Object.assign(new Error('worktree not found'), { status: 404 });
      return json(res, 200, info);
    }
    if (!segments[3] && method === 'DELETE') {
      const result = await engine.deleteBlock(blockId);
      result.conversation = store.getConversation(result.conversationId);
      result.projects = store.listProjects();
      return json(res, 200, { ok: true, ...result });
    }
    if (!segments[3] && method === 'GET') {
      const block = store.getBlockDetail(blockId);
      if (!block) throw Object.assign(new Error('block not found'), { status: 404 });
      const prompt = require('./engine/prompt').renderedPromptForBlock(block);
      return json(res, 200, { block, prompt, calls: store.listCalls(blockId, { phase: 'all', includePayload: false }), chainStats: store.getChainStats(blockId) });
    }
    if (segments[3] === 'asks' && !segments[4] && method === 'GET') {
      const block = store.getBlock(blockId);
      if (!block) throw Object.assign(new Error('block not found'), { status: 404 });
      const asks = store.listBlockAsks(blockId, { limit: url.searchParams.get('limit') || 50 });
      return json(res, 200, { blockId, asks });
    }
    if (segments[3] === 'work' && !segments[4] && method === 'GET') {
      const block = store.getBlock(blockId);
      if (!block) throw Object.assign(new Error('block not found'), { status: 404 });
      const result = workIndex.getWork(blockId, {
        mode: url.searchParams.get('mode') || 'summary',
        cursor: Number(url.searchParams.get('cursor')) || 0,
        sourceBlockId: '',
      });
      return json(res, 200, result);
    }
    if (segments[3] === 'archive' && !segments[4] && method === 'POST') {
      const block = store.getBlock(blockId);
      if (!block) throw Object.assign(new Error('block not found'), { status: 404 });
      const conv = store.getConversationRow(block.conversationId);
      const result = workIndex.archiveBlocks(blockId, {
        scope: body?.scope,
        groupId: body?.groupId,
      });
      for (const id of result.blockIds) {
        const updated = store.getBlock(id);
        if (updated) engine.publish({ type: 'block', block: updated });
      }
      engine.publish({ type: 'work-index', projectId: conv?.project_id || '' });
      return json(res, 200, { ok: true, ...result });
    }
    if (segments[3] === 'restore' && !segments[4] && method === 'POST') {
      const block = store.getBlock(blockId);
      if (!block) throw Object.assign(new Error('block not found'), { status: 404 });
      const conv = store.getConversationRow(block.conversationId);
      const result = workIndex.restoreArchive({ blockId, groupId: body?.groupId || '' });
      for (const id of result.blockIds) {
        const updated = store.getBlock(id);
        if (updated) engine.publish({ type: 'block', block: updated });
      }
      engine.publish({ type: 'work-index', projectId: conv?.project_id || '' });
      return json(res, 200, { ok: true, ...result });
    }
    if (segments[3] === 'summary' && segments[4] === 'retry' && method === 'POST') {
      const block = store.getBlock(blockId);
      if (!block || block.kind !== 'task') throw Object.assign(new Error('block not found'), { status: 404 });
      if (!['done', 'error', 'cancelled'].includes(block.status)) {
        throw Object.assign(new Error('only terminal blocks can be summarized'), { status: 409 });
      }
      const pending = store.updateBlock(blockId, { summaryStatus: 'pending', summaryError: null });
      engine.publish({ type: 'block', block: pending });
      summaryJobs.scheduleSummary(blockId);
      return json(res, 200, { ok: true, block: pending });
    }
    if (segments[3] === 'resolve' && method === 'POST') {
      const block = await engine.resolveBlock(blockId, {
        pendingId: body.pendingId,
        decision: body.decision,
        answer: body.answer,
        auto: body.auto,
        action: body.action,
        version: body.version,
        instruction: body.instruction,
        annotations: body.annotations,
      });
      return json(res, 200, { block });
    }
    if (segments[3] === 'pause' && method === 'POST') {
      const block = await engine.pauseBlock(blockId);
      if (!block) throw Object.assign(new Error('block not found'), { status: 404 });
      return json(res, 200, { block, conversation: store.getConversation(block.conversationId) });
    }
    if (segments[3] === 'restart' && method === 'POST') {
      const block = await engine.restartBlock(blockId);
      if (!block) throw Object.assign(new Error('block not found'), { status: 404 });
      return json(res, 200, { block, conversation: store.getConversation(block.conversationId) });
    }
    if (segments[3] === 'redispatch' && method === 'POST') {
      const block = await engine.redispatchBlock(blockId);
      return json(res, 200, { block, conversation: store.getConversation(block.conversationId) });
    }
    if (segments[3] === 'stop-background' && method === 'POST') {
      const result = require('./tools/legacy/process').stopBackgroundBlock(blockId);
      if (!result) throw Object.assign(new Error('background task not found'), { status: 404 });
      return json(res, 200, { ok: true, ...result, projects: store.listProjects() });
    }
    if (segments[3] === 'cancel' && method === 'POST') {
      const block = await engine.cancelBlock(blockId);
      return json(res, 200, { block, conversation: store.getConversation(block.conversationId) });
    }
    if (segments[3] === 'terminate' && method === 'POST') {
      const block = await engine.terminateBlock(blockId);
      return json(res, 200, { block, conversation: block?.conversationId ? store.getConversation(block.conversationId) : null });
    }
    if (segments[3] === 'calls' && method === 'GET') {
      const phase = url.searchParams.get('phase') || 'work';
      // Large model request blobs are only decompressed when explicitly asked.
      const includePayload = url.searchParams.get('payload') === '1';
      return json(res, 200, { calls: store.listCalls(blockId, { phase, includePayload }) });
    }
  }

  // All skills are agent-level. GET/POST require agentId; mutations may omit
  // it and fall back to the skill's owner, but always return that agent's list.
  const skillScope = (url, body, skillId = '') => {
    const rawAgentId = String(url.searchParams.get('agentId') || body?.agentId || '').trim();
    let agentId = rawAgentId;
    if (!agentId && skillId) agentId = store.getSkill(skillId)?.ownerAgentId || '';
    if (!agentId) throw Object.assign(new Error('agentId is required'), { status: 400 });
    const agent = agents.getAgent(agentId);
    if (!agent) throw Object.assign(new Error('agent not found'), { status: 404 });
    return { agentId: agent.id, agent };
  };
  const skillsPayload = scope => ({ skills: store.listSkills(true, { agentId: scope.agentId }) });
  if (pathname === '/api/skills' && method === 'GET') {
    const scope = skillScope(url, null);
    return json(res, 200, { agentId: scope.agentId, skills: store.listSkills(url.searchParams.get('includeDeprecated') === '1', { agentId: scope.agentId }) });
  }
  if (pathname === '/api/skills' && method === 'POST') {
    const scope = skillScope(url, body);
    const requestedId = String(body.id || '').trim() || `skill.${require('node:crypto').randomUUID().slice(0, 8)}`;
    const id = agents.skillIdForNew(scope.agent, requestedId);
    const skill = store.createSkill({
      id, name: body.name, description: body.description, content: body.content, note: body.note,
      agentId: scope.agentId,
    });
    return json(res, 201, { skill, ...skillsPayload(scope) });
  }
  if (segments[1] === 'skills' && segments[2] && segments[3] === 'versions' && method === 'GET') {
    return json(res, 200, { versions: store.listSkillVersions(segments[2]) });
  }
  if (segments[1] === 'skills' && segments[2] && segments[3] === 'deprecate' && method === 'POST') {
    if (require('./agent-defaults').isSummarySkillId(segments[2])) {
      throw Object.assign(new Error('work-summary Skill is required and cannot be deprecated'), { status: 400 });
    }
    const scope = skillScope(url, body, segments[2]);
    const skill = store.deprecateSkill(segments[2]);
    if (!skill) throw Object.assign(new Error('skill not found'), { status: 404 });
    return json(res, 200, { skill, ...skillsPayload(scope) });
  }
  // Atomic string-list operations: add / update / delete one item. Each
  // operation commits one immutable skill version in its own transaction and
  // returns only the owning agent's skill list.
  if (segments[1] === 'skills' && segments[2] && segments[3] === 'items') {
    const skillId = segments[2];
    if (method === 'POST' && segments.length === 4) {
      const scope = skillScope(url, body, skillId);
      const skill = store.addSkillItem(skillId, { text: body.text, index: body.index, note: body.note });
      if (!skill) throw Object.assign(new Error('skill not found'), { status: 404 });
      return json(res, 200, { skill, ...skillsPayload(scope) });
    }
    if ((method === 'PATCH' || method === 'PUT') && segments.length === 5) {
      const scope = skillScope(url, body, skillId);
      const skill = store.updateSkillItem(skillId, segments[4], { text: body.text, note: body.note });
      if (!skill) throw Object.assign(new Error('skill not found'), { status: 404 });
      return json(res, 200, { skill, ...skillsPayload(scope) });
    }
    if (method === 'DELETE' && segments.length === 5) {
      const scope = skillScope(url, body, skillId);
      const skill = store.deleteSkillItem(skillId, segments[4], { note: body.note });
      if (!skill) throw Object.assign(new Error('skill not found'), { status: 404 });
      return json(res, 200, { skill, ...skillsPayload(scope) });
    }
  }
  if (segments[1] === 'skills' && segments[2] && !segments[3]) {
    if (method === 'GET') {
      const skill = store.getSkill(segments[2], url.searchParams.get('version') || undefined);
      if (!skill) throw Object.assign(new Error('skill not found'), { status: 404 });
      return json(res, 200, { skill });
    }
    if (method === 'PUT' || method === 'PATCH') {
      const scope = skillScope(url, body, segments[2]);
      const skill = store.updateSkill(segments[2], {
        name: body.name, description: body.description, content: body.content, note: body.note,
      });
      if (!skill) throw Object.assign(new Error('skill not found'), { status: 404 });
      return json(res, 200, { skill, ...skillsPayload(scope) });
    }
  }
  if (pathname === '/api/tools' && method === 'GET') {
    const rawAgentId = String(url.searchParams.get('agentId') || '').trim();
    if (rawAgentId) {
      const agent = agents.getAgent(rawAgentId);
      if (!agent) throw Object.assign(new Error('agent not found'), { status: 404 });
      // Every Agent shares the complete global tool catalog; on top of that
      // this Agent's own custom Python tools appear under the Agent Tools group.
      const all = [...tools.catalog(), ...agentTools.catalogForAgent(agent.id)];
      return json(res, 200, { agentId: agent.id, tools: all, groups: tools.groupsForEntries(all) });
    }
    return json(res, 200, { tools: tools.catalog(), groups: tools.groups() });
  }
  if (pathname === '/api/agents' && method === 'GET') {
    const projectId = String(url.searchParams.get('projectId') || '').trim();
    if (projectId) {
      const project = store.getProject(projectId);
      if (!project) throw Object.assign(new Error('project not found'), { status: 404 });
      // Defensive: every project always has its fixed Worker + Orchestrator.
      try { agents.ensureProjectAgents(project); } catch (error) { console.error('project agent init failed:', error?.message || error); }
      return json(res, 200, {
        scope: 'project',
        project: { id: project.id, name: project.name, kind: project.kind },
        agents: agents.listAgents(project.id),
      });
    }
    return json(res, 200, { scope: 'system', agents: agents.listAgents() });
  }

  if (pathname === '/api/provider/runtime' && method === 'GET') {
    const info = await providerRuntimeService.ensureProviderRuntime();
    return json(res, 200, { ok: true, url: `${info.baseUrl}/index.html` });
  }
  if (pathname === '/api/provider' && method === 'GET') {
    return json(res, 200, { provider: safeProviderSummary() });
  }
  if (pathname === '/api/settings' && method === 'GET') {
    return json(res, 200, settingsPayload(store.loadSettings()));
  }
  if (pathname === '/api/settings' && method === 'PUT') {
    const current = store.loadSettings();
    const next = { ...current };
    if (body.reasoningEffort !== undefined) next.reasoningEffort = String(body.reasoningEffort || 'low').slice(0, 20) || 'low';
    if (body.apiKey !== undefined) {
      next.apiKey = String(body.apiKey || '').trim();
      try { providerStore.setOpencodeGoKey(next.apiKey); } catch (_) {}
    }
    if (body.githubToken !== undefined) next.githubToken = String(body.githubToken || '').trim();
    if (body.featurePrompts !== undefined) {
      next.featurePrompts = featurePrompts.normalizeFeaturePrompts({
        ...(current.featurePrompts || {}),
        ...(body.featurePrompts && typeof body.featurePrompts === 'object' ? body.featurePrompts : {}),
      });
    }
    store.saveSettings(next);
    return json(res, 200, settingsPayload(next));
  }
  if (pathname === '/api/git-bash/check' && method === 'GET') {
    const github = githubAuth.resolveToken(store.loadSettings());
    return json(res, 200, await shellConfig.checkGitBashLatest({ token: github.token }));
  }

  throw Object.assign(new Error(`API route not found: ${method} ${pathname}`), { status: 404 });
}

module.exports = { createAppServer };
