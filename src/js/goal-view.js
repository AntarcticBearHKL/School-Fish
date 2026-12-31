'use strict';

// Main-window project goal board view. The board is shared by all workspaces
// of the project and has two collapsible sections:
//   - 需求 (top): every raw requirement with its goals nested under it;
//   - 目标 (bottom): every goal in one flat list for chains to pick work from.
// The same goal data is rendered in both places using a flat, card-free layout.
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
  let folded = { requirements: false, goals: false };
  try {
    const saved = JSON.parse(localStorage.getItem(FOLD_KEY) || '{}');
    if (saved && typeof saved === 'object') {
      folded = { requirements: !!saved.requirements, goals: !!saved.goals };
    }
  } catch (_) {}
  function saveFolds() {
    try { localStorage.setItem(FOLD_KEY, JSON.stringify(folded)); } catch (_) {}
  }

  let visible = false;
  let projectId = '';
  let board = { rawRequirements: [], goals: [], reports: [], conversations: {} };
  let loaded = false;
  let loading = false;
  let seq = 0;
  let refreshTimer = 0;
  let notice = '';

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
    return ({ open: '待认领', doing: '进行中', done: '完成', blocked: '阻塞', cancelled: '取消' })[status] || status || '待认领';
  }
  function reqStatusLabel(status) {
    return ({ open: '待认领', doing: '进行中', done: '完成', blocked: '阻塞', cancelled: '取消' })[status] || status || '待认领';
  }
  function convTitle(conversationId) { return board.conversations?.[conversationId]?.title || ''; }
  function claimedWorkspace(goal) {
    const id = String(goal.claimedByConversationId || '').trim();
    return id ? (convTitle(id) || id) : '';
  }
  function reqDisplayStatus(raw, linkedGoals) {
    if (raw.status === 'done') return 'done';
    if (raw.status === 'cancelled') return 'cancelled';
    if (linkedGoals.some(goal => goal.status === 'doing')) return 'doing';
    if (linkedGoals.length && linkedGoals.every(goal => goal.status === 'open')) return 'open';
    if (linkedGoals.some(goal => goal.status === 'done') || raw.status === 'doing' || raw.status === 'planned') return 'doing';
    return linkedGoals.length ? 'open' : 'open';
  }
  function goalMarkHtml(status) {
    const s = ['open', 'doing', 'done', 'blocked', 'cancelled'].includes(status) ? status : 'open';
    if (s === 'done') return '<span class="st done"><svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 6.3 5 8.8l4.5-5.2"/></svg></span>';
    if (s === 'doing') return '<span class="st doing"><i></i></span>';
    return `<span class="st ${s}"></span>`;
  }
  function reqStateHtml(status) {
    if (status === 'done') return '<span class="state done"><svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 6.3 5 8.8l4.5-5.2"/></svg>完成</span>';
    if (status === 'doing') return '<span class="state doing"><i class="st doing"><i></i></i>进行中</span>';
    return `<span class="state ${esc(status)}">${esc(reqStatusLabel(status))}</span>`;
  }
  function goalNestedMeta(goal) {
    const ws = claimedWorkspace(goal);
    if (goal.status === 'done') return ws ? `完成 · ${ws}` : '完成';
    if (goal.status === 'doing') return ws ? `进行中 · ${ws} 认领` : '进行中';
    if (goal.status === 'open') return '待认领';
    return goalStatusLabel(goal.status);
  }
  function goalFlatMeta(goal) {
    const ws = claimedWorkspace(goal);
    const tasks = Array.isArray(goal.tasks) ? goal.tasks : [];
    const taskPart = tasks.length ? ` · ${tasks.length} 个任务` : '';
    if (goal.status === 'done') return `${ws ? `完成于 ${ws}` : '完成'}${taskPart}`;
    if (goal.status === 'doing') return `${ws ? `${ws} 认领中` : '进行中'}${taskPart}`;
    if (goal.status === 'open') return `待认领${taskPart}`;
    return `${goalStatusLabel(goal.status)}${taskPart}`;
  }
  function reportHtml(report) {
    return `<details class="req-report">
      <summary><svg viewBox="0 0 12 12" width="10" height="10" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true"><path d="M3 1.8h4.2L9 3.6v6.6H3z"/><path d="M7 1.8v2h2"/></svg><span>报告 · ${esc(report.title || '完成报告')}</span><span class="req-report-time">${esc(fmtTime(report.createdAt))}</span></summary>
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
      ? `属于 <b>${esc(reqNo)}${reqTitle ? ` · ${esc(reqTitle)}` : ''}</b> · ${esc(goalFlatMeta(goal))}`
      : `独立目标 · ${esc(goalFlatMeta(goal))}`;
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
  function renderHtml() {
    const raws = Array.isArray(board.rawRequirements) ? board.rawRequirements : [];
    const goals = Array.isArray(board.goals) ? board.goals : [];
    const allReports = Array.isArray(board.reports) ? board.reports : [];
    const goalsByReq = new Map();
    for (const goal of goals) {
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
          const goalRows = linkedGoals.length
            ? linkedGoals.map(goalGrowHtml).join('')
            : '<div class="empty" style="padding:10px 0 4px">暂无目标</div>';
          const completion = item.completionNote ? `<div class="req-note">${esc(item.completionNote)}</div>` : '';
          return `<article class="req ${esc(displayStatus)}">
            <div class="req-row">
              <span class="req-no">${pad2(index + 1)}</span>
              <div class="req-main">
                <p class="req-text">${esc(item.input || '')}</p>
                <div class="req-meta">
                  ${reqStateHtml(displayStatus)}
                  <span>目标 ${doneCount}/${linkedGoals.length}</span>
                  ${origin ? `<span class="dot"></span><span>来自 ${esc(origin)}</span>` : ''}
                </div>
              </div>
              <div class="req-progress"><span>${progress}%</span><span class="bar"><i style="width:${progress}%"></i></span></div>
            </div>
            <div class="req-goals">${goalRows}</div>
            ${completion}
            ${reports.length ? reports.map(reportHtml).join('') : ''}
          </article>`;
        }).join('')
      : '<div class="empty">暂无需求</div>';

    const statusRank = { open: 0, doing: 1, blocked: 2, done: 3, cancelled: 4 };
    const flatGoals = goals.slice().sort((a, b) => (
      (statusRank[a.status] ?? 9) - (statusRank[b.status] ?? 9)
      || (Number(b.priority) || 0) - (Number(a.priority) || 0)
      || (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0)
    ));
    const goalsHtml = flatGoals.length
      ? flatGoals.map(goal => goalRowHtml(goal, {
          reqNo: reqNoById.get(goal.rawRequirementId) || '',
          reqTitle: reqTitleById.get(goal.rawRequirementId) || '',
        })).join('')
      : '<div class="empty">暂无目标</div>';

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

    return `${foldHtml('requirements', '需求', raws.length, '按归属展开目标', `${rawHtml}${looseReportsHtml}`)}
      ${foldHtml('goals', '目标', goals.length, '所有链共享 · 自己认领', `<div class="goals-list">${goalsHtml}</div>`)}`;
  }
  function updateStats() {
    const raws = Array.isArray(board.rawRequirements) ? board.rawRequirements : [];
    const goals = Array.isArray(board.goals) ? board.goals : [];
    if (statReqEl) statReqEl.textContent = `${raws.length} 需求`;
    if (statGoalEl) statGoalEl.textContent = `${goals.length} 目标`;
  }
  function paint() {
    if (!viewEl) return;
    if (noticeEl) {
      noticeEl.hidden = !notice;
      noticeEl.textContent = notice;
    }
    updateStats();
    if (scrollEl) {
      if (loaded) scrollEl.innerHTML = renderHtml();
      else if (!loading) scrollEl.innerHTML = '<div class="empty">—</div>';
    }
  }
  async function load(force = false) {
    const pid = currentProjectId();
    if (!visible) return;
    if (!pid) {
      projectId = '';
      loaded = false;
      loading = false;
      board = { rawRequirements: [], goals: [], reports: [], conversations: {} };
      if (projEl) projEl.hidden = true;
      paint();
      return;
    }
    if (!force && pid === projectId && loaded) { paint(); return; }
    if (pid !== projectId) {
      projectId = pid;
      loaded = false;
      board = { rawRequirements: [], goals: [], reports: [], conversations: {} };
      if (scrollEl) scrollEl.innerHTML = '<div class="empty">读取中…</div>';
    }
    const my = ++seq;
    loading = true;
    try {
      const res = await api.getGoals(pid);
      if (my !== seq || !visible) return;
      board = {
        rawRequirements: Array.isArray(res?.rawRequirements) ? res.rawRequirements : [],
        goals: Array.isArray(res?.goals) ? res.goals : [],
        reports: Array.isArray(res?.reports) ? res.reports : [],
        conversations: res?.conversations || {},
      };
      loaded = true;
      notice = '';
      const project = (YAH.state?.state?.projects || []).find(item => item.id === pid);
      if (projEl) {
        projEl.textContent = project?.name || '';
        projEl.hidden = !project?.name;
      }
    } catch (error) {
      if (my !== seq) return;
      if (!loaded) {
        notice = `目标板读取失败：${error?.message || error}`;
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
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => { if (visible) load(true); }, 180);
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
    if (visible) load(false);
  }
  refreshBtn?.addEventListener('click', () => {
    refreshBtn.classList.add('spin');
    setTimeout(() => refreshBtn.classList.remove('spin'), 360);
    if (visible) load(true);
  });
  scrollEl?.addEventListener('click', ev => {
    const btn = ev.target?.closest?.('[data-gv-fold]');
    if (!btn) return;
    const key = btn.dataset.gvFold;
    if (!key || !Object.prototype.hasOwnProperty.call(folded, key)) return;
    ev.preventDefault();
    folded[key] = !folded[key];
    saveFolds();
    paint();
  });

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
    onBlockUpdate() {
      if (visible) scheduleRefresh();
    },
  };
})();
