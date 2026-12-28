'use strict';

// Tiny in-process pub/sub used by HTTP SSE subscribers. Nothing domain-specific
// lives here so the engine can be embedded or tested without a server.
const subscribers = new Set();

function subscribe(fn) {
  if (typeof fn !== 'function') return () => {};
  subscribers.add(fn);
  return () => subscribers.delete(fn);
}

function publish(event) {
  if (!event || !event.type) return;
  const payload = { ...event, ts: event.ts || Date.now() };
  for (const fn of [...subscribers]) {
    try { fn(payload); } catch (error) { console.error('event subscriber failed', error); }
  }
}

module.exports = { subscribe, publish };
