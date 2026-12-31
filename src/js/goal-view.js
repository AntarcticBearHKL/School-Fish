'use strict';

// Main-window project goal board view. The board is shared by all workspaces
// of the project. Requirements (active and completed together) are sorted
// newest first, shown as compact two-line rows that start collapsed, and older
// requirements load only when the user clicks Load more. Merge requests from
// the Main Chain queue appear in their own section.
(function () {
  const YAH = (window.YAH = window.YAH || {});
  const api = YAH.api;

  const viewEl = document.getElementById('goal-view');
  const projEl = document.getElementById('gv-proj');
  const noticeEl = document.getElementById('gv-notice');
  const scrollEl = document.getElementById('gv-scroll');
  const refreshBtn = document.getElementById('gv-refresh');
  const statReqEl = document.getElementById('gv-stat-req');
  const statGoalEl = document.getElementById('gv-stat-goal');

  const PAGE_SIZE = 12;

  const FOLD_KEY = 'yah.goalView.folds';
  let folded = { merges: false, requirements: false, goals: false };
  try {
    const saved = JSON.parse(localStorage.getItem(FOLD_KEY) || '{}');
    if (saved && typeof saved === 'object') {
      folded = {
        merges: !!saved.merges,
        requirements: !!saved.requirements,
        goals: !!saved.goals,
      };
    }
  } catch (_) {}
  function saveFolds() {
    try { localStorage.setItem(FOLD_KEY, JSON.stringify(folded)); } catch (_) {}
  }

  // Requirements start collapsed; only explicitly expanded requirement ids are
  // remembered in localStorage.
  const EXPANDED_REQS_KEY = 'yah.goalView.expandedReqs';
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
  let seq = 0;
  let refreshTimer = 0;
  let notice = '';
  let renderedHtml = null;

  function currentProjectId() {
    const state = YAH.state?.state || {};
    return String(state.activeProjectId || state.conversation?.projectId || state.projects?.find(p => p.kind !== 'rhsi')?.id || state.projects?.[0]?.id || '');
  }
  function applyBoardPayload(res, keepLoaded = false) {
    const requirements = Array.isArray(res?.requirements) ? res.requirements : [];
    const base = keepLoaded ? board : emptyBoard();
    return {
      ...base,
      requirements,
      requirementsTotal: Number(res?.requirementsTotal) || requirements.length,
      requirementsOffset: Number(res?.requirementsOffset) || 0,
      requirementsLimit: Number(res?.requirementsLimit) || PAGE_SIZE,
      requirementsHasMore: res?.requirementsHasMore === true,
      requirementRefs: Array.isArray(res?.requirementRefs) ? res.requirementRefs : (base.requirementRefs || []),
      activeGoals: Array.isArray(res?.activeGoals) ? res.activeGoals : (base.activeGoals || []),
      goals: Array.isArray(res?.goals) ? res.goals : (base.goals || []),
      reports: Array.isArray(res?.reports) ? res.reports : (base.reports || []),
      conversations: { ...(base.conversations || {}), ...(res?.conversations || {}) },
      mergeRequests: Array.isArray(res?.mergeRequests) ? res.mergeRequests : (base.mergeRequests || []),
      requirementMerges: Array.isArray(res?.requirementMerges) ? res.requirementMerges : (base.requirementMerges || []),
    };
  }
  function updateStats() {
    const total = Number(board.requirementsTotal) || (Array.isArray(board.requirements) ? board.requirements.length : 0);
    const goals = Array.isArray(board.goals) ? board.goals : [];
    if (statReqEl) statReqEl.textContent = `${total} requirements`;
    if (statGoalEl) statGoalEl.textContent = `${goals.length} goals`;
  }
  function renderHtml() {
    const renderer = YAH.goalBoardRender;
    if (!renderer) return '<div class="empty">Goal Board renderer unavailable</div>';
    return renderer.renderHtml(board, {
      folded,
      expandedReqs,
      loadingMore,
      loading: loading && !loaded,
    });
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
        scrollEl.innerHTML = '<div class="empty">—</div>';
      }
    }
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
    } catch (error) {
      if (pid === projectId) notice = `Failed to load older requirements: ${error?.message || error}`;
    } finally {
      loadingMore = false;
      paint();
    }
  }
  async function load(force = false) {
    const pid = currentProjectId();
    if (!visible) return;
    if (!pid) {
      projectId = '';
      loaded = false;
      loading = false;
      board = emptyBoard();
      if (projEl) projEl.hidden = true;
      paint();
      return;
    }
    const keepLoaded = pid === projectId ? (board.requirements || []).length : 0;
    if (!force && pid === projectId && loaded) { paint(); return; }
    if (pid !== projectId) {
      projectId = pid;
      loaded = false;
      loadingMore = false;
      renderedHtml = null;
      board = emptyBoard();
      if (scrollEl) { scrollEl.scrollTop = 0; scrollEl.innerHTML = '<div class="empty">Loading…</div>'; }
    }
    const my = ++seq;
    loading = true;
    try {
      const limit = Math.max(PAGE_SIZE, Math.min(100, keepLoaded || PAGE_SIZE));
      const res = await api.getGoals(pid, { limit, offset: 0 });
      if (my !== seq || !visible) return;
      board = applyBoardPayload(res, false);
      loaded = true;
      loadingMore = false;
      renderedHtml = null;
      notice = '';
      const project = (YAH.state?.state?.projects || []).find(item => item.id === pid);
      if (projEl) {
        projEl.textContent = project?.name || '';
        projEl.hidden = !project?.name;
      }
    } catch (error) {
      if (my !== seq) return;
      if (!loaded) {
        notice = `Failed to load goal board: ${error?.message || error}`;
        if (scrollEl) scrollEl.innerHTML = '<div class="empty">—</div>';
      }
    } finally {
      if (my === seq) {
        loading = false;
        paint();
      }
    }
  }
  function scheduleRefresh() {
    if (refreshTimer) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = 0;
      if (visible) load(true);
    }, 180);
  }
  function render(force = false) {
    if (!visible) return;
    return load(force === true);
  }
  function refresh() { return load(true); }
  function setVisible(next) {
    visible = !!next;
    if (viewEl) viewEl.hidden = !visible;
    if (visible) load(false);
  }
  function sync() {
    if (!visible) return;
    const pid = currentProjectId();
    if (pid !== projectId) load(false);
  }
  refreshBtn?.addEventListener('click', () => {
    refreshBtn.classList.add('spin');
    setTimeout(() => refreshBtn.classList.remove('spin'), 360);
    if (visible) load(true);
  });
  scrollEl?.addEventListener('click', ev => {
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
    const btn = ev.target?.closest?.('[data-gv-fold]');
    if (!btn) return;
    const key = btn.dataset.gvFold;
    if (!key || !Object.prototype.hasOwnProperty.call(folded, key)) return;
    ev.preventDefault();
    folded[key] = !folded[key];
    saveFolds();
    paint();
  });

  setInterval(() => {
    if (visible) YAH.dom.refreshElapsedTimes(scrollEl);
  }, 1000);

  YAH.goalView = {
    render,
    refresh,
    setVisible,
    sync,
    isVisible: () => visible,
    onEvent(event) {
      if (!visible) return;
      const pid = currentProjectId();
      if (event?.projectId && pid && event.projectId !== pid) return;
      scheduleRefresh();
    },
  };
})();
