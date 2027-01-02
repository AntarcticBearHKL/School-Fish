'use strict';

// Main-window project goal board view. The board is shared by all workspaces
// of the project. Pull Requests, Requirements, Goals and Background are switched
// with horizontal tabs so each section gets the full panel height. Requirements
// (active and completed together) are sorted newest first, shown as compact
// two-line rows that start collapsed, and older ones load via Load more.
//
// Opening the Goal Board is always instant: the last known board is hydrated
// from the shared cache synchronously, painted before the network refresh even
// starts, and refreshed in the background without clearing the visible board.
(function () {
  const TMF = (window.TMF = window.TMF || {});
  const api = TMF.api;
  const cache = TMF.goalBoardCache;

  const viewEl = document.getElementById('goal-view');
  const projEl = document.getElementById('gv-proj');
  const noticeEl = document.getElementById('gv-notice');
  const scrollEl = document.getElementById('gv-scroll');
  const refreshBtn = document.getElementById('gv-refresh');
  const statReqEl = document.getElementById('gv-stat-req');
  const statGoalEl = document.getElementById('gv-stat-goal');

  const PAGE_SIZE = 12;
  const PREFETCH_FRESH_MS = 1000;
  const REFRESH_DEBOUNCE_MS = 160;

  const TAB_KEY = 'tmf.goalView.tab';
  const TAB_KEYS = ['merges', 'requirements', 'goals', 'backgrounds'];
  let activeTab = 'requirements';
  try {
    const savedTab = localStorage.getItem(TAB_KEY) || '';
    if (TAB_KEYS.includes(savedTab)) activeTab = savedTab;
  } catch (_) {}
  function saveTab() {
    try { localStorage.setItem(TAB_KEY, activeTab); } catch (_) {}
  }
  function setActiveTab(tab) {
    if (!TAB_KEYS.includes(tab) || tab === activeTab) return;
    activeTab = tab;
    saveTab();
    if (scrollEl) scrollEl.scrollTop = 0;
    paint();
  }

  // Requirements start collapsed; only explicitly expanded requirement ids are
  // remembered in localStorage.
  const EXPANDED_REQS_KEY = 'tmf.goalView.expandedReqs';
  const expandedReqs = new Set();
  try {
    const saved = JSON.parse(localStorage.getItem(EXPANDED_REQS_KEY) || '[]');
    if (Array.isArray(saved)) saved.forEach(id => { if (typeof id === 'string' && id) expandedReqs.add(id); });
  } catch (_) {}
  function saveExpandedReqs() {
    try { localStorage.setItem(EXPANDED_REQS_KEY, JSON.stringify([...expandedReqs])); } catch (_) {}
  }
  function toggleReqExpanded(reqId) {
    const id = String(reqId || '').trim();
    if (!id) return;
    if (expandedReqs.has(id)) expandedReqs.delete(id);
    else expandedReqs.add(id);
    saveExpandedReqs();
    paint();
  }

  function emptyBoard() {
    return {
      requirements: [],
      requirementsTotal: 0,
      requirementsOffset: 0,
      requirementsLimit: PAGE_SIZE,
      requirementsHasMore: false,
      requirementRefs: [],
      activeGoals: [],
      goals: [],
      reports: [],
      conversations: {},
      mergeRequests: [],
      requirementMerges: [],
    };
  }

  let visible = false;
  let projectId = '';
  let board = emptyBoard();
  let loaded = false;
  let loading = false;
  let loadingMore = false;
  let loadingPid = '';
  let seq = 0;
  let refreshTimer = 0;
  let notice = '';
  let renderedHtml = null;
  const prefetching = new Map();

  function currentProjectId() {
    const state = TMF.state?.state || {};
    return String(state.activeProjectId || state.conversation?.projectId || state.projects?.find(p => p.kind !== 'rhsi')?.id || state.projects?.[0]?.id || '');
  }
  function projectNameOf(pid) {
    const project = (TMF.state?.state?.projects || []).find(item => item.id === pid);
    return project?.name || '';
  }
  function normalizeBoard(res) {
    const requirements = Array.isArray(res?.requirements) ? res.requirements : [];
    return {
      ...emptyBoard(),
      requirements,
      requirementsTotal: Number(res?.requirementsTotal) || requirements.length,
      requirementsOffset: Number(res?.requirementsOffset) || 0,
      requirementsLimit: Number(res?.requirementsLimit) || PAGE_SIZE,
      requirementsHasMore: res?.requirementsHasMore === true,
      requirementRefs: Array.isArray(res?.requirementRefs) ? res.requirementRefs : [],
      activeGoals: Array.isArray(res?.activeGoals) ? res.activeGoals : [],
      goals: Array.isArray(res?.goals) ? res.goals : [],
      reports: Array.isArray(res?.reports) ? res.reports : [],
      conversations: res?.conversations && typeof res.conversations === 'object' ? { ...res.conversations } : {},
      mergeRequests: Array.isArray(res?.mergeRequests) ? res.mergeRequests : [],
      requirementMerges: Array.isArray(res?.requirementMerges) ? res.requirementMerges : [],
    };
  }
  function syncProjectName(pid, fallback = '') {
    if (!projEl) return;
    const name = fallback || projectNameOf(pid) || cache?.get(pid)?.projectName || '';
    projEl.textContent = name;
    projEl.hidden = !name;
  }
  function storeBoard(pid, res, meta = {}) {
    if (!pid || !res) return;
    const normalized = normalizeBoard(res);
    cache?.set(pid, normalized, { projectName: meta.projectName || projectNameOf(pid) });
    return normalized;
  }
  function hydrateFromCache(pid) {
    const entry = cache?.get(pid);
    if (!entry?.board) return false;
    board = normalizeBoard(entry.board);
    loaded = true;
    loadingMore = false;
    notice = '';
    syncProjectName(pid, entry.projectName);
    return true;
  }
  function updateStats() {
    const total = Number(board.requirementsTotal) || (Array.isArray(board.requirements) ? board.requirements.length : 0);
    const goals = Array.isArray(board.goals) ? board.goals : [];
    if (statReqEl) statReqEl.textContent = `${total} requirements`;
    if (statGoalEl) statGoalEl.textContent = `${goals.length} goals`;
  }
  function renderHtml() {
    const renderer = TMF.goalBoardRender;
    if (!renderer) return '<div class="empty">Goal Board renderer unavailable</div>';
    return renderer.renderHtml(board, {
      activeTab,
      expandedReqs,
      loadingMore,
      loading: loading && !loaded,
      includeBackground: true,
    });
  }
  function syncBackgroundHost() {
    if (!scrollEl) return;
    if (activeTab === 'backgrounds') {
      const host = scrollEl.querySelector('#gv-bg-host');
      if (host) TMF.backgroundView?.mount?.(host);
    } else {
      TMF.backgroundView?.unmount?.();
    }
  }
  function paint() {
    if (!viewEl) return;
    if (noticeEl) {
      noticeEl.hidden = !notice;
      noticeEl.textContent = notice;
    }
    updateStats();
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
    syncBackgroundHost();
  }
  async function loadMoreRequirements() {
    if (loadingMore || !board.requirementsHasMore) return;
    const pid = projectId || currentProjectId();
    if (!pid) return;
    loadingMore = true;
    paint();
    try {
      const offset = (board.requirements || []).length;
      const res = await api.getGoalRequirements(pid, { offset, limit: PAGE_SIZE });
      if (pid !== projectId) return;
      const more = Array.isArray(res?.requirements) ? res.requirements : [];
      board.requirements = [...(board.requirements || []), ...more];
      board.requirementsTotal = Number(res?.requirementsTotal) || board.requirementsTotal;
      board.requirementsHasMore = res?.requirementsHasMore === true;
      board.conversations = { ...(board.conversations || {}), ...(res?.conversations || {}) };
      notice = '';
      cache?.set(pid, normalizeBoard(board), { projectName: projectNameOf(pid) });
    } catch (error) {
      if (pid === projectId) notice = `Failed to load older requirements: ${error?.message || error}`;
    } finally {
      loadingMore = false;
      paint();
    }
  }

  function prefetch(pid = currentProjectId(), force = false) {
    const id = String(pid || '').trim();
    if (!id) return Promise.resolve();
    if (!force) {
      const entry = cache?.get(id);
      if (entry && Date.now() - (Number(entry.savedAt) || 0) < PREFETCH_FRESH_MS) return Promise.resolve(entry);
    }
    if (visible && projectId === id && loading && loadingPid === id) return Promise.resolve();
    if (prefetching.has(id)) return prefetching.get(id);
    const task = api.getGoals(id, { limit: PAGE_SIZE, offset: 0 })
      .then(res => {
        if (!res) return;
        storeBoard(id, res, { projectName: res?.projectName });
        // Only swap data into the visible panel when the user is not loading
        // more pages or already awaiting a full refresh.
        if (visible && projectId === id && loaded && !loading && (board.requirements || []).length <= PAGE_SIZE) {
          board = normalizeBoard(res);
          renderedHtml = null;
          notice = '';
          syncProjectName(id, res?.projectName);
          paint();
        }
      })
      .catch(() => {})
      .finally(() => { prefetching.delete(id); });
    prefetching.set(id, task);
    return task;
  }

  function prefetchAll() {
    const projects = (TMF.state?.state?.projects || []).filter(project => project && project.kind !== 'rhsi' && project.id);
    projects.forEach((project, index) => {
      window.setTimeout(() => { prefetch(project.id); }, index * 40);
    });
  }

  async function load(force = false) {
    if (!visible) return;
    const pid = currentProjectId();
    if (!pid) {
      projectId = '';
      loaded = false;
      loading = false;
      loadingMore = false;
      loadingPid = '';
      board = emptyBoard();
      renderedHtml = null;
      notice = '';
      if (projEl) projEl.hidden = true;
      paint();
      return;
    }
    const switched = pid !== projectId;
    if (switched) {
      projectId = pid;
      loaded = false;
      loading = false;
      loadingMore = false;
      loadingPid = '';
      renderedHtml = null;
      board = emptyBoard();
      notice = '';
      if (scrollEl) {
        scrollEl.scrollTop = 0;
        scrollEl.innerHTML = '<div class="empty">Loading…</div>';
      }
      if (hydrateFromCache(pid)) paint();
      else syncProjectName(pid);
    } else if (!loaded && hydrateFromCache(pid)) {
      paint();
    }
    if (loading && loadingPid === pid && !force) return;
    const my = ++seq;
    loading = true;
    loadingPid = pid;
    try {
      const keepLoaded = (board.requirements || []).length;
      const limit = Math.max(PAGE_SIZE, Math.min(100, keepLoaded || PAGE_SIZE));
      const res = await api.getGoals(pid, { limit, offset: 0 });
      storeBoard(pid, res, { projectName: res?.projectName || projectNameOf(pid) });
      if (my !== seq || !visible || pid !== projectId) return;
      board = normalizeBoard(res);
      loaded = true;
      loadingMore = false;
      renderedHtml = null;
      notice = '';
      syncProjectName(pid, res?.projectName);
    } catch (error) {
      if (my !== seq) return;
      if (!loaded) {
        notice = `Failed to load goal board: ${error?.message || error}`;
        if (scrollEl) scrollEl.innerHTML = '<div class="empty"></div>';
      }
    } finally {
      if (my === seq) {
        loading = false;
        loadingPid = '';
        paint();
      }
    }
  }
  function scheduleRefresh() {
    if (refreshTimer) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = 0;
      const pid = currentProjectId();
      if (!pid) return;
      if (visible) load(true);
      else prefetch(pid, true);
    }, REFRESH_DEBOUNCE_MS);
  }
  function render(force = false) {
    if (!visible) return;
    return load(force === true);
  }
  function refresh() { return load(true); }
  function setVisible(next) {
    const on = !!next;
    const changed = visible !== on;
    visible = on;
    if (viewEl) viewEl.hidden = !visible;
    if (!visible) TMF.backgroundView?.unmount?.();
    if (visible && (changed || !loaded)) load(false);
  }
  function sync() {
    const pid = currentProjectId();
    if (!pid) {
      if (visible) load(false);
      return;
    }
    if (visible) {
      if (pid !== projectId || !loaded) load(false);
    } else {
      prefetch(pid);
    }
  }
  refreshBtn?.addEventListener('click', () => {
    refreshBtn.classList.add('spin');
    setTimeout(() => refreshBtn.classList.remove('spin'), 360);
    if (visible) load(true);
  });
  scrollEl?.addEventListener('click', ev => {
    const tabBtn = ev.target?.closest?.('[data-gv-tab]');
    if (tabBtn) {
      ev.preventDefault();
      setActiveTab(tabBtn.dataset.gvTab || '');
      return;
    }
    const reqFoldBtn = ev.target?.closest?.('[data-req-fold]');
    if (reqFoldBtn) {
      ev.preventDefault();
      toggleReqExpanded(reqFoldBtn.dataset.reqFold);
      return;
    }
    const moreBtn = ev.target?.closest?.('[data-gv-load-more]');
    if (moreBtn) {
      ev.preventDefault();
      loadMoreRequirements();
      return;
    }
  });

  setInterval(() => {
    if (visible) TMF.dom.refreshElapsedTimes(scrollEl);
  }, 1000);

  TMF.goalView = {
    render,
    refresh,
    setVisible,
    sync,
    prefetch,
    prefetchAll,
    isVisible: () => visible,
    onEvent(event) {
      const pid = currentProjectId();
      if (event?.projectId && pid && event.projectId !== pid) return;
      if (!pid) return;
      scheduleRefresh();
    },
  };
})();
