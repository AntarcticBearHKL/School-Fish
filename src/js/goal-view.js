'use strict';

// Main-window project goal board view. The board is shared by all workspaces
// of the project and has two collapsible sections:
//   - 需求 (top): every raw requirement with its goals nested under it;
//   - 目标 (bottom): every goal in one flat list for chains to pick work from.
// The same goal data is rendered in both places.
(function () {
  const YAH = (window.YAH = window.YAH || {});
  const api = YAH.api;
  const { esc } = YAH.dom;

  const viewEl = document.getElementById('goal-view');
  const projEl = document.getElementById('gv-proj');
  const noticeEl = document.getElementById('gv-notice');
  const scrollEl = document.getElementById('gv-scroll');
  const refreshBtn = document.getElementById('gv-refresh');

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
  function rawStatusLabel(status) {
    return ({ pending: '待处理', planned: '已分解', doing: '进行中', done: '完成', cancelled: '取消' })[status] || status || '待处理';
  }
  function goalStatusLabel(status) {
    return ({ open: '待认领', doing: '进行中', done: '完成', blocked: '阻塞', cancelled: '取消' })[status] || status || '待认领';
  }
  function taskStatusLabel(status) {
    return ({ queued: '排队', running: '运行中', waiting: '等待', done: '完成', error: '失败', cancelled: '取消', deleted: '已删除' })[status] || status || '—';
  }
  function convTitle(conversationId) { return board.conversations?.[conversationId]?.title || ''; }
  function progressHtml(progress) {
    const value = Math.max(0, Math.min(100, Number(progress) || 0));
    return `<span class="goal-progress"><span class="goal-progress-bar"><i style="width:${value}%"></i></span><b>${value}%</b></span>`;
  }
  function reportHtml(report) {
    return `<details class="goal-report">
      <summary><span class="goal-report-tag">报告</span><span class="goal-report-title">${esc(report.title || '完成报告')}</span><span class="goal-report-time">${esc(fmtTime(report.createdAt))}</span></summary>
      <div class="goal-report-body">${YAH.dom.rich(report.content || '')}</div>
    </details>`;
  }
  function claimedLabel(goal) {
    const wid = String(goal.claimedByConversationId || '').trim();
    const title = wid ? (convTitle(wid) || wid) : '';
    if (!title) return '';
    return goal.status === 'done' ? `完成于 ${title}` : `认领链 ${title}`;
  }
  function goalCardHtml(goal, options = {}) {
    const showRequirement = options.showRequirement === true;
    const reqTitle = showRequirement ? (options.requirementTitle || '') : '';
    const tasks = Array.isArray(goal.tasks) ? goal.tasks : [];
    const taskHtml = tasks.length
      ? `<div class="goal-tasks">${tasks.map(task => `<span class="goal-task ${esc(task.blockStatus || '')}" title="${esc(task.blockId || '')}">${esc(task.title || task.blockId)} · ${esc(taskStatusLabel(task.blockStatus))}</span>`).join('')}</div>`
      : '';
    const deps = Array.isArray(goal.dependsOn) && goal.dependsOn.length
      ? `<div class="goal-deps">依赖：${goal.dependsOn.map(id => `<code>${esc(id)}</code>`).join(' ')}</div>`
      : '';
    const claimed = claimedLabel(goal);
    const claimedHtml = claimed ? `<div class="goal-claimed">${esc(claimed)}</div>` : '';
    const reqHtml = reqTitle ? `<div class="goal-requirement-ref">需求：${esc(reqTitle)}</div>` : '';
    return `<div class="goal-card status-${esc(goal.status || 'open')}" data-goal-id="${esc(goal.id || '')}">
      <div class="goal-card-head"><span class="goal-chip ${esc(goal.status || 'open')}">${esc(goalStatusLabel(goal.status))}</span><b class="goal-card-title">${esc(goal.title || '')}</b>${progressHtml(goal.progress)}</div>
      ${reqHtml}
      ${claimedHtml}
      ${goal.description ? `<div class="goal-desc">${esc(goal.description)}</div>` : ''}
      ${goal.progressNote ? `<div class="goal-note">${esc(goal.progressNote)}</div>` : ''}
      ${deps}${taskHtml}
      <div class="goal-card-foot"><span class="goal-id">${esc(goal.id)}</span>${convTitle(goal.conversationId) ? `<span>来源 ${esc(convTitle(goal.conversationId))}</span>` : ''}<span>${esc(fmtTime(goal.updatedAt || goal.createdAt))}</span></div>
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
    const reqTitleById = new Map(raws.map(raw => [raw.id, String(raw.input || '').slice(0, 80)]));

    const rawHtml = raws.length
      ? raws.map(item => {
          const reports = Array.isArray(item.reports) ? item.reports : [];
          const linkedGoals = goalsByReq.get(item.id) || [];
          const doneCount = linkedGoals.filter(goal => goal.status === 'done').length;
          const goalInfo = linkedGoals.length ? `<span class="goal-raw-goals">目标 ${doneCount}/${linkedGoals.length} 完成</span>` : '';
          const progress = linkedGoals.length ? progressHtml(item.progress) : '';
          const completion = item.completionNote ? `<div class="goal-raw-note">${esc(item.completionNote)}</div>` : '';
          const goalsHtml = linkedGoals.length
            ? `<div class="goal-raw-goals-list">${linkedGoals.map(goal => goalCardHtml(goal)).join('')}</div>`
            : '<div class="goal-raw-no-goals">暂无目标</div>';
          return `<div class="goal-raw${item.status === 'done' ? ' done' : ''}">
            <div class="goal-raw-head"><span class="goal-chip raw-${esc(item.status || 'pending')}">${esc(rawStatusLabel(item.status))}</span>${goalInfo}${progress}<span class="goal-raw-time">${esc(fmtTime(item.createdAt))}</span></div>
            <div class="goal-raw-text">${esc(item.input || '')}</div>
            ${completion}
            ${convTitle(item.conversationId) ? `<div class="goal-raw-conv">来源 ${esc(convTitle(item.conversationId))}</div>` : ''}
            ${goalsHtml}
            ${reports.length ? `<div class="goal-raw-reports">${reports.map(reportHtml).join('')}</div>` : ''}
          </div>`;
        }).join('')
      : '<div class="goal-empty">暂无需求</div>';

    const goalsHtml = goals.length
      ? goals.map(goal => goalCardHtml(goal, {
          showRequirement: true,
          requirementTitle: reqTitleById.get(goal.rawRequirementId) || '',
        })).join('')
      : '<div class="goal-empty">暂无目标</div>';

    const looseReports = allReports.filter(report => !report.requirementId);
    const reportsHtml = looseReports.length
      ? `<section class="goal-section"><div class="goal-section-head"><span>报告</span><em>${looseReports.length}</em></div><div class="goal-raw-list">${looseReports.map(reportHtml).join('')}</div></section>`
      : '';

    const foldHtml = (key, title, count, bodyHtml) => {
      const isFolded = !!folded[key];
      return `<section class="goal-fold" data-gv-section="${key}">
        <button class="goal-fold-head" type="button" data-gv-fold="${key}" aria-expanded="${isFolded ? 'false' : 'true'}">
          <span class="goal-fold-arrow">${isFolded ? '▸' : '▾'}</span>
          <span class="goal-fold-title">${title}</span>
          <em>${count}</em>
        </button>
        <div class="goal-fold-body"${isFolded ? ' hidden' : ''}>${bodyHtml}</div>
      </section>`;
    };

    return `${foldHtml('requirements', '需求', raws.length, `<div class="goal-raw-list">${rawHtml}</div>`)}
      ${foldHtml('goals', '目标', goals.length, `<div class="goal-list">${goalsHtml}</div>`)}${reportsHtml}`;
  }
  function paint() {
    if (!viewEl) return;
    if (noticeEl) {
      noticeEl.hidden = !notice;
      noticeEl.textContent = notice;
    }
    if (scrollEl) {
      if (loaded) scrollEl.innerHTML = renderHtml();
      else if (!loading) scrollEl.innerHTML = '<div class="goal-empty">—</div>';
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
      if (scrollEl) scrollEl.innerHTML = '<div class="goal-empty">读取中…</div>';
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
        if (scrollEl) scrollEl.innerHTML = '<div class="goal-empty">—</div>';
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
  refreshBtn?.addEventListener('click', () => { if (visible) load(true); });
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
