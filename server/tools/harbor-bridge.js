'use strict';

// Harbor bridge client used by Blocks whose inputMeta.harbor is set.
// Executes shell and file operations through a small HTTP bridge owned by the
// Harbor Agent process, so the task filesystem lives in the task container
// while YAH keeps owning the Block process/trace and frontend events.
const { truncate } = require('./common');

function harborConfig(ctx) {
  const h = ctx?.harbor;
  if (!h || typeof h !== 'object') return null;
  const url = String(h.url || '').trim().replace(/\/+$/, '');
  if (!url) return null;
  return {
    url,
    token: String(h.token || ''),
    workspace: String(h.workspace || '/app').trim() || '/app',
    task: String(h.task || '').trim(),
  };
}

function isHarbor(ctx) {
  return !!harborConfig(ctx);
}

async function bridgeCall(ctx, op, payload = {}) {
  const cfg = harborConfig(ctx);
  if (!cfg) throw new Error('harbor bridge is not configured for this block');
  const controller = new AbortController();
  const parentSignal = ctx?.signal && typeof ctx.signal.addEventListener === 'function' ? ctx.signal : null;
  let onAbort = null;
  if (parentSignal) {
    if (parentSignal.aborted) controller.abort();
    else {
      onAbort = () => controller.abort();
      parentSignal.addEventListener('abort', onAbort, { once: true });
    }
  }
  try {
    const headers = { 'content-type': 'application/json' };
    if (cfg.token) headers.authorization = `Bearer ${cfg.token}`;
    const res = await fetch(`${cfg.url}/tool`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ op, ...(payload || {}) }),
      signal: controller.signal,
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (_) { data = null; }
    if (!res.ok || !data || data.ok === false) {
      const message = data?.error || `harbor bridge HTTP ${res.status}${text ? `: ${text.slice(0, 300)}` : ''}`;
      throw new Error(message);
    }
    return data.result === undefined ? data : data.result;
  } catch (error) {
    if (error?.name === 'AbortError' || parentSignal?.aborted) throw new Error('Operation aborted');
    throw error;
  } finally {
    if (parentSignal && onAbort) {
      try { parentSignal.removeEventListener('abort', onAbort); } catch (_) {}
    }
  }
}

function parseTimeoutMs(args = {}) {
  if (args?.timeoutMs != null && args.timeoutMs !== '') {
    const value = Number(args.timeoutMs);
    return Number.isFinite(value) && value > 0 ? value : 0;
  }
  if (args?.timeout != null && args.timeout !== '') {
    const value = Number(args.timeout);
    const ms = value > 0 && value < 1000 ? value * 1000 : value;
    return Number.isFinite(ms) && ms > 0 ? ms : 0;
  }
  return 0;
}

async function runHarborShell(commands, { workdir = '', timeoutMs = 0 } = {}, ctx) {
  const startedAt = Date.now();
  const result = await bridgeCall(ctx, 'shell', { commands, workdir, timeoutMs });
  const rows = Array.isArray(result?.results) ? result.results : [];
  if (rows.length === 1) {
    const row = rows[0] || {};
    if (row.error && row.returnCode == null) throw new Error(row.error);
    return truncate(`exit ${row.returnCode ?? -1}\n${row.output || ''}`);
  }
  const subResults = rows.map((row, index) => {
    const command = String(row.command ?? commands[index] ?? '');
    if (row.error) {
      return {
        command,
        ok: false,
        output: '',
        error: String(row.error),
        errorKind: 'tool_error',
        durationMs: Math.max(0, Number(row.durationMs) || 0),
      };
    }
    return {
      command,
      ok: true,
      output: truncate(`exit ${row.returnCode ?? -1}\n${row.output || ''}`),
      durationMs: Math.max(0, Number(row.durationMs) || 0),
    };
  });
  const text = subResults.map((row, index) => {
    const head = `[${index + 1}/${subResults.length}] ${row.command}`;
    return `${head}\n${row.ok ? row.output : `shell error: ${row.error}`}`;
  }).join('\n\n');
  return {
    __yahShellBatch: true,
    text: truncate(text),
    subResults,
    durationMs: Math.max(0, Number(result?.durationMs) || (Date.now() - startedAt)),
  };
}

module.exports = {
  harborConfig,
  isHarbor,
  bridgeCall,
  parseTimeoutMs,
  runHarborShell,
};
