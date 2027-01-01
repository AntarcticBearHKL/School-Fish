'use strict';

// Lightweight page-open performance monitor shared by the main window and all
// child windows. Marks are relative to script evaluation start and are sent to
// the Electron main process (window:perf-report / window:content-ready), which
// appends them to data/logs/perf.log.
(function () {
  const TMF = (window.TMF = window.TMF || {});
  const start = performance.now();
  const marks = [];
  const params = new URLSearchParams(location.search);
  const file = (location.pathname.split('/').pop() || 'index.html').replace(/\.html$/i, '') || 'index';
  const pageName = params.get('window') || (file === 'index' ? 'main' : file);

  function round(value) {
    return Math.round((Number(value) || 0) * 10) / 10;
  }
  function since() {
    return round(performance.now() - start);
  }
  function mark(name, extra) {
    const entry = { name: String(name || ''), ms: since() };
    if (extra !== undefined && extra !== null) entry.extra = extra;
    marks.push(entry);
    return entry;
  }
  function paint(name = 'first-paint') {
    if (typeof requestAnimationFrame !== 'function') return;
    requestAnimationFrame(() => requestAnimationFrame(() => mark(name)));
  }
  function report(extra) {
    const payload = { page: pageName, totalMs: since(), marks: marks.slice(), extra: extra || null };
    try { window.tmf?.perfReport?.(payload); } catch (_) {}
    return payload;
  }
  function event(name, ms, extra) {
    const payload = { page: pageName, event: String(name || ''), ms: round(ms), extra: extra || null };
    try { window.tmf?.perfReport?.(payload); } catch (_) {}
    return payload;
  }
  function contentReady(extra) {
    mark('content-ready');
    const payload = { page: pageName, totalMs: since(), marks: marks.slice(), extra: extra || null };
    try { window.tmf?.contentReady?.(payload); } catch (_) {}
    return payload;
  }

  TMF.perf = { page: pageName, mark, paint, report, event, contentReady, since, marks };
  mark('script-start');
})();
