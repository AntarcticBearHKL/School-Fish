'use strict';

// Main-window goal board view: toggled by the two-way switch on the bottom
// input box. It renders the current project's raw requirements, goals,
// progress, linked tasks and completion reports without touching the canvas
// DOM (the canvas is simply hidden while this view is active).
(function () {
  const YAH = (window.YAH = window.YAH || {});
  const api = YAH.api;
  const { esc } = YAH.dom;

  const viewEl = document.getElementById('goal-view');
  const projEl = document.getElementById('gv-proj');
  const noticeEl = document.getElementById('gv-notice');
  const scrollEl = document.getElementById('gv-scroll');
  const refreshBtn = document.getElementById('gv-refresh');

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
    return ({ pending: '待分解', planned: '已分解', doing: '进行中', done: '完成', cancelled: '取消' })[status] || status || '待分解';
  }
  function goalStatusLabel(status) {
    return ({ open: '待处理', doing: '进行中', done: '完成', blocked: '阻塞', cancelled: '取消' })[status] || status || '待处理';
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
  function renderHtml() {
    const raws = Array.isArray(board.rawRequirements) ? board.rawRequirements : [];
    const goals = Array.isArray(board.goals) ? board.goals : [];
    const allReports = Array.isArray(board.reports) ? board.reports : [];
    const rawHtml = raws.length
      ? raws.map(item => {
          const reports = Array.isArray(item.reports) ? item.reports : [];
          const goalInfo = item.goalCount ? `<span class="goal-raw-goals">目标 ${Number(item.doneGoalCount) || 0}/${Number(item.goalCount) || 0} 完成</span>` : '';
          const progress = item.goalCount ? progressHtml(item.progress) : '';
          const completion = item.completionNote ? `<div class="goal-raw-note">${esc(item.completionNote)}</div>` : '';
          return `<div class="goal-raw${item.status === 'done' ? ' done' : ''}">
            <div class="goal-raw-head"><span class="goal-chip raw-${esc(item.status || 'pending')}">${esc(rawStatusLabel(item.status))}</span>${goalInfo}${progress}<span class="goal-raw-time">${esc(fmtTime(item.createdAt))}</span></div>
            <div class="goal-raw-text">${esc(item.input || '')}</div>
            ${completion}
            ${convTitle(item.conversationId) ? `<div class="goal-raw-conv">${esc(convTitle(item.conversationId))}</div>` : ''}
            ${reports.length ? `<div class="goal-raw-reports">${reports.map(reportHtml).join('')}</div>` : ''}
          </div>`;
        }).join('')
      : '<div class="goal-empty">暂无原始需求</div>';
    const goalsHtml = goals.length
      ? goals.map(goal => {
          const tasks = Array.isArray(goal.tasks) ? goal.tasks : [];
          const taskHtml = tasks.length
            ? `<div class="goal-tasks">${tasks.map(task => `<span class="goal-task ${esc(task.blockStatus || '')}" title="${esc(task.blockId || '')}">${esc(task.title || task.blockId)} · ${esc(taskStatusLabel(task.blockStatus))}</span>`).join('')}</div>`
            : '';
          const deps = Array.isArray(goal.dependsOn) && goal.dependsOn.length
            ? `<div class="goal-deps">依赖：${goal.dependsOn.map(id => `<code>${esc(id)}</code>`).join(' ')}</div>`
            : '';
          return `<div class="goal-card status-${esc(goal.status || 'open')}">
            <div class="goal-card-head"><span class="goal-chip ${esc(goal.status || 'open')}">${esc(goalStatusLabel(goal.status))}</span><b class="goal-card-title">${esc(goal.title || '')}</b>${progressHtml(goal.progress)}</div>
            ${goal.description ? `<div class="goal-desc">${esc(goal.description)}</div>` : ''}
            ${goal.progressNote ? `<div class="goal-note">${esc(goal.progressNote)}</div>` : ''}
            ${deps}${taskHtml}
            <div class="goal-card-foot"><span class="goal-id">${esc(goal.id)}</span>${convTitle(goal.conversationId) ? `<span>${esc(convTitle(goal.conversationId))}</span>` : ''}<span>${esc(fmtTime(goal.updatedAt || goal.createdAt))}</span></div>
          </div>`;
        }).join('')
      : '<div class="goal-empty">暂无目标</div>';
    const looseReports = allReports.filter(report => !report.requirementId);
    const reportsHtml = looseReports.length
      ? `<section class="goal-section"><div class="goal-section-head"><span>报告</span><em>${looseReports.length}</em></div><div class="goal-raw-list">${looseReports.map(reportHtml).join('')}</div></section>`
      : '';
    return `<section class="goal-section">
        <div class="goal-section-head"><span>原始需求</span><em>${raws.length}</em></div>
        <div class="goal-raw-list">${rawHtml}</div>
      </section>
      <section class="goal-section">
        <div class="goal-section-head"><span>目标</span><em>${goals.length}</em></div>
        <div class="goal-list">${goalsHtml}</div>
      </section>${reportsHtml}`;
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
