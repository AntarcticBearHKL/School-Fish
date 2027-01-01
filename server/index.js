'use strict';

const fs = require('node:fs');
const path = require('node:path');
const store = require('./store');
const engine = require('./engine');
const projectLayout = require('./project-layout');
const worktrees = require('./worktrees');
const rhsi = require('./rhsi');
const automation = require('./automation');
const sandbox = require('./sandbox');
const { createAppServer } = require('./app');
const providerRuntimeService = require('./provider-runtime-service');
const pairing = require('./pairing');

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
  const dir = process.env.TMF_DATA_DIR || undefined;
  store.init(dir);
  mark('store.init');
  rhsi.ensure();
  mark('rhsi.ensure');
  require('./agents').ensureAll();
  mark('agents.ensureAll');
  try { require('./tools/legacy/process').reconcileBackgroundBlocks(); } catch (error) { console.error('background reconcile failed:', error?.message || error); }
  mark('reconcileBackground');
  const hasActiveTasks = ['running', 'queued', 'waiting'].some(status => store.listBlocksWithStatus(status).length > 0);
  if (!hasActiveTasks) {
    require('./tools/legacy/chrome').closeOrphanBrowser()
      .then(closed => { if (closed) console.log('Closed orphan Too Many Fish Chrome browser'); })
      .catch(error => console.error('chrome orphan cleanup failed:', error?.message || error));
  }
  const projects = store.listProjects();
  mark('listProjects');
  projectLayout.ensureAllProjectsLayout(projects);
  mark('projectLayout');
  try { require('./branch-migration').migrate(); } catch (error) { console.error('branch naming migration failed:', error?.message || error); }
  mark('branchMigration');
  worktrees.ensureAllProjectWorktrees(projects);
  mark('worktrees');
  try { require('./main-chain').ensureAll(); } catch (error) { console.error('main chain backfill failed:', error?.message || error); }
  mark('mainChain');
  sandbox.pruneOrphanAcls().catch(error => console.error('sandbox ACL cleanup failed:', error?.message || error));
  engine.init();
  mark('engine.init');
  automation.init();
  mark('automation.init');
  try { require('./main-chain').startHeartbeat(); } catch (error) { console.error('main chain heartbeat start failed:', error?.message || error); }
  const port = Number(process.env.TMF_LOCAL_PORT) || 3789;
  const host = process.env.TMF_HOST || '127.0.0.1';
  const server = createAppServer();
  server.listen(port, host, () => {
    mark('listen');
    perfLog('total', Date.now() - bootStart);
    console.log(`Too Many Fish server listening on http://${host}:${port}`);
  });

  // Separate LAN listener for Too Many Fish Mobile. The desktop API stays on 127.0.0.1;
  // this listener requires the pairing token carried by the QR code.
  let lanServer = null;
  if (process.env.TMF_LAN !== '0') {
    try {
      lanServer = createAppServer({ authToken: pairing.token(), apiOnly: true });
      lanServer.on('error', error => console.error('Too Many Fish LAN server error:', error?.message || error));
      lanServer.listen(pairing.lanPort(), '0.0.0.0', () => {
        console.log(`Too Many Fish LAN (mobile) listening on http://0.0.0.0:${pairing.lanPort()}`);
      });
    } catch (error) {
      console.error('Too Many Fish LAN server failed:', error?.message || error);
    }
  }

  providerRuntimeService.ensureProviderRuntime()
    .then(info => console.log(`Provider runtime listening on ${info.baseUrl}`))
    .catch(error => console.error('Provider runtime failed:', error?.message || error));
  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    try { lanServer?.close(); } catch (_) {}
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
