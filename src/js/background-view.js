'use strict';

// Background services rendered as the last tab inside the Goal Board view.
// The goal view mounts this module into its Background tab host; the module
// owns loading, stopping and live refresh of the project's background jobs.
(function () {
  const TMF = (window.TMF = window.TMF || {});
  const api = TMF.api;
  const { esc } = TMF.dom;

  let hostEl = null;
  let noticeEl = null;
  let scrollEl = null;
  let visible = false;
  let projectId = '';
  let jobs = [];
  let loaded = false;
  let loading = false;
  let stopping = new Set();
  let seq = 0;
  let refreshTimer = 0;
  let notice = '';
  let renderedHtml = null;

  function currentProjectId() {
    const state = TMF.state?.state || {};
    return String(state.activeProjectId || state.conversation?.projectId || state.projects?.find(p => p.kind !== 'rhsi')?.id || state.projects?.[0]?.id || '');
  }
  function pad2(value) { return String(value).padStart(2, '0'); }
  function fmtTime(ts) {
    const n = Number(ts) || 0;
    if (!n) return '';
    const d = new Date(n);
    if (Number.isNaN(d.getTime())) return '';
    return `${d.getMonth() + 1}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }
  function jobRowHtml(job) {
    const id = String(job.id || '');
    const note = String(job.note || 'Background service');
    const command = String(job.command || '');
    const metaParts = [];
    if (job.pid) metaParts.push(`PID ${job.pid}`);
    if (job.port) metaParts.push(`Port ${job.port}`);
    if (job.cwd) metaParts.push(job.cwd);
    if (job.startedAt) metaParts.push(`Started ${fmtTime(job.startedAt)}`);
    const isStopping = stopping.has(id);
    return `<article class="bg-row" data-job-id="${esc(id)}">
      <span class="bg-dot" aria-hidden="true"></span>
      <div class="bg-main">
        <div class="bg-note">${esc(note)}</div>
        ${command ? `<div class="bg-command" title="${esc(command)}">${esc(command)}</div>` : ''}
        ${metaParts.length ? `<div class="bg-meta">${metaParts.map(part => `<span>${esc(part)}</span>`).join('')}</div>` : ''}
      </div>
      <button class="bg-stop" type="button" data-bg-stop="${esc(id)}"${isStopping ? ' disabled' : ''}>${isStopping ? 'Stopping…' : 'Stop'}</button>
    </article>`;
  }
  function renderHtml() {
    if (!jobs.length) {
      return '<div class="bg-empty"><div class="empty">No background services</div><div class="bg-empty-hint">Long-running services started by Agents appear here and can be inspected or stopped individually.</div></div>';
    }
    return `<div class="bg-list">${jobs.map(jobRowHtml).join('')}</div>`;
  }
  function paint() {
    if (!hostEl) return;
    if (noticeEl) {
      noticeEl.hidden = !notice;
      noticeEl.textContent = notice;
    }
    if (scrollEl) {
      const previousScroll = scrollEl.scrollTop;
      if (loaded) {
        const html = renderHtml();
        if (html !== renderedHtml) {
          renderedHtml = html;
          scrollEl.innerHTML = html;
        }
        scrollEl.scrollTop = previousScroll;
      } else if (!loading && renderedHtml !== '') {
        renderedHtml = '';
        scrollEl.innerHTML = '<div class="empty"></div>';
      }
    }
  }
  async function load(force = false) {
    const pid = currentProjectId();
    if (!visible || !hostEl) return;
    if (!pid) {
      projectId = '';
      loaded = false;
      loading = false;
      jobs = [];
      paint();
      return;
    }
    if (!force && pid === projectId && loaded) { paint(); return; }
    if (pid !== projectId) {
      projectId = pid;
      loaded = false;
      renderedHtml = null;
      jobs = [];
      if (scrollEl) { scrollEl.scrollTop = 0; scrollEl.innerHTML = '<div class="empty">Loading…</div>'; }
    }
    const my = ++seq;
    loading = true;
    try {
      const res = await api.getBackgrounds(pid);
      if (my !== seq || !visible) return;
      jobs = Array.isArray(res?.jobs) ? res.jobs : [];
      loaded = true;
      notice = '';
    } catch (error) {
      if (my !== seq) return;
      if (!loaded) {
        notice = `Failed to load background services: ${error?.message || error}`;
        if (scrollEl) scrollEl.innerHTML = '<div class="empty"></div>';
      }
    } finally {
      if (my === seq) {
        loading = false;
        paint();
      }
    }
  }
  function scheduleRefresh() {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => { if (visible) load(true); }, 180);
  }
  function refresh() {
    if (!visible) return Promise.resolve();
    return load(true);
  }
  function mount(host) {
    if (!host) { unmount(); return; }
    if (hostEl === host) {
      visible = true;
      if (!loaded || projectId !== currentProjectId()) load(false);
      else paint();
      return;
    }
    hostEl = host;
    hostEl.classList.add('background-view', 'gv-bg-view');
    hostEl.innerHTML = '<div class="bgv-notice" hidden></div><div class="bgv-scroll"><div class="empty">Loading…</div></div>';
    noticeEl = hostEl.querySelector('.bgv-notice');
    scrollEl = hostEl.querySelector('.bgv-scroll');
    renderedHtml = null;
    notice = '';
    visible = true;
    if (!hostEl._bgBound) {
      hostEl._bgBound = true;
      hostEl.addEventListener('click', ev => {
        const btn = ev.target.closest?.('[data-bg-stop]');
        if (!btn) return;
        ev.preventDefault();
        stopJob(btn.dataset.bgStop || '');
      });
    }
    const pid = currentProjectId();
    const cached = loaded && projectId === pid;
    if (!cached) {
      projectId = pid;
      loaded = false;
      loading = false;
      jobs = [];
    }
    if (cached) {
      paint();
      load(true);
    } else {
      load(false);
    }
  }
  function unmount() {
    visible = false;
    hostEl = null;
    noticeEl = null;
    scrollEl = null;
  }
  async function stopJob(jobId) {
    const pid = projectId || currentProjectId();
    if (!pid || !jobId || stopping.has(jobId)) return;
    stopping.add(jobId);
    notice = '';
    paint();
    try {
      await api.stopBackgroundJob(pid, jobId);
      jobs = jobs.filter(job => String(job.id || '') !== String(jobId));
    } catch (error) {
      notice = `Failed to stop background service: ${error?.message || error}`;
    } finally {
      stopping.delete(jobId);
      if (visible) load(true);
    }
  }

  TMF.backgroundView = {
    mount,
    unmount,
    refresh,
    isVisible: () => visible,
    onEvent(event) {
      if (!visible || !event) return;
      const pid = currentProjectId();
      if (event.projectId && pid && event.projectId !== pid) return;
      // Only background-service lifecycle changes refresh this panel. Generic
      // streaming Block/Projects traffic is irrelevant to the job list.
      const backgroundChanged = event.type === 'background'
        || (event.type === 'block' && event.block?.kind === 'background')
        || event.type === 'blocks.deleted';
      if (backgroundChanged) scheduleRefresh();
    },
  };
})();
