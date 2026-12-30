'use strict';

// Right-panel goal board (immediate goal layer): raw user requirements and
// the decoupled goals derived from them, with their linked parallel tasks.
(function () {
  const YAH = (window.YAH = window.YAH || {});
  const api = YAH.api;
  const { esc } = YAH.dom;

  const tabsEl = document.getElementById('board-mode-tabs');
  const goalEl = document.getElementById('goal-board');
  const bodyEl = document.getElementById('goal-board-body');
  const surfaceEl = document.getElementById('board-surface');
  const refreshBtn = goalEl?.querySelector('[data-goal-refresh]');

  let mode = 'goals';
  try { mode = localStorage.getItem('yah.boardMode') || 'goals'; } catch (_) { mode = 'goals'; }
  if (!['goals', 'canvas'].includes(mode)) mode = 'goals';
  let projectId = '';
  let data = { rawRequirements: [], goals: [], conversations: {} };
  let loading = false;
  let loaded = false;
  let refreshTimer = 0;

  function currentProjectId() {
    const state = YAH.state?.state || {};
    return String(state.activeProjectId || state.conversation?.projectId || state.projects?.[0]?.id || '');
  }

  function fmtTime(ts) {
    const n = Number(ts) || 0;
    if (!n) return '';
    const d = new Date(n);
    if (Number.isNaN(d.getTime())) return '';
    const pad = v => String(v).padStart(2, '0');
    return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function rawStatusLabel(status) {
    return ({ pending: '待分解', planned: '已分解', done: '完成', cancelled: '取消' })[status] || status || '待分解';
  }
  function goalStatusLabel(status) {
    return ({ open: '待处理', doing: '进行中', done: '完成', blocked: '阻塞', cancelled: '取消' })[status] || status || '待处理';
  }
  function taskStatusLabel(status) {
    return ({ queued: '排队', running: '运行中', waiting: '等待', done: '完成', error: '失败', cancelled: '取消', deleted: '已删除' })[status] || status || '—';
  }

  function convTitle(conversationId) {
    return data.conversations?.[conversationId]?.title || '';
  }

  function renderHtml() {
    const raws = Array.isArray(data.rawRequirements) ? data.rawRequirements : [];
    const goals = Array.isArray(data.goals) ? data.goals : [];
    const rawHtml = raws.length
      ? raws.map(item => `<div class="goal-raw${item.status === 'done' ? ' done' : ''}">
          <div class="goal-raw-head"><span class="goal-chip raw-${esc(item.status || 'pending')}">${esc(rawStatusLabel(item.status))}</span><span class="goal-raw-time">${esc(fmtTime(item.createdAt))}</span></div>
          <div class="goal-raw-text">${esc(item.input || '')}</div>
          ${convTitle(item.conversationId) ? `<div class="goal-raw-conv">${esc(convTitle(item.conversationId))}</div>` : ''}
        </div>`).join('')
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
            <div class="goal-card-head"><span class="goal-chip ${esc(goal.status || 'open')}">${esc(goalStatusLabel(goal.status))}</span><b class="goal-card-title">${esc(goal.title || '')}</b></div>
            ${goal.description ? `<div class="goal-desc">${esc(goal.description)}</div>` : ''}
            ${deps}${taskHtml}
            <div class="goal-card-foot"><span class="goal-id">${esc(goal.id)}</span>${convTitle(goal.conversationId) ? `<span>${esc(convTitle(goal.conversationId))}</span>` : ''}<span>${esc(fmtTime(goal.updatedAt || goal.createdAt))}</span></div>
          </div>`;
        }).join('')
      : '<div class="goal-empty">暂无目标</div>';
    bodyEl.innerHTML = `
      <section class="goal-section">
        <div class="goal-section-head"><span>原始需求</span><em>${raws.length}</em></div>
        <div class="goal-raw-list">${rawHtml}</div>
      </section>
      <section class="goal-section">
        <div class="goal-section-head"><span>目标</span><em>${goals.length}</em></div>
        <div class="goal-list">${goalsHtml}</div>
      </section>`;
  }

  function paintMode() {
    if (tabsEl) {
      tabsEl.querySelectorAll('[data-board-mode]').forEach(btn => {
        const on = btn.dataset.boardMode === mode;
        btn.classList.toggle('on', on);
        btn.setAttribute('aria-selected', on ? 'true' : 'false');
      });
    }
    if (goalEl) goalEl.hidden = mode !== 'goals';
    if (surfaceEl) surfaceEl.hidden = mode === 'goals';
  }

  async function load(force = false) {
    const pid = currentProjectId();
    if (!pid) {
      projectId = '';
      loaded = false;
      data = { rawRequirements: [], goals: [], conversations: {} };
      if (bodyEl) bodyEl.innerHTML = '<div class="goal-empty">—</div>';
      return;
    }
    if (!force && pid === projectId && loaded) { renderHtml(); return; }
    if (pid !== projectId) {
      projectId = pid;
      loaded = false;
      data = { rawRequirements: [], goals: [], conversations: {} };
    }
    loading = true;
    try {
      const res = await api.getGoals(pid);
      if (currentProjectId() !== pid) return;
      data = {
        rawRequirements: Array.isArray(res?.rawRequirements) ? res.rawRequirements : [],
        goals: Array.isArray(res?.goals) ? res.goals : [],
        conversations: res?.conversations || {},
      };
      loaded = true;
      renderHtml();
    } catch (_) {
      if (!loaded && bodyEl) bodyEl.innerHTML = '<div class="goal-empty">目标板读取失败</div>';
    } finally {
      loading = false;
    }
  }

  function render(force = false) {
    paintMode();
    if (mode !== 'goals') return Promise.resolve();
    return load(force === true);
  }

  function refresh() { return load(true); }

  function scheduleRefresh() {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      if (mode === 'goals') load(true);
    }, 180);
  }

  function setMode(next) {
    const value = next === 'canvas' ? 'canvas' : 'goals';
    if (value === mode) { paintMode(); return; }
    mode = value;
    try { localStorage.setItem('yah.boardMode', mode); } catch (_) {}
    paintMode();
    if (mode === 'goals') load(true);
  }

  tabsEl?.addEventListener('click', ev => {
    const btn = ev.target.closest('[data-board-mode]');
    if (!btn) return;
    ev.stopPropagation();
    setMode(btn.dataset.boardMode);
  });
  refreshBtn?.addEventListener('click', ev => {
    ev.stopPropagation();
    refresh();
  });

  YAH.goalBoard = {
    render,
    refresh,
    setMode,
    onEvent(event) {
      const pid = currentProjectId();
      if (event?.projectId && pid && event.projectId !== pid) return;
      scheduleRefresh();
    },
    onBlockUpdate() {
      scheduleRefresh();
    },
  };

  paintMode();
})();
