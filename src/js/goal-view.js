'use strict';

// Main-window project goal board view. The board is shared by all workspaces
// of the project and has three collapsible sections:
//   - Requirements: unfinished requirements with all their goals nested under them;
//   - Archived: finished requirements sorted by completion time, loaded page by page;
//   - Goals: all unfinished goals across the project for chains to pick work from.
// The layout is flat and card-free; backgrounds are solid pure white.
(function () {
  const YAH = (window.YAH = window.YAH || {});
  const api = YAH.api;
  const { esc } = YAH.dom;

  const viewEl = document.getElementById('goal-view');
  const projEl = document.getElementById('gv-proj');
  const noticeEl = document.getElementById('gv-notice');
  const scrollEl = document.getElementById('gv-scroll');
  const refreshBtn = document.getElementById('gv-refresh');
  const statReqEl = document.getElementById('gv-stat-req');
  const statGoalEl = document.getElementById('gv-stat-goal');

  const FOLD_KEY = 'yah.goalView.folds';
  let folded = { requirements: false, goals: false, archived: true };
  try {
    const saved = JSON.parse(localStorage.getItem(FOLD_KEY) || '{}');
    if (saved && typeof saved === 'object') {
      folded = {
        requirements: !!saved.requirements,
        goals: !!saved.goals,
        archived: saved.archived === undefined ? true : !!saved.archived,
      };
    }
  } catch (_) {}
  function saveFolds() {
    try { localStorage.setItem(FOLD_KEY, JSON.stringify(folded)); } catch (_) {}
  }
  const COLLAPSED_REQS_KEY = 'yah.goalView.collapsedReqs';
  const collapsedReqs = new Set();
  try {
    const saved = JSON.parse(localStorage.getItem(COLLAPSED_REQS_KEY) || '[]');
    if (Array.isArray(saved)) saved.forEach(id => { if (typeof id === 'string' && id) collapsedReqs.add(id); });
  } catch (_) {}
  function saveCollapsedReqs() {
    try { localStorage.setItem(COLLAPSED_REQS_KEY, JSON.stringify([...collapsedReqs])); } catch (_) {}
  }
  function toggleReqCollapsed(reqId) {
    const id = String(reqId || '').trim();
    if (!id) return;
    if (collapsedReqs.has(id)) collapsedReqs.delete(id);
    else collapsedReqs.add(id);
    saveCollapsedReqs();
    paint();
  }

  let visible = false;
  let projectId = '';
  let board = {
    rawRequirements: [],
    activeGoals: [],
    goals: [],
    archivedRequirements: [],
    archivedTotal: 0,
    archivedHasMore: false,
    reports: [],
    conversations: {},
  };
  let loaded = false;
  let loading = false;
  let archivedLoading = false;
  let seq = 0;
  let refreshTimer = 0;
  let notice = '';
  let renderedHtml = null;

  function currentProjectId() {
    const state = YAH.state?.state || {};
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
  function goalStatusLabel(status) {
    return ({ open: 'Open', doing: 'In progress', done: 'Done', blocked: 'Blocked', cancelled: 'Cancelled' })[status] || status || 'Open';
  }
  function reqStatusLabel(status) {
    return ({ open: 'Open', doing: 'In progress', done: 'Done', blocked: 'Blocked', cancelled: 'Cancelled' })[status] || status || 'Open';
  }
  function convTitle(conversationId) { return board.conversations?.[conversationId]?.title || ''; }
  function claimedWorkspace(goal) {
    const id = String(goal.claimedByConversationId || '').trim();
    return id ? (convTitle(id) || id) : '';
  }
  function testBundleMeta(goal) {
    const bundle = String(goal.testBundle || '').trim();
    if (!bundle) return '';
    const locked = String(goal.testBundleWorkspaceId || '').trim();
    return locked ? `Test bundle ${bundle} · ${convTitle(locked) || locked}` : `Test bundle ${bundle}`;
  }
  function withTestBundle(goal, meta) {
    const bundle = testBundleMeta(goal);
    return bundle ? `${meta} · ${bundle}` : meta;
  }
  function reqDisplayStatus(raw, linkedGoals) {
    if (raw.status === 'done') return 'done';
    if (raw.status === 'cancelled') return 'cancelled';
    if (linkedGoals.some(goal => goal.status === 'doing')) return 'doing';
    if (linkedGoals.length && linkedGoals.every(goal => goal.status === 'open')) return 'open';
    if (linkedGoals.some(goal => goal.status === 'done') || raw.status === 'doing' || raw.status === 'planned') return 'doing';
    return 'open';
  }
  function goalMarkHtml(status) {
    const s = ['open', 'doing', 'done', 'blocked', 'cancelled'].includes(status) ? status : 'open';
    if (s === 'done') return '<span class="st done"><svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 6.3 5 8.8l4.5-5.2"/></svg></span>';
    if (s === 'doing') return '<span class="st doing"><i></i></span>';
    return `<span class="st ${s}"></span>`;
  }
  function reqStateHtml(status) {
    if (status === 'done') return '<span class="state done"><svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 6.3 5 8.8l4.5-5.2"/></svg>Done</span>';
    if (status === 'doing') return '<span class="state doing"><i class="st doing"><i></i></i>In progress</span>';
    return `<span class="state ${esc(status)}">${esc(reqStatusLabel(status))}</span>`;
  }
  function goalNestedMeta(goal) {
    const ws = claimedWorkspace(goal);
    let meta = '';
    if (goal.status === 'done') meta = ws ? `Done · ${ws}` : 'Done';
    else if (goal.status === 'doing') meta = ws ? `In progress · claimed by ${ws}` : 'In progress';
    else if (goal.status === 'open') meta = 'Open';
    else meta = goalStatusLabel(goal.status);
    return withTestBundle(goal, meta);
  }
  function goalFlatMeta(goal) {
    const ws = claimedWorkspace(goal);
    const tasks = Array.isArray(goal.tasks) ? goal.tasks : [];
    const taskPart = tasks.length ? ` · ${tasks.length} tasks` : '';
    let meta = '';
    if (goal.status === 'done') meta = `${ws ? `Done in ${ws}` : 'Done'}${taskPart}`;
    else if (goal.status === 'doing') meta = `${ws ? `Claimed by ${ws}` : 'In progress'}${taskPart}`;
    else if (goal.status === 'open') meta = `Open${taskPart}`;
    else meta = `${goalStatusLabel(goal.status)}${taskPart}`;
    return withTestBundle(goal, meta);
  }
  function reportHtml(report) {
    return `<details class="req-report">
      <summary><svg viewBox="0 0 12 12" width="10" height="10" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true"><path d="M3 1.8h4.2L9 3.6v6.6H3z"/><path d="M7 1.8v2h2"/></svg><span>Report · ${esc(report.title || 'Completion report')}</span><span class="req-report-time">${esc(fmtTime(report.createdAt))}</span></summary>
      <div class="req-report-body">${YAH.dom.rich(report.content || '')}</div>
    </details>`;
  }
  function goalGrowHtml(goal) {
    const status = ['open', 'doing', 'done', 'blocked', 'cancelled'].includes(goal.status) ? goal.status : 'open';
    const title = String(goal.description || goal.progressNote || goal.title || '');
    return `<div class="grow ${esc(status)}" data-goal-id="${esc(goal.id || '')}" title="${esc(title)}">
      ${goalMarkHtml(status)}
      <span class="gname">${esc(goal.title || '')}</span>
      <span class="gmeta">${esc(goalNestedMeta(goal))}</span>
    </div>`;
  }
  function goalRowHtml(goal, options = {}) {
    const status = ['open', 'doing', 'done', 'blocked', 'cancelled'].includes(goal.status) ? goal.status : 'open';
    const value = Math.max(0, Math.min(100, Number(goal.progress) || (status === 'done' ? 100 : 0)));
    const reqNo = options.reqNo || '';
    const reqTitle = String(options.reqTitle || '').slice(0, 34);
    const rel = reqNo
      ? `For <b>${esc(reqNo)}${reqTitle ? ` · ${esc(reqTitle)}` : ''}</b> · ${esc(goalFlatMeta(goal))}`
      : `Standalone goal · ${esc(goalFlatMeta(goal))}`;
    const title = String(goal.description || goal.progressNote || goal.title || '');
    return `<div class="goal-row ${esc(status)}" data-goal-id="${esc(goal.id || '')}" title="${esc(title)}">
      ${goalMarkHtml(status)}
      <div class="goal-txt">
        <div class="goal-name">${esc(goal.title || '')}</div>
        <div class="goal-rel">${rel}</div>
      </div>
      <div class="goal-right">
        <span class="goal-state ${esc(status)}">${esc(goalStatusLabel(status))}</span>
        <span class="mini-bar"><i style="width:${value}%"></i></span>
        <span class="goal-pct">${value}%</span>
      </div>
    </div>`;
  }
  function reqFoldButton(id, collapsed) {
    return `<button class="req-fold-btn" type="button" data-req-fold="${esc(id)}" aria-expanded="${collapsed ? 'false' : 'true'}" title="${collapsed ? 'Expand requirement' : 'Collapse requirement'}"><svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 4.5 6 8l3.5-3.5"/></svg></button>`;
  }
  function archivedRowHtml(item, index) {
    const reports = Array.isArray(item.reports) ? item.reports : [];
    const goals = Array.isArray(item.goals) ? item.goals : [];
    const doneCount = goals.filter(goal => goal.status === 'done').length;
    const origin = convTitle(item.conversationId);
    const status = item.status === 'cancelled' ? 'cancelled' : 'done';
    const collapsed = collapsedReqs.has(String(item.id || ''));
    const completion = item.completionNote ? `<div class="req-note">${esc(item.completionNote)}</div>` : '';
    return `<article class="req archived ${esc(status)}${collapsed ? ' collapsed' : ''}" data-req-id="${esc(item.id || '')}">
      <div class="req-row">
        ${reqFoldButton(item.id, collapsed)}
        <span class="req-no">${pad2(index + 1)}</span>
        <div class="req-main">
          <p class="req-text">${esc(item.input || '')}</p>
          <div class="req-meta">
            ${reqStateHtml(status)}
            <span>Goals ${doneCount}/${goals.length}</span>
            ${origin ? `<span class="dot"></span><span>From ${esc(origin)}</span>` : ''}
          </div>
          ${YAH.dom.requirementTimeHtml(item)}
        </div>
        <div class="req-progress"><span>${status === 'done' ? 100 : 0}%</span><span class="bar"><i style="width:${status === 'done' ? 100 : 0}%"></i></span></div>
      </div>
      <div class="req-detail">
        ${completion}
        ${reports.length ? reports.map(reportHtml).join('') : ''}
      </div>
    </article>`;
  }
  function byCreatedTime(a, b) {
    return (Number(a?.createdAt) || 0) - (Number(b?.createdAt) || 0);
  }
  function renderHtml() {
    const raws = Array.isArray(board.rawRequirements) ? board.rawRequirements : [];
    const activeGoals = (Array.isArray(board.activeGoals) ? board.activeGoals : []).slice().sort(byCreatedTime);
    const unfinishedGoals = (Array.isArray(board.goals) ? board.goals : []).slice().sort(byCreatedTime);
    const archivedRaws = Array.isArray(board.archivedRequirements) ? board.archivedRequirements : [];
    const allReports = Array.isArray(board.reports) ? board.reports : [];
    const goalsByReq = new Map();
    for (const goal of activeGoals) {
      const key = String(goal.rawRequirementId || '');
      if (!goalsByReq.has(key)) goalsByReq.set(key, []);
      goalsByReq.get(key).push(goal);
    }
    const reqNoById = new Map();
    const reqTitleById = new Map();
    raws.forEach((raw, index) => {
      reqNoById.set(raw.id, pad2(index + 1));
      reqTitleById.set(raw.id, String(raw.input || '').replace(/\s+/g, ' ').trim().slice(0, 34));
    });

    const rawHtml = raws.length
      ? raws.map((item, index) => {
          const reports = Array.isArray(item.reports) ? item.reports : [];
          const linkedGoals = goalsByReq.get(item.id) || [];
          const doneCount = linkedGoals.filter(goal => goal.status === 'done').length;
          const displayStatus = reqDisplayStatus(item, linkedGoals);
          const progress = linkedGoals.length
            ? (item.status === 'done' ? 100 : Math.max(0, Math.min(100, Number(item.progress) || 0)))
            : 0;
          const origin = convTitle(item.conversationId);
          const collapsed = collapsedReqs.has(String(item.id || ''));
          const goalRows = linkedGoals.length
            ? linkedGoals.map(goalGrowHtml).join('')
            : '<div class="empty" style="padding:10px 0 4px">No goals</div>';
          const completion = item.completionNote ? `<div class="req-note">${esc(item.completionNote)}</div>` : '';
          return `<article class="req ${esc(displayStatus)}${collapsed ? ' collapsed' : ''}" data-req-id="${esc(item.id || '')}">
            <div class="req-row">
              ${reqFoldButton(item.id, collapsed)}
              <span class="req-no">${pad2(index + 1)}</span>
              <div class="req-main">
                <p class="req-text">${esc(item.input || '')}</p>
                <div class="req-meta">
                  ${reqStateHtml(displayStatus)}
                  <span>Goals ${doneCount}/${linkedGoals.length}</span>
                  ${origin ? `<span class="dot"></span><span>From ${esc(origin)}</span>` : ''}
                </div>
                ${YAH.dom.requirementTimeHtml(item)}
              </div>
              <div class="req-progress"><span>${progress}%</span><span class="bar"><i style="width:${progress}%"></i></span></div>
            </div>
            <div class="req-detail">
              <div class="req-goals">${goalRows}</div>
              ${completion}
              ${reports.length ? reports.map(reportHtml).join('') : ''}
            </div>
          </article>`;
        }).join('')
      : '<div class="empty">No requirements</div>';

    const archivedHtml = archivedRaws.length
      ? archivedRaws.map((item, index) => archivedRowHtml(item, index)).join('')
      : (archivedLoading ? '<div class="empty">Loading…</div>' : '<div class="empty">No archived requirements</div>');
    const archivedTotal = Math.max(Number(board.archivedTotal) || 0, archivedRaws.length);
    const archivedFoot = board.archivedHasMore
      ? `<div class="archived-foot"><button class="load-more" type="button" data-gv-load-archived${archivedLoading ? ' disabled' : ''}>${archivedLoading ? 'Loading…' : 'Load more'}</button></div>`
      : (archivedTotal > 0 ? `<div class="archived-end">All ${archivedTotal} loaded</div>` : '');

    const flatGoals = unfinishedGoals.slice().sort(byCreatedTime);
    const goalsHtml = flatGoals.length
      ? flatGoals.map(goal => goalRowHtml(goal, {
          reqNo: reqNoById.get(goal.rawRequirementId) || '',
          reqTitle: reqTitleById.get(goal.rawRequirementId) || '',
        })).join('')
      : '<div class="empty">No unfinished goals</div>';

    const looseReports = allReports.filter(report => !report.requirementId);
    const looseReportsHtml = looseReports.length
      ? `<div class="goal-loose-reports">${looseReports.map(reportHtml).join('')}</div>`
      : '';

    const foldHtml = (key, title, count, hint, bodyHtml) => {
      const isFolded = !!folded[key];
      return `<section class="fold${isFolded ? ' collapsed' : ''}" data-gv-section="${key}">
        <button class="fold-head" type="button" data-gv-fold="${key}" aria-expanded="${isFolded ? 'false' : 'true'}">
          <span class="fold-name">
            <svg class="chev" viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 4.5 6 8l3.5-3.5"/></svg>
            ${title} <em>${count}</em>
          </span>
          <span class="fold-hint">${hint}</span>
        </button>
        <div class="fold-body">${bodyHtml}</div>
      </section>`;
    };

    const heartbeatHtml = YAH.dom.goalActivityHtml(board);

    return `${heartbeatHtml}
      ${foldHtml('requirements', 'Requirements', raws.length, 'Grouped by requirement', `${rawHtml}${looseReportsHtml}`)}
      ${foldHtml('archived', 'Archived', archivedTotal, 'Completed · sorted by time', `${archivedHtml}${archivedFoot}`)}
      ${foldHtml('goals', 'Goals', flatGoals.length, 'Shared by all chains · self-claim', `<div class="goals-list">${goalsHtml}</div>`)}`;
  }
  function updateStats() {
    const raws = Array.isArray(board.rawRequirements) ? board.rawRequirements : [];
    const goals = Array.isArray(board.goals) ? board.goals : [];
    if (statReqEl) statReqEl.textContent = `${raws.length} requirements`;
    if (statGoalEl) statGoalEl.textContent = `${goals.length} goals`;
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
  async function loadArchivedMore() {
    if (archivedLoading) return;
    if (!board.archivedHasMore) return;
    const pid = projectId || currentProjectId();
    if (!pid) return;
    archivedLoading = true;
    paint();
    try {
      const offset = (board.archivedRequirements || []).length;
      const res = await api.getArchivedGoals(pid, { offset, limit: 10 });
      if (pid !== projectId) return;
      const more = Array.isArray(res?.archivedRequirements) ? res.archivedRequirements : [];
      board.archivedRequirements = [...(board.archivedRequirements || []), ...more];
      board.archivedTotal = Number(res?.archivedTotal) || board.archivedTotal;
      board.archivedHasMore = res?.archivedHasMore === true;
      board.conversations = { ...(board.conversations || {}), ...(res?.conversations || {}) };
      notice = '';
    } catch (error) {
      if (pid === projectId) notice = `Failed to load archived requirements: ${error?.message || error}`;
    } finally {
      archivedLoading = false;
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
      board = { rawRequirements: [], activeGoals: [], goals: [], archivedRequirements: [], archivedTotal: 0, archivedHasMore: false, reports: [], conversations: {} };
      if (projEl) projEl.hidden = true;
      paint();
      return;
    }
    if (!force && pid === projectId && loaded) { paint(); return; }
    if (pid !== projectId) {
      projectId = pid;
      loaded = false;
      archivedLoading = false;
      renderedHtml = null;
      board = { rawRequirements: [], activeGoals: [], goals: [], archivedRequirements: [], archivedTotal: 0, archivedHasMore: false, reports: [], conversations: {} };
      if (scrollEl) { scrollEl.scrollTop = 0; scrollEl.innerHTML = '<div class="empty">Loading…</div>'; }
    }
    const my = ++seq;
    loading = true;
    try {
      const res = await api.getGoals(pid);
      if (my !== seq || !visible) return;
      const archived = Array.isArray(res?.archivedRequirements) ? res.archivedRequirements : [];
      board = {
        rawRequirements: Array.isArray(res?.rawRequirements) ? res.rawRequirements : [],
        activeGoals: Array.isArray(res?.activeGoals) ? res.activeGoals : [],
        goals: Array.isArray(res?.goals) ? res.goals : [],
        archivedRequirements: archived,
        archivedTotal: Number(res?.archivedTotal) || archived.length,
        archivedHasMore: res?.archivedHasMore === true,
        reports: Array.isArray(res?.reports) ? res.reports : [],
        conversations: res?.conversations || {},
      };
      loaded = true;
      archivedLoading = false;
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
    // Workspace switches inside the same project share this board; only reload
    // when the active project actually changed.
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
      toggleReqCollapsed(reqFoldBtn.dataset.reqFold);
      return;
    }
    const moreBtn = ev.target?.closest?.('[data-gv-load-archived]');
    if (moreBtn) {
      ev.preventDefault();
      loadArchivedMore();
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
  scrollEl?.addEventListener('scroll', () => {
    if (!visible || folded.archived || archivedLoading || !board.archivedHasMore) return;
    if (scrollEl.scrollTop + scrollEl.clientHeight >= scrollEl.scrollHeight - 140) {
      loadArchivedMore();
    }
  }, { passive: true });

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
