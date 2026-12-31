'use strict';

// Tiny in-process pub/sub used by HTTP SSE subscribers. Nothing domain-specific
// lives here so the engine can be embedded or tested without a server.
const subscribers = new Set();
const PROJECTS_COALESCE_MS = 350;
let projectsTimer = null;
let projectsPending = false;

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

// Project lists are expensive to compute and large to transport. Bursts of
// Block/state events are coalesced into one trailing "projects" event so the
// server computes the list once and clients repaint the sidebar at most once
// per window instead of once per event.
function flushScheduledProjects() {
  if (projectsTimer) {
    clearTimeout(projectsTimer);
    projectsTimer = null;
  }
  if (!projectsPending) return;
  projectsPending = false;
  try {
    const store = require('../store');
    publish({ type: 'projects', projects: store.listProjects() });
  } catch (error) {
    console.error('scheduled projects publish failed:', error?.message || error);
  }
}

function scheduleProjects(delay = PROJECTS_COALESCE_MS) {
  projectsPending = true;
  if (projectsTimer) return;
  projectsTimer = setTimeout(() => {
    projectsTimer = null;
    flushScheduledProjects();
  }, Math.max(0, Number(delay) || PROJECTS_COALESCE_MS));
  try { projectsTimer.unref?.(); } catch (_) {}
}

module.exports = { subscribe, publish, scheduleProjects, flushScheduledProjects };
