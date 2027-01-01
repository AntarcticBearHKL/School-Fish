'use strict';

(function () {
  const SFH = (window.SFH = window.SFH || {});
  const { esc } = SFH.dom;

  const panel = document.getElementById('automation-panel');
  const chainPanel = document.getElementById('chain-panel');
  const tasksPane = document.getElementById('auto-pane-tasks');
  const statsPane = document.getElementById('auto-pane-stats');
  const tabsEl = document.getElementById('auto-tabs');
  const footEl = document.querySelector('.auto-foot');
  const footPrimary = document.getElementById('auto-foot-primary');
  const footCheck = document.getElementById('auto-foot-check');
  const subCount = document.getElementById('auto-sub-count');

  const ICON_PLAY = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l10-6.5Z"/></svg>';
  const ICON_X = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7l10 10M17 7 7 17"/></svg>';

  let callbacks = {};
  let active = false;
  let tab = 'tasks';
  let automations = [];
  let metrics = [];
  let operators = [];
  let runs = [];
  let stats = null;
  let editing = null;
  let loading = false;
  let reloadQueued = false;
  let busy = false;
  let pollTimer = 0;
  let statsTimer = 0;

  function configure(next) {
    callbacks = { ...callbacks, ...(next || {}) };
  }

  function normalProjects() {
    return (SFH.state.state.projects || []).filter(project => project.kind !== 'rhsi');
  }

  function metricById(id) {
    return metrics.find(item => item.id === id) || null;
  }

  function operatorSymbol(op) {
    return operators.find(item => item.id === op)?.label || op;
  }

  function formatNumber(value) {
    const num = Number(value) || 0;
    if (Number.isInteger(num)) return String(num);
    return String(Math.round(num * 10) / 10);
  }

  function formatCompact(value) {
    const num = Number(value) || 0;
    if (num >= 1e9) return `${(num / 1e9).toFixed(2)}B`;
    if (num >= 1e6) return `${(num / 1e6).toFixed(2)}M`;
    if (num >= 1e4) return `${(num / 1e3).toFixed(1)}k`;
    return formatNumber(num);
  }

  function formatTime(ts) {
    const date = new Date(Number(ts) || 0);
    if (Number.isNaN(date.getTime()) || !ts) return '';
    const pad = n => String(n).padStart(2, '0');
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }

  function formatClock(ts) {
    const date = new Date(Number(ts) || Date.now());
    const pad = n => String(n).padStart(2, '0');
    return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  }

  function timeAgo(ts) {
    const value = Number(ts) || 0;
    if (!value) return '';
    const diff = Date.now() - value;
    if (diff < 60000) return 'just now';
    if (diff < 3600000) return `${Math.floor(diff / 60000)} min ago`;
    if (diff < 86400000) return `${Math.floor(diff / 3600000)} hr ago`;
    return formatTime(value);
  }

  function scopeLabel(scope) {
    if (!scope || scope === 'global') return 'Global';
    return (SFH.state.state.projects || []).find(project => project.id === scope)?.name || 'Project';
  }

  function conditionText(auto) {
    const metric = metricById(auto.metric);
    const label = metric?.label || auto.metric;
    const unit = metric?.unit || '';
    return `${label} ${operatorSymbol(auto.operator)} ${formatNumber(auto.threshold)}${unit}`;
  }

  function updateSidebarCount() {
    const el = document.getElementById('rhsi-auto-count');
    if (!el) return;
    const enabled = automations.filter(auto => auto.enabled).length;
    el.textContent = enabled ? String(enabled) : '';
  }

  function setActive(next) {
    active = !!next;
    if (panel) panel.hidden = !active;
    chainPanel?.classList.toggle('automation-active', active);
    document.body.classList.toggle('automation-active', active);
    if (active) startPolling();
    else stopPolling();
  }

  function startPolling() {
    stopPolling();
    pollTimer = setInterval(async () => {
      if (!active) return;
      try {
        const res = await SFH.api.getAutomationStats();
        stats = res.stats || stats;
        if (active && tab === 'stats') renderStats();
      } catch (_) {}
    }, 10000);
  }

  function stopPolling() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = 0;
  }

  async function refreshStats(renderNow = true) {
    try {
      const res = await SFH.api.getAutomationStats();
      stats = res.stats || stats;
      if (renderNow && active && tab === 'stats') renderStats();
    } catch (_) {}
  }

  function scheduleStatsRefresh() {
    if (!active || tab !== 'stats') return;
    if (statsTimer) return;
    statsTimer = setTimeout(() => {
      statsTimer = 0;
      refreshStats(true);
    }, 500);
  }

  async function load(showLoading = false) {
    if (loading) { reloadQueued = true; return; }
    loading = true;
    try {
      const [meta, statsRes] = await Promise.all([
        SFH.api.getAutomations(),
        SFH.api.getAutomationStats(),
      ]);
      automations = Array.isArray(meta.automations) ? meta.automations : [];
      runs = Array.isArray(meta.runs) ? meta.runs : [];
      metrics = Array.isArray(meta.metrics) ? meta.metrics : [];
      operators = Array.isArray(meta.operators) ? meta.operators : [];
      stats = statsRes.stats || stats;
      updateSidebarCount();
      if (active && !(editing && tab === 'tasks')) render();
      if (showLoading && !active) render();
    } catch (error) {
      callbacks.onToast?.(error.message || 'Failed to load automations', 'error');
    } finally {
      loading = false;
      if (reloadQueued) {
        reloadQueued = false;
        if (active) load();
      }
    }
  }

  function open() {
    const state = SFH.state.state;
    state.automationActive = true;
    editing = null;
    setActive(true);
    SFH.sidebar?.render?.();
    render();
    load(true);
  }

  function close() {
    const state = SFH.state.state;
    const wasActive = active;
    state.automationActive = false;
    editing = null;
    setActive(false);
    if (statsTimer) { clearTimeout(statsTimer); statsTimer = 0; }
    if (wasActive) SFH.sidebar?.render?.();
  }

  function readEditorForm() {
    const nameEl = document.getElementById('auto-f-name');
    if (!nameEl) return null;
    const metricEl = document.getElementById('auto-f-metric');
    const opEl = document.getElementById('auto-f-op');
    const thresholdEl = document.getElementById('auto-f-threshold');
    const scopeEl = document.getElementById('auto-f-scope');
    const promptEl = document.getElementById('auto-f-prompt');
    const cooldownEl = document.getElementById('auto-f-cooldown');
    const enabledEl = document.getElementById('auto-f-enabled');
    return {
      name: nameEl.value,
      metric: metricEl?.value || 'blocks_error',
      operator: opEl?.value || '>=',
      threshold: thresholdEl?.value ?? '',
      scope: scopeEl?.value || 'global',
      prompt: promptEl?.value || '',
      cooldownMinutes: cooldownEl?.value ?? 30,
      enabled: !!enabledEl?.checked,
    };
  }

  function renderTasks() {
    if (!tasksPane) return;
    if (editing) { renderEditor(); return; }
    const rowsHtml = automations.map(auto => {
      const scope = scopeLabel(auto.scope);
      const metaParts = [
        `<code class="auto-cond">${esc(conditionText(auto))}</code>`,
        `<span class="auto-dot"></span><span>→ ${esc(scope)}</span>`,
      ];
      if (auto.triggerCount) metaParts.push(`<span class="auto-dot"></span><span>Triggered ${auto.triggerCount} times</span>`);
      if (auto.lastTriggeredAt) metaParts.push(`<span class="auto-dot"></span><span>${esc(timeAgo(auto.lastTriggeredAt))}</span>`);
      return `<div class="auto-row${auto.enabled ? '' : ' off'}" data-auto-id="${esc(auto.id)}">
        <button class="auto-switch${auto.enabled ? ' on' : ''}" type="button" data-auto-toggle="${esc(auto.id)}" title="${auto.enabled ? 'Disable' : 'Enable'}" aria-label="${auto.enabled ? 'Disable' : 'Enable'}" aria-pressed="${auto.enabled ? 'true' : 'false'}"><i></i></button>
        <button class="auto-row-main" type="button" data-auto-edit="${esc(auto.id)}">
          <span class="auto-row-name">${esc(auto.name)}</span>
          <span class="auto-row-meta">${metaParts.join('')}</span>
        </button>
        <button class="auto-row-btn" type="button" data-auto-run="${esc(auto.id)}" title="Run now" aria-label="Run now">${ICON_PLAY}</button>
        <button class="auto-row-btn danger" type="button" data-auto-delete="${esc(auto.id)}" title="Delete" aria-label="Delete">${ICON_X}</button>
      </div>`;
    }).join('');
    const listHtml = rowsHtml || '<div class="auto-empty">EMPTY</div>';
    const runsHtml = runs.length
      ? `<div class="auto-section-label">Recent Triggers</div><div class="auto-runs">${runs.slice(0, 12).map(run => `<button class="auto-run-row" type="button" data-auto-open-conv="${esc(run.conversationId || '')}"${run.conversationId ? '' : ' disabled'}>
          <span class="auto-run-dot${run.status === 'error' ? ' error' : ''}"></span>
          <span class="auto-run-name">${esc(run.automationName || 'Automation')}</span>
          <span class="auto-run-scope">${esc(scopeLabel(run.scope))}</span>
          <span class="auto-run-time">${esc(formatTime(run.createdAt))}</span>
        </button>`).join('')}</div>`
      : '';
    tasksPane.innerHTML = `<div class="auto-list">${listHtml}</div>${runsHtml}`;
  }

  function renderEditor() {
    if (!tasksPane || !editing) return;
    const draft = editing;
    const isNew = !draft.id;
    const metricOptions = metrics.map(metric => `<option value="${esc(metric.id)}"${metric.id === draft.metric ? ' selected' : ''}>${esc(metric.label)}${metric.unit ? ` (${esc(metric.unit)})` : ''}</option>`).join('');
    const operatorOptions = operators.map(op => `<option value="${esc(op.id)}"${op.id === draft.operator ? ' selected' : ''}>${esc(op.label)}</option>`).join('');
    const projects = normalProjects();
    const scopeOptions = [
      `<option value="global"${draft.scope === 'global' ? ' selected' : ''}>Global</option>`,
      ...projects.map(project => `<option value="${esc(project.id)}"${draft.scope === project.id ? ' selected' : ''}>${esc(project.name)}</option>`),
    ].join('');
    tasksPane.innerHTML = `<div class="auto-editor">
      <div class="auto-editor-head">${isNew ? 'New Automation' : 'Edit Automation'}</div>
      <label class="auto-field"><span>Name</span><input id="auto-f-name" type="text" maxlength="80" value="${esc(draft.name || '')}" autocomplete="off" spellcheck="false" /></label>
      <div class="auto-field"><span>Trigger Condition</span>
        <div class="auto-cond-row">
          <select id="auto-f-metric">${metricOptions}</select>
          <select id="auto-f-op" class="auto-op">${operatorOptions}</select>
          <input id="auto-f-threshold" type="number" step="any" value="${esc(String(draft.threshold ?? 1))}" />
        </div>
      </div>
      <label class="auto-field"><span>Output to</span><select id="auto-f-scope">${scopeOptions}</select></label>
      <label class="auto-field"><span>Prompt</span><textarea id="auto-f-prompt" rows="6" spellcheck="false">${esc(draft.prompt || '')}</textarea></label>
      <div class="auto-field-row">
        <label class="auto-field auto-field-inline"><span>Cooldown (minutes)</span><input id="auto-f-cooldown" type="number" min="0" max="10080" step="1" value="${esc(String(draft.cooldownMinutes ?? 30))}" /></label>
        <label class="auto-check"><input id="auto-f-enabled" type="checkbox"${draft.enabled !== false ? ' checked' : ''} /><span>Enabled</span></label>
      </div>
      <div class="auto-editor-foot">
        <button class="auto-foot-btn" type="button" id="auto-edit-cancel">Cancel</button>
        <button class="auto-foot-btn primary" type="button" id="auto-edit-save">Save</button>
      </div>
    </div>`;
    const nameEl = document.getElementById('auto-f-name');
    setTimeout(() => { if (nameEl) { nameEl.focus(); nameEl.select?.(); } }, 20);
  }

  function renderStats() {
    if (!statsPane) return;
    if (!stats) { statsPane.innerHTML = '<div class="auto-empty">Loading…</div>'; return; }
    const m = stats.metrics || {};
    const cards = [
      { label: 'Total Tasks', value: m.tasks_total, sub: `Today +${m.tasks_today || 0}` },
      { label: 'In Progress', value: m.tasks_doing, sub: `Issues ${m.tasks_review || 0}` },
      { label: 'Total Requirements', value: m.requirements_total, sub: `Today +${m.requirements_today || 0}` },
      { label: 'Total Blocks', value: m.blocks_total, sub: `Today +${m.blocks_today || 0}` },
      { label: 'Failed Blocks', value: m.blocks_error, sub: `Running ${m.blocks_running || 0}`, tone: m.blocks_error ? 'warn' : '' },
      { label: 'Tool Calls', value: m.tool_calls_total, sub: `Failed ${m.tool_failures_total || 0} · ${m.tool_failure_rate || 0}%`, tone: m.tool_failures_total ? 'warn' : '' },
      { label: 'Token Usage', value: formatCompact(m.tokens_total), sub: `Today ${formatCompact(m.tokens_today || 0)}` },
      { label: 'Auto Triggers', value: stats.runs?.total || 0, sub: `Today ${stats.runs?.today || 0}` },
    ];
    const cardsHtml = cards.map(card => `<div class="auto-stat${card.tone ? ` ${card.tone}` : ''}">
      <span class="auto-stat-label">${esc(card.label)}</span>
      <span class="auto-stat-value">${esc(String(card.value ?? 0))}</span>
      <span class="auto-stat-sub">${esc(card.sub || '')}</span>
    </div>`).join('');
    const projects = Array.isArray(stats.projects) ? stats.projects : [];
    const projectsHtml = projects.map(project => `<div class="auto-proj-row">
      <span class="auto-proj-name">${esc(project.name)}</span>
      <span class="auto-proj-meta">Tasks ${project.tasks} · Blocks ${project.blocks} · Failed ${project.blocksError} · Tools ${project.toolCalls}/${project.toolFailures} · Tokens ${formatCompact(project.tokens)}</span>
    </div>`).join('');
    statsPane.innerHTML = `<div class="auto-stats">
      <div class="auto-stats-time">Updated at ${esc(formatClock(stats.generatedAt))}</div>
      <div class="auto-stat-grid">${cardsHtml}</div>
      ${projectsHtml ? `<div class="auto-section-label">By Project</div><div class="auto-proj-list">${projectsHtml}</div>` : ''}
    </div>`;
  }

  function render() {
    if (!active) return;
    tabsEl?.querySelectorAll('.auto-tab').forEach(btn => btn.classList.toggle('active', btn.dataset.autoTab === tab));
    document.querySelectorAll('.auto-pane').forEach(pane => pane.classList.toggle('active', pane.dataset.autoPane === tab));
    if (subCount) subCount.textContent = automations.length ? String(automations.length) : '';
    if (footEl) footEl.hidden = !!(editing && tab === 'tasks');
    if (footPrimary) footPrimary.textContent = tab === 'stats' ? 'Refresh Stats' : 'New Automation';
    if (tab === 'tasks') renderTasks();
    else renderStats();
  }

  async function saveEditor() {
    if (!editing) return;
    const form = readEditorForm();
    if (!form) return;
    const name = String(form.name || '').trim();
    if (!name) { callbacks.onToast?.('Please enter an automation name', 'error'); return; }
    const threshold = Number(form.threshold);
    if (!Number.isFinite(threshold)) { callbacks.onToast?.('Threshold must be a number', 'error'); return; }
    const prompt = String(form.prompt || '').trim();
    if (!prompt) { callbacks.onToast?.('Please enter a prompt', 'error'); return; }
    const payload = {
      name,
      metric: form.metric,
      operator: form.operator,
      threshold,
      scope: form.scope,
      prompt,
      cooldownMinutes: Math.max(0, Math.round(Number(form.cooldownMinutes) || 0)),
      enabled: !!form.enabled,
    };
    const saveBtn = document.getElementById('auto-edit-save');
    if (saveBtn) saveBtn.disabled = true;
    try {
      const res = editing.id
        ? await SFH.api.updateAutomation(editing.id, payload)
        : await SFH.api.createAutomation(payload);
      if (Array.isArray(res.automations)) automations = res.automations;
      else if (res.automation) {
        const idx = automations.findIndex(item => item.id === res.automation.id);
        if (idx >= 0) automations[idx] = res.automation;
        else automations.push(res.automation);
      }
      editing = null;
      updateSidebarCount();
      render();
      callbacks.onToast?.('Saved', 'success');
      refreshStats(false);
    } catch (error) {
      callbacks.onToast?.(error.message || 'Save failed', 'error');
      if (saveBtn) saveBtn.disabled = false;
    }
  }

  async function toggleAutomation(id) {
    const auto = automations.find(item => item.id === id);
    if (!auto) return;
    try {
      const res = await SFH.api.updateAutomation(id, { enabled: !auto.enabled });
      if (Array.isArray(res.automations)) automations = res.automations;
      updateSidebarCount();
      if (!editing) renderTasks();
    } catch (error) {
      callbacks.onToast?.(error.message || 'Update failed', 'error');
    }
  }

  async function runNow(id) {
    if (busy) return;
    busy = true;
    try {
      const res = await SFH.api.runAutomation(id);
      if (Array.isArray(res.automations)) automations = res.automations;
      if (Array.isArray(res.runs)) runs = res.runs;
      if (Array.isArray(res.projects)) {
        SFH.state.state.projects = res.projects;
        SFH.state.replaceProjectList(res.projects);
        SFH.sidebar.render();
      }
      updateSidebarCount();
      if (!editing) renderTasks();
      refreshStats(false);
      callbacks.onToast?.(`Triggered in ${scopeLabel(res.run?.scope || 'global')} RHSI`, 'success');
    } catch (error) {
      callbacks.onToast?.(error.message || 'Run failed', 'error');
    } finally {
      busy = false;
    }
  }

  function confirmDelete(id) {
    const auto = automations.find(item => item.id === id);
    if (!auto) return;
    const remove = async () => {
      try {
        const res = await SFH.api.deleteAutomation(id);
        if (Array.isArray(res.automations)) automations = res.automations;
        runs = runs.filter(run => run.automationId !== id);
        updateSidebarCount();
        render();
        callbacks.onToast?.('Deleted', 'success');
      } catch (error) {
        callbacks.onToast?.(error.message || 'Delete failed', 'error');
      }
    };
    if (!SFH.modals?.open) { remove(); return; }
    SFH.modals.open({
      title: 'Delete Automation',
      bodyHtml: `<div class="confirm-text">Delete automation "${esc(auto.name)}"?</div>`,
      footHtml: `<button class="flat-btn" type="button" data-modal-cancel>Cancel</button><button class="flat-btn danger-solid" type="button" id="auto-delete-confirm">Delete</button>`,
      onMount() {
        document.querySelector('[data-modal-cancel]')?.addEventListener('click', () => SFH.modals.close());
        document.getElementById('auto-delete-confirm')?.addEventListener('click', () => {
          SFH.modals.close();
          remove();
        });
      },
    });
  }

  async function checkNow() {
    if (busy) return;
    busy = true;
    try {
      const res = await SFH.api.checkAutomations();
      if (Array.isArray(res.automations)) automations = res.automations;
      if (Array.isArray(res.runs)) runs = res.runs;
      if (Array.isArray(res.projects)) {
        SFH.state.state.projects = res.projects;
        SFH.state.replaceProjectList(res.projects);
        SFH.sidebar.render();
      }
      updateSidebarCount();
      await refreshStats(false);
      if (!(editing && tab === 'tasks')) render();
      const count = Array.isArray(res.triggered) ? res.triggered.length : 0;
      callbacks.onToast?.(count ? `Triggered ${count} automation(s)` : 'No automations met the conditions', 'success');
    } catch (error) {
      callbacks.onToast?.(error.message || 'Check failed', 'error');
    } finally {
      busy = false;
    }
  }

  tabsEl?.addEventListener('click', ev => {
    const btn = ev.target.closest('[data-auto-tab]');
    if (!btn) return;
    const next = btn.dataset.autoTab;
    if (next === tab) return;
    if (editing && tab === 'tasks') {
      const form = readEditorForm();
      if (form) editing = { ...editing, ...form };
    }
    tab = next;
    render();
    if (tab === 'stats') refreshStats(true);
  });

  tasksPane?.addEventListener('click', ev => {
    const toggle = ev.target.closest('[data-auto-toggle]');
    if (toggle) { ev.preventDefault(); ev.stopPropagation(); toggleAutomation(toggle.dataset.autoToggle); return; }
    const edit = ev.target.closest('[data-auto-edit]');
    if (edit) {
      ev.preventDefault();
      ev.stopPropagation();
      const auto = automations.find(item => item.id === edit.dataset.autoEdit);
      if (auto) { editing = { ...auto }; renderTasks(); }
      return;
    }
    const run = ev.target.closest('[data-auto-run]');
    if (run) { ev.preventDefault(); ev.stopPropagation(); runNow(run.dataset.autoRun); return; }
    const del = ev.target.closest('[data-auto-delete]');
    if (del) { ev.preventDefault(); ev.stopPropagation(); confirmDelete(del.dataset.autoDelete); return; }
    const openConv = ev.target.closest('[data-auto-open-conv]');
    if (openConv && openConv.dataset.autoOpenConv) {
      ev.preventDefault();
      ev.stopPropagation();
      callbacks.onOpenConversation?.(openConv.dataset.autoOpenConv);
      return;
    }
    if (ev.target.closest('#auto-edit-cancel')) {
      ev.preventDefault();
      editing = null;
      render();
      return;
    }
    if (ev.target.closest('#auto-edit-save')) {
      ev.preventDefault();
      saveEditor();
    }
  });

  tasksPane?.addEventListener('keydown', ev => {
    if (ev.key !== 'Enter' || ev.shiftKey || ev.isComposing) return;
    const target = ev.target;
    if (!target || target.tagName !== 'INPUT') return;
    if (target.id === 'auto-f-threshold' || target.id === 'auto-f-cooldown' || target.id === 'auto-f-name') {
      ev.preventDefault();
      saveEditor();
    }
  });

  footPrimary?.addEventListener('click', () => {
    if (tab === 'stats') { refreshStats(true); return; }
    editing = {
      id: '',
      name: '',
      metric: metrics.some(item => item.id === 'blocks_error') ? 'blocks_error' : (metrics[0]?.id || 'blocks_error'),
      operator: '>=',
      threshold: 1,
      scope: 'global',
      prompt: '',
      cooldownMinutes: 30,
      enabled: true,
    };
    render();
  });

  footCheck?.addEventListener('click', () => { checkNow(); });

  function onEvent(event) {
    if (!event || !active) return;
    if (event.type === 'automations' || event.type === 'automation.run') {
      load();
      return;
    }
    if (event.type === 'block' || event.type === 'blocks.deleted' || event.type === 'blocks.cancelled' || event.type === 'projects') {
      scheduleStatsRefresh();
    }
  }

  function onProjectsChanged() {
    if (!active) return;
    if (!(editing && tab === 'tasks')) render();
  }

  SFH.automation = {
    configure,
    open,
    close,
    isActive: () => active,
    reload: () => { if (active) load(); },
    onEvent,
    onProjectsChanged,
    updateSidebarCount,
  };
})();
