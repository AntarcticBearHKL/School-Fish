'use strict';

const fs = require('node:fs');
const path = require('node:path');
const store = require('./store');
const engine = require('./engine');
const projectLayout = require('./project-layout');
const worktrees = require('./worktrees');
const rhsi = require('./rhsi');
const automation = require('./automation');
const { createAppServer } = require('./app');
const providerRuntimeService = require('./provider-runtime-service');

function perfLog(label, ms) {
  const entry = { ts: Date.now(), page: 'server', event: label, ms: Math.round(Number(ms) || 0) };
  try {
    const dir = store.dataPath('logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'perf.log'), `${JSON.stringify(entry)}\n`, 'utf8');
  } catch (_) {}
  console.log(`[perf] startup ${label} ${entry.ms}ms`);
}

function start() {
  const bootStart = Date.now();
  let stepStart = bootStart;
  const mark = label => { const now = Date.now(); perfLog(label, now - stepStart); stepStart = now; };
  const dir = process.env.YAH_DATA_DIR || undefined;
  store.init(dir);
  mark('store.init');
  rhsi.ensure();
  mark('rhsi.ensure');
  require('./agent-tools').ensureAll();
  mark('agent-tools.ensureAll');
  try { require('./tools/legacy/process').reconcileBackgroundBlocks(); } catch (error) { console.error('background reconcile failed:', error?.message || error); }
  mark('reconcileBackground');
  const hasActiveTasks = ['running', 'queued', 'waiting'].some(status => store.listBlocksWithStatus(status).length > 0);
  if (!hasActiveTasks) {
    require('./tools/legacy/chrome').closeOrphanBrowser()
      .then(closed => { if (closed) console.log('Closed orphan YAH Chrome browser'); })
      .catch(error => console.error('chrome orphan cleanup failed:', error?.message || error));
  }
  const projects = store.listProjects();
  mark('listProjects');
  projectLayout.ensureAllProjectsLayout(projects);
  mark('projectLayout');
  worktrees.ensureAllProjectWorktrees(projects);
  mark('worktrees');
  engine.init();
  mark('engine.init');
  automation.init();
  mark('automation.init');
  const port = Number(process.env.YAH_LOCAL_PORT) || 3789;
  const host = process.env.YAH_HOST || '127.0.0.1';
  const server = createAppServer();
  server.listen(port, host, () => {
    mark('listen');
    perfLog('total', Date.now() - bootStart);
    console.log(`YAH server listening on http://${host}:${port}`);
  });
  providerRuntimeService.ensureProviderRuntime()
    .then(info => console.log(`Provider runtime listening on ${info.baseUrl}`))
    .catch(error => console.error('Provider runtime failed:', error?.message || error));
  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    server.close(() => {
      Promise.resolve(providerRuntimeService.stopProviderRuntime()).finally(() => {
        try { store.close(); } catch (_) {}
        process.exit(0);
      });
    });
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return server;
}

if (require.main === module) start();

module.exports = { start };
