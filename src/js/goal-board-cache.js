'use strict';

// Shared Goal Board cache. Memory keeps every project's latest board so the
// main panel can paint synchronously; localStorage lets the main panel show the
// last known board immediately on boot and lets the detached Goal Board window
// open with content already in place before any network response arrives.
(function () {
  const TMF = (window.TMF = window.TMF || {});
  const PREFIX = 'tmf.goalBoard.cache.';
  const INDEX_KEY = 'tmf.goalBoard.cache.index';
  const MAX_PROJECTS = 8;
  const VERSION = 1;
  const memory = new Map();
  let storageOk = true;

  function normalizeId(projectId) {
    return String(projectId || '').trim();
  }
  function keyFor(projectId) {
    return PREFIX + projectId;
  }
  function normalizeEntry(entry) {
    if (!entry || typeof entry !== 'object' || entry.v !== VERSION) return null;
    if (!entry.board || typeof entry.board !== 'object') return null;
    return entry;
  }
  function readStorage(projectId) {
    if (!storageOk) return null;
    try {
      const raw = localStorage.getItem(keyFor(projectId));
      if (!raw) return null;
      const entry = normalizeEntry(JSON.parse(raw));
      if (!entry) {
        try { localStorage.removeItem(keyFor(projectId)); } catch (_) {}
        return null;
      }
      return entry;
    } catch (_) {
      return null;
    }
  }
  function rememberInIndex(projectId) {
    if (!storageOk) return;
    try {
      const saved = JSON.parse(localStorage.getItem(INDEX_KEY) || '[]');
      const list = Array.isArray(saved)
        ? saved.filter(id => typeof id === 'string' && id && id !== projectId)
        : [];
      list.unshift(projectId);
      const keep = list.slice(0, MAX_PROJECTS);
      for (const drop of list.slice(MAX_PROJECTS)) {
        try { localStorage.removeItem(keyFor(drop)); } catch (_) {}
      }
      localStorage.setItem(INDEX_KEY, JSON.stringify(keep));
    } catch (_) {}
  }

  function get(projectId) {
    const id = normalizeId(projectId);
    if (!id) return null;
    if (memory.has(id)) return memory.get(id);
    const stored = readStorage(id);
    if (stored) memory.set(id, stored);
    return stored || null;
  }

  function set(projectId, board, meta = {}) {
    const id = normalizeId(projectId);
    if (!id || !board || typeof board !== 'object') return;
    const previous = memory.get(id);
    const entry = {
      v: VERSION,
      savedAt: Date.now(),
      projectName: String(meta.projectName || previous?.projectName || ''),
      board,
    };
    memory.set(id, entry);
    if (!storageOk) return;
    try {
      localStorage.setItem(keyFor(id), JSON.stringify(entry));
      rememberInIndex(id);
    } catch (_) {
      // Quota or privacy errors are non-fatal: the in-memory cache still makes
      // the current window instant, and the detached window falls back to API.
      try { localStorage.removeItem(keyFor(id)); } catch (__) {}
    }
  }

  function remove(projectId) {
    const id = normalizeId(projectId);
    if (!id) return;
    memory.delete(id);
    try { localStorage.removeItem(keyFor(id)); } catch (_) {}
  }

  TMF.goalBoardCache = {
    get,
    set,
    remove,
    has: projectId => !!get(projectId),
  };
})();
