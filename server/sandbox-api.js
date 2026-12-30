'use strict';

// Host-only sandbox endpoints used by the chain header UI. Sandboxed processes
// run as AppContainer tokens and cannot reach this API for policy changes.
const store = require('./store');
const sandbox = require('./sandbox');

function json(res, status, data) {
  const payload = JSON.stringify(data ?? null);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(payload);
}

function sendError(res, error) {
  json(res, Number(error?.status) || 400, { error: String(error?.message || error || 'request failed') });
}

async function handle({ res, method, pathname, url, body }) {
  if (pathname !== '/api/sandbox' && !pathname.startsWith('/api/sandbox/')) return false;
  try {
    if (method === 'GET' && pathname === '/api/sandbox/status') {
      const query = {
        chainId: url.searchParams.get('chainId') || '',
        blockId: url.searchParams.get('blockId') || '',
        conversationId: url.searchParams.get('conversationId') || '',
        projectId: url.searchParams.get('projectId') || '',
      };
      return json(res, 200, sandbox.status(query));
    }
    if (method === 'POST' && pathname === '/api/sandbox/network') {
      const result = sandbox.setNetworkMode(body || {});
      return json(res, 200, result);
    }
    if (method === 'POST' && pathname === '/api/sandbox/readonly') {
      const result = sandbox.addReadonlyPath(body || {});
      return json(res, 200, result);
    }
    if (method === 'POST' && pathname === '/api/sandbox/readonly/remove') {
      const result = await sandbox.removeReadonlyPath(body || {});
      return json(res, 200, result);
    }
    if (method === 'GET' && pathname === '/api/sandbox/events') {
      const events = store.listSandboxEvents({
        chainId: url.searchParams.get('chainId') || '',
        blockId: url.searchParams.get('blockId') || '',
        type: url.searchParams.get('type') || '',
        limit: Number(url.searchParams.get('limit')) || 100,
      });
      return json(res, 200, { events, count: events.length });
    }
    return json(res, 404, { error: 'sandbox endpoint not found' });
  } catch (error) {
    return sendError(res, error);
  }
}

module.exports = { handle };
