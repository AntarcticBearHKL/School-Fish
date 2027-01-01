'use strict';

(function () {
  const YAH = (window.YAH = window.YAH || {});
  const S = YAH.state.state;
  const api = YAH.api;
  const dom = YAH.dom;

  const overlay = document.getElementById('modal-overlay');
  const spaceOverlay = document.getElementById('space-overlay');
  const spaceInput = document.getElementById('space-input');
  const spaceError = document.getElementById('space-error');
  const spaceTargetEl = document.getElementById('space-view');
  const notifyPanel = document.getElementById('notify-panel');
  const notifyBody = document.getElementById('notify-body');
  const notifyClose = document.getElementById('notify-close');

  let eventSource = null;
  let notificationItems = [];
  let notificationsLoaded = false;
  let notificationsLoading = false;
  let spaceSubmitting = false;
  let workspaceCreateBusy = false;
  let conversationSelectSeq = 0;
  let optimisticSeq = 0;
  let pendingItems = [];
  let pendingRefreshTimer = 0;
  let mainView = 'canvas';
  const conversationCache = new Map();
  const CONVERSATION_CACHE_LIMIT = 12;
  let conversationFetchController = null;
  let visualFlushRaf = 0;
  let pendingStreamBlockIds = new Set();
  let pendingFullCanvas = false;
  let pendingDrawer = false;
  let pendingProjectsEvent = null;
  function normalizeMainView(view) {
    return view === 'goals' ? 'goals' : view === 'backgrounds' ? 'backgrounds' : 'canvas';
  }
  try {
    const savedView = localStorage.getItem('yah.mainView');
    if (savedView === 'canvas' || savedView === 'goals' || savedView === 'backgrounds') mainView = savedView;
  } catch (_) { mainView = 'canvas'; }
  function syncGoalView() {
    try { YAH.goalView?.sync?.(); } catch (_) {}
    try { YAH.backgroundView?.sync?.(); } catch (_) {}
  }
  function setMainView(view) {
    mainView = normalizeMainView(view);
    try { localStorage.setItem('yah.mainView', mainView); } catch (_) {}
    spaceTargetEl?.querySelectorAll('[data-space-view]').forEach(btn => {
      const on = btn.dataset.spaceView === mainView;
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    const boardPanel = document.getElementById('board-panel');
    boardPanel?.classList.toggle('goal-view-on', mainView === 'goals');
    boardPanel?.classList.toggle('background-view-on', mainView === 'backgrounds');
    const boardSurface = document.getElementById('board-surface');
    if (boardSurface) boardSurface.hidden = mainView !== 'canvas';
    YAH.goalView?.setVisible?.(mainView === 'goals');
    YAH.backgroundView?.setVisible?.(mainView === 'backgrounds');
    if (mainView === 'goals') YAH.goalView?.render?.();
    if (mainView === 'backgrounds') YAH.backgroundView?.render?.();
    if (spaceError) spaceError.textContent = '';
  }

  function createOptimisticBlock(conv, parentBlockId, text) {
    optimisticSeq += 1;
    const id = `optimistic_${Date.now().toString(36)}_${optimisticSeq}`;
    const seq = Math.max(
      0,
      ...(conv.blocks || []).map(block => Number(block.seq) || 0),
    ) + 1;
    return {
      id,
      conversationId: conv.id,
      parentBlockId: parentBlockId || null,
      kind: 'task',
      seq,
      input: text,
      result: '',
      status: 'loading',
      skills: [],
      tools: [],
      sender: { kind: 'user', name: 'User' },
      inputMeta: { optimistic: true, requirement: true, question: text, title: YAH.nodeCard.firstLine(text, 32) || 'Processing' },
    };
  }
  function removeOptimisticBlock(id) {
    if (!id) return;
    for (const conv of [S.conversation, YAH.state.state.conversation]) {
      if (!conv || !Array.isArray(conv.blocks)) continue;
      const index = conv.blocks.findIndex(block => block.id === id);
      if (index >= 0) conv.blocks.splice(index, 1);
    }
  }

  // Bottom-center toast popups were removed across the UI. Keep this no-op so
  // existing action handlers stay simple; real failures are logged to console.
  function toast(message, tone = 'error') {
    if (tone === 'error' && message) console.error(String(message));
  }

  /* ---------- waiting-human notification badge ---------- */
  function renderPendingBadge() {
    const btn = document.getElementById('win-notify');
    const countEl = document.getElementById('win-notify-count');
    if (!btn || !countEl) return;
    const count = pendingItems.length;
    countEl.hidden = count === 0;
    countEl.textContent = count > 99 ? '99+' : String(count);
    btn.classList.toggle('has-pending', count > 0);
    const label = count > 0 ? `${count} waiting for human action` : 'No items waiting for human action';
    btn.title = count > 0 ? `${label} · Click to open notification center` : `${label} · Click to open notification center`;
    btn.setAttribute('aria-label', label);
  }

  async function refreshPending() {
    try {
      const res = await api.getPending();
      pendingItems = Array.isArray(res?.items) ? res.items : [];
      renderPendingBadge();
      if (notifyPanel?.classList.contains('open')) renderNotificationCenter();
    } catch (_) { /* keep last known badge */ }
  }

  /* ---------- notification center ---------- */
  function formatNotifyTime(ts) {
    const value = Number(ts) || 0;
    if (!value) return '';
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return '';
    const pad = n => String(n).padStart(2, '0');
    return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function decisionLabel(item) {
    const allow = item.decision === 'allow';
    if (item.timeout) return allow ? 'Keep waiting' : 'Terminate tool';
    return allow ? 'Allow' : 'Deny';
  }

  function renderNotificationCenter() {
    if (!notifyBody) return;
    const parts = [];
    if (pendingItems.length) {
      parts.push(`<div class="notify-section-title">Waiting for human action <em>${pendingItems.length}</em></div><div class="notify-pending-list">${pendingItems.map((item, index) => {
        const kind = item.type === 'approval' ? 'Tool approval' : (item.type === 'question' ? 'Question' : (item.type === 'design_review' ? 'Design review' : 'Waiting'));
        const sub = [item.projectName, item.conversationTitle, formatNotifyTime(item.createdAt)].filter(Boolean).join(' · ');
        return `<button class="notify-pending-item" type="button" data-notify-pending="${index}"><span class="notify-pending-main"><span class="notify-pending-title">${dom.esc(item.title || item.blockId || '')}</span><span class="notify-pending-sub">${dom.esc(sub)}</span></span><span class="notify-pending-kind">${dom.esc(kind)}</span></button>`;
      }).join('')}</div>`);
    }
    const approvals = notificationItems.filter(item => item && item.type === 'approval');
    parts.push(`<div class="notify-section-title">Approved commands <em>${approvals.length}</em></div>`);
    if (!notificationsLoaded && notificationsLoading) {
      parts.push('<div class="notify-empty">Loading…</div>');
    } else if (!approvals.length) {
      parts.push('<div class="notify-empty">No approval history</div>');
    } else {
      parts.push(`<div class="notify-approval-list">${approvals.map(item => {
        const decision = decisionLabel(item);
        const target = [item.projectName, item.conversationTitle, item.title].filter(Boolean).join(' · ');
        return `<div class="notify-approval-card">
          <div class="notify-approval-meta">
            <span class="notify-decision ${item.decision === 'allow' ? 'allow' : 'deny'}">${dom.esc(decision)}</span>
            <span class="notify-tool">${dom.esc(item.tool || 'tool')}</span>
            <span class="notify-time">${dom.esc(formatNotifyTime(item.createdAt))}</span>
          </div>
          ${target ? `<div class="notify-approval-target" title="${dom.esc(target)}">${dom.esc(target)}</div>` : ''}
          <pre class="notify-command">${dom.esc(item.command || '(no arguments)')}</pre>
        </div>`;
      }).join('')}</div>`);
    }
    notifyBody.innerHTML = parts.join('');
  }

  async function loadNotifications() {
    if (notificationsLoading) return;
    notificationsLoading = true;
    if (notifyPanel?.classList.contains('open')) renderNotificationCenter();
    try {
      const res = await api.getNotifications({ limit: 300, type: 'approval' });
      notificationItems = Array.isArray(res?.items) ? res.items : [];
      notificationsLoaded = true;
    } catch (_) {
      notificationsLoaded = true;
    } finally {
      notificationsLoading = false;
      if (notifyPanel?.classList.contains('open')) renderNotificationCenter();
    }
  }

  function openNotificationCenter() {
    if (!notifyPanel) return;
    notifyPanel.classList.add('open');
    notifyPanel.setAttribute('aria-hidden', 'false');
    document.getElementById('win-notify')?.classList.add('active');
    renderNotificationCenter();
    loadNotifications();
  }

  function closeNotificationCenter() {
    if (!notifyPanel) return;
    notifyPanel.classList.remove('open');
    notifyPanel.setAttribute('aria-hidden', 'true');
    document.getElementById('win-notify')?.classList.remove('active');
  }

  function toggleNotificationCenter() {
    if (notifyPanel?.classList.contains('open')) closeNotificationCenter();
    else openNotificationCenter();
  }

  function schedulePendingRefresh() {
    if (pendingRefreshTimer) return;
    pendingRefreshTimer = setTimeout(() => {
      pendingRefreshTimer = 0;
      refreshPending();
    }, 160);
  }

  async function goToPendingItem(targetItem = null) {
    if (!pendingItems.length) { refreshPending(); return; }
    const target = targetItem || pendingItems[0];
    if (!target) return;
    closeNotificationCenter();
    if (target.projectId) S.activeProjectId = target.projectId;
    if (target.conversationId && S.conversation?.id !== target.conversationId) {
      await selectConversation(target.conversationId);
    }
    if (target.type === 'design_review') {
      setMainView('canvas');
      YAH.board?.refresh?.();
    }
    if (S.conversation?.id === target.conversationId && YAH.state.blockById(target.blockId)) {
      YAH.state.setSelection([target.blockId], target.blockId);
      YAH.canvas.render();
      YAH.questionDrawer.render();
    }
    refreshPending();
  }

  function saveActive() {
    try {
      if (S.activeConversationId) localStorage.setItem('yah.activeConversation', S.activeConversationId);
      else localStorage.removeItem('yah.activeConversation');
      if (S.activeProjectId) localStorage.setItem('yah.activeProject', S.activeProjectId);
      else localStorage.removeItem('yah.activeProject');
    } catch (_) {}
  }

  /* ---------- project / requirement helpers ---------- */
  const STATUS_RANK = { doing: 0, review: 1, inbox: 2, done: 3 };

  function findRootInProjects(conversationId) {
    for (const project of S.projects || []) {
      const root = (project.roots || []).find(item => item.id === conversationId);
      if (root) return { project, root };
    }
    return null;
  }

  function pickPreferredRoot(project) {
    const roots = Array.isArray(project?.roots) ? project.roots.slice() : [];
    if (!roots.length) return null;
    roots.sort((a, b) => {
      const ra = STATUS_RANK[a.requirementStatus] ?? 9;
      const rb = STATUS_RANK[b.requirementStatus] ?? 9;
      if (ra !== rb) return ra - rb;
      return (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0);
    });
    return roots[0];
  }

  function currentProjectId() {
    const normal = (S.projects || []).filter(project => project.kind !== 'rhsi');
    return S.activeProjectId || S.conversation?.projectId || normal[0]?.id || S.projects?.[0]?.id || null;
  }

  function closeAutomationView() {
    if (!S.automationActive) return;
    S.automationActive = false;
    YAH.automation?.close?.();
  }

  function openAutomation() {
    YAH.automation?.open?.();
  }

  async function refreshProjects() {
    try {
      const res = await api.listProjects();
      S.projects = res.projects || [];
      const matched = S.activeConversationId ? findRootInProjects(S.activeConversationId) : null;
      if (S.activeConversationId && !matched) {
        conversationCache.delete(S.activeConversationId);
        S.activeConversationId = null;
        S.conversation = null;
        YAH.state.setConversation(null);
        YAH.canvas.resetView();
      } else if (matched && S.conversation) {
        S.conversation.title = matched.root.title;
        S.conversation.status = matched.root.requirementStatus || S.conversation.status;
        S.conversation.requirementInput = matched.root.requirementInput || S.conversation.requirementInput;
      }
      if (!S.activeProjectId || !S.projects.some(project => project.id === S.activeProjectId)) {
        const normal = S.projects.filter(project => project.kind !== 'rhsi');
        S.activeProjectId = matched?.project?.id || normal[0]?.id || S.projects[0]?.id || null;
      }
      saveActive();
      YAH.sidebar.render();
      YAH.automation?.onProjectsChanged?.();
      YAH.canvas.render();
      YAH.questionDrawer.render();
      syncGoalView();
    } catch (error) { toast(error.message); }
  }

  /* ---------- conversation selection ---------- */
  function cacheConversation(conv) {
    if (!conv?.id) return;
    conversationCache.delete(conv.id);
    conversationCache.set(conv.id, conv);
    while (conversationCache.size > CONVERSATION_CACHE_LIMIT) {
      conversationCache.delete(conversationCache.keys().next().value);
    }
  }

  function conversationRevision(conv) {
    const blocks = Array.isArray(conv?.blocks) ? conv.blocks : [];
    let stamp = 0;
    let newest = Number(conv?.updatedAt) || 0;
    for (const block of blocks) {
      const updated = Number(block?.updatedAt) || 0;
      if (updated > newest) newest = updated;
      const proc = Array.isArray(block?.process) ? block.process.length : 0;
      stamp = (stamp * 31 + updated + proc * 17 + String(block?.status || '').length * 13) % 1000000007;
    }
    return `${conv?.id || ''}|${conv?.title || ''}|${conv?.status || ''}|${blocks.length}|${newest}|${stamp}`;
  }

  function applyActiveConversation(conv) {
    if (!conv?.id) return;
    const previousProjectId = S.activeProjectId || S.conversation?.projectId || null;
    S.activeConversationId = conv.id;
    S.activeProjectId = conv.projectId;
    saveActive();
    cacheConversation(conv);
    YAH.state.setConversation(conv);
    YAH.sidebar.render();
    YAH.canvas.render();
    YAH.questionDrawer.render();
    if (previousProjectId !== conv.projectId) syncGoalView();
  }

  async function selectConversation(conversationId) {
    if (!conversationId) return;
    const seq = ++conversationSelectSeq;
    closeAutomationView();
    if (conversationFetchController) {
      try { conversationFetchController.abort(); } catch (_) {}
    }
    const controller = new AbortController();
    conversationFetchController = controller;
    const startedAt = performance.now();
    const cached = conversationCache.get(conversationId) || null;
    let cachedRevision = '';
    // Show the last known snapshot immediately; the network refresh below
    // replaces it with authoritative state without blocking the switch.
    if (cached) {
      applyActiveConversation(cached);
      cachedRevision = conversationRevision(cached);
    }
    try {
      const res = await api.getConversation(conversationId, { signal: controller.signal });
      if (seq !== conversationSelectSeq) return;
      const conv = res?.conversation;
      if (!conv) return;
      if (!cached || conversationRevision(conv) !== cachedRevision) applyActiveConversation(conv);
      YAH.perf?.event?.('task-open', performance.now() - startedAt, {
        conversationId,
        blocks: Array.isArray(conv.blocks) ? conv.blocks.length : 0,
        cached: !!cached,
      });
    } catch (error) {
      if (error?.name === 'AbortError' || controller.signal.aborted || seq !== conversationSelectSeq) return;
      if (!cached) toast(error.message || 'Failed to load workspace');
    } finally {
      if (conversationFetchController === controller) conversationFetchController = null;
    }
  }

  function replaceConversation(conversation) {
    if (!conversation) return;
    cacheConversation(conversation);
    YAH.state.setConversation(conversation);
    YAH.sidebar.render();
    YAH.canvas.render();
    YAH.questionDrawer.render();
  }

  async function switchToTask(conversationId, blockId = '') {
    if (!conversationId) return;
    if (conversationId !== S.activeConversationId) await selectConversation(conversationId);
    if (blockId) {
      requestAnimationFrame(() => YAH.canvas.highlightBlock(blockId, { scroll: true, center: true }));
    }
  }

  function handleTaskForked(res) {
    if (!res?.conversation) return;
    conversationSelectSeq += 1;
    if (conversationFetchController) {
      try { conversationFetchController.abort(); } catch (_) {}
    }
    closeAutomationView();
    if (Array.isArray(res.projects)) S.projects = res.projects;
    const previousProjectId = S.activeProjectId || S.conversation?.projectId || null;
    S.activeConversationId = res.conversation.id;
    S.activeProjectId = res.conversation.projectId;
    cacheConversation(res.conversation);
    YAH.state.setConversation(res.conversation);
    if (res.block?.id) YAH.state.setSelection([res.block.id], res.block.id);
    else YAH.state.clearSelection();
    saveActive();
    YAH.sidebar.render();
    YAH.canvas.render();
    YAH.questionDrawer.render();
    if (previousProjectId !== res.conversation.projectId) syncGoalView();
    if (res.block?.id) requestAnimationFrame(() => YAH.canvas.highlightBlock(res.block.id, { scroll: true, center: true }));
    toast('Forked workspace created', 'success');
  }

  function handleNoteSent(res) {
    if (!res) return;
    if (Array.isArray(res.projects)) S.projects = res.projects;
    if (res.conversation && S.conversation?.id === res.conversation.id) {
      cacheConversation(res.conversation);
      YAH.state.setConversation(res.conversation);
    }
    YAH.sidebar.render();
    YAH.canvas.render();
    YAH.questionDrawer.render();
    if (res.block?.id && res.conversation?.id === S.activeConversationId) {
      requestAnimationFrame(() => YAH.canvas.highlightBlock(res.block.id, { scroll: true, center: true }));
    }
  }

  /* ---------- detached windows ---------- */
  function openCompactWindow(blockId) {
    if (!blockId) return;
    const conv = S.conversation;
    const payload = { blockId, conversationId: conv?.id || '', projectId: conv?.projectId || S.activeProjectId || '' };
    if (window.yah?.openCompactWindow) {
      window.yah.openCompactWindow(payload).catch(() => {});
      return;
    }
    const q = `blockId=${encodeURIComponent(blockId)}&conversationId=${encodeURIComponent(payload.conversationId)}&projectId=${encodeURIComponent(payload.projectId)}`;
    window.open(`/compact.html?${q}`, '_blank', 'popup=yes,width=1080,height=720');
  }

  function compactBlockSeed(block) {
    if (!block) return null;
    // The live conversation snapshot carries the whole work process array; the
    // detail window only needs the lightweight fields for first paint and
    // fetches the full block/calls from the local API right after.
    return { ...block, process: [] };
  }

  function openBlockWindow(blockId, conversationIdOverride = '') {
    if (!blockId) return;
    const activeConv = S.conversation;
    let conv = activeConv && (!conversationIdOverride || activeConv.id === conversationIdOverride) ? activeConv : null;
    let block = conv ? (conv.blocks || []).find(item => item.id === blockId) || null : null;
    if (!block && activeConv && activeConv.id === (conversationIdOverride || activeConv.id)) {
      block = YAH.state.blockById(blockId) || null;
      if (block) conv = conv || activeConv;
    }
    if (block?.kind === 'compact') { openCompactWindow(blockId); return; }
    const conversationId = conv?.id || conversationIdOverride || activeConv?.id || '';
    const projectId = conv?.projectId || S.activeProjectId || '';
    const payload = {
      blockId,
      conversationId,
      projectId,
      // Terminal Blocks get an immediate seed (process stripped) for first
      // paint; live Blocks show the skeleton and receive their detail shortly.
      seed: block && conv && ['done', 'error', 'cancelled'].includes(block.status) ? {
        block: compactBlockSeed(block),
        conversation: { id: conv.id, projectId: conv.projectId || null, title: conv.title || '', status: conv.status || '', skillVersions: conv.skillVersions || {} },
      } : null,
    };
    if (window.yah?.openBlockWindow) {
      window.yah.openBlockWindow(payload).catch(() => {});
      return;
    }
    const q = `window=block&blockId=${encodeURIComponent(payload.blockId)}&conversationId=${encodeURIComponent(payload.conversationId)}&projectId=${encodeURIComponent(payload.projectId)}`;
    window.open(`/window.html?${q}`, '_blank', 'popup=yes,width=940,height=660');
  }

  async function openWorktreeFolder(blockId) {
    if (!blockId) return;
    if (window.yah?.openWorktreeFolder) {
      const res = await window.yah.openWorktreeFolder({ blockId }).catch(error => ({ ok: false, error: error?.message || String(error) }));
      if (res && res.ok === false) toast(res.error || 'Failed to open chain worktree folder');
      return;
    }
    try {
      const res = await api.getBlockWorktree(blockId);
      if (res?.path) toast(res.path, 'success');
    } catch (error) {
      toast(error.message || 'Failed to open chain worktree folder');
    }
  }

  async function openWorkspaceFolder(conversationId) {
    if (!conversationId) return;
    const matched = findRootInProjects(conversationId);
    if (!matched) { toast('Workspace not found'); return; }
    if (matched.project?.kind === 'rhsi') { toast('RHSI project has no workspace directory'); return; }
    let path = String(matched.root?.workspaceDir || '');
    if (!path) {
      try {
        const res = await api.getConversationWorkspace(conversationId);
        path = String(res?.path || '');
      } catch (error) {
        toast(error.message || 'Failed to read workspace directory');
        return;
      }
    }
    if (!path) { toast('Failed to read workspace directory'); return; }
    if (window.yah?.openWorktreePath) {
      const res = await window.yah.openWorktreePath({ path }).catch(error => ({ ok: false, error: error?.message || String(error) }));
      if (res && res.ok === false) toast(res.error || 'Failed to open workspace folder');
      return;
    }
    toast(path, 'success');
  }

  function openReportWindow(blockId) {
    if (!blockId) return;
    const block = YAH.state.blockById(blockId);
    const payload = { blockId, seed: block ? { block: { id: block.id, result: block.result || '' } } : null };
    if (window.yah?.openReportWindow) {
      window.yah.openReportWindow(payload).catch(() => {});
      return;
    }
    window.open(`/window.html?window=report&blockId=${encodeURIComponent(blockId)}`, '_blank', 'popup=yes,width=860,height=720');
  }

  function openWorkMemoryWindow(projectId) {
    const pid = projectId || currentProjectId();
    if (!pid) return;
    if (window.yah?.openWorkMemoryWindow) {
      window.yah.openWorkMemoryWindow({ projectId: pid }).catch(() => {});
      return;
    }
    window.open(`/window.html?window=work-memory&projectId=${encodeURIComponent(pid)}`, '_blank', 'popup=yes,width=980,height=680');
  }

  function openGoalBoardWindow(projectId) {
    const pid = projectId || currentProjectId();
    if (!pid) return;
    if (window.yah?.openGoalBoardWindow) {
      window.yah.openGoalBoardWindow({ projectId: pid }).catch(() => {});
      return;
    }
    window.open(`/window.html?window=goal-board&projectId=${encodeURIComponent(pid)}`, '_blank', 'popup=yes,width=860,height=760');
  }

  function openEnvWindow(projectId) {
    const pid = projectId || S.conversation?.projectId || currentProjectId();
    if (!pid) return;
    if (window.yah?.openEnvWindow) {
      window.yah.openEnvWindow({ projectId: pid }).catch(() => {});
      return;
    }
    window.open(`/window.html?window=env&projectId=${encodeURIComponent(pid)}`, '_blank', 'popup=yes,width=620,height=360');
  }

  // Open the Agent window for one project (projectId given) or for the System
  // Agent templates (projectId empty). Each project always has only its own
  // Worker + Orchestrator Agents.
  function openAgentConfigWindow(agentId = 'worker', projectId = '') {
    const id = String(agentId || 'worker').trim() || 'worker';
    const pid = String(projectId || '').trim();
    if (window.yah?.openAgentConfigWindow) {
      window.yah.openAgentConfigWindow(pid ? { agentId: id, projectId: pid } : { agentId: id, scope: 'system' }).catch(() => {});
      return;
    }
    const q = new URLSearchParams({ window: 'agent-config', agentId: id });
    if (pid) q.set('projectId', pid);
    else q.set('scope', 'system');
    window.open(`/window.html?${q.toString()}`, '_blank', 'popup=yes,width=1180,height=700');
  }

  function openAuxWindow(kind) {
    const method = { tools: 'openToolsWindow', provider: 'openProviderWindow', settings: 'openSettingsWindow' }[kind];
    if (method && window.yah?.[method]) {
      window.yah[method]().catch(() => {});
      return;
    }
    if (kind === 'provider') {
      window.open('/provider', '_blank', 'popup=yes,width=1156,height=916');
      return;
    }
    const size = { tools: 'width=920,height=750', settings: 'width=720,height=680' }[kind] || '';
    window.open(`/window.html?window=${kind}`, '_blank', `popup=yes,${size}`);
  }

  /* ---------- workspaces + chains + Space dock ---------- */
  async function createTask(projectId, agentId = '', agentName = '') {
    const pid = projectId || currentProjectId();
    if (!pid) { toast('Create or select a project first'); return; }
    if (workspaceCreateBusy) return;
    workspaceCreateBusy = true;
    // Show a skeleton row immediately inside the matching project instead of
    // hijacking the whole window. The real row replaces it only after the
    // workspace clone, branch and Main Chain are ready.
    YAH.sidebar.setWorkspacePending(pid, true);
    const seq = ++conversationSelectSeq;
    closeAutomationView();
    try {
      const res = await api.createTask(pid, agentId ? { agentId } : {});
      if (seq !== conversationSelectSeq) {
        YAH.sidebar.clearWorkspacePending(pid);
        await refreshProjects();
        return;
      }
      YAH.sidebar.clearWorkspacePending(pid, { render: false });
      S.projects = res.projects || S.projects;
      S.activeProjectId = res.conversation.projectId;
      S.activeConversationId = res.conversation.id;
      YAH.state.setConversation(res.conversation);
      YAH.state.clearSelection();
      saveActive();
      YAH.sidebar.render();
      YAH.canvas.resetView();
      YAH.canvas.render();
      YAH.questionDrawer.render();
      syncGoalView();
      if (agentName) toast(`${agentName} created a new chain`, 'success');
      else toast(`Created ${res.conversation.title || 'workspace'}`, 'success');
    } catch (error) {
      YAH.sidebar.clearWorkspacePending(pid);
      toast(error.message || 'Failed to create workspace');
    } finally {
      workspaceCreateBusy = false;
      YAH.sidebar.clearWorkspacePending(pid, { render: false });
    }
  }

  // New chain inside the current workspace: every chain is a root Agent node
  // with its own tracked-only git worktree branch. When no workspace exists
  // yet, create a workspace together with its first Orchestrator chain.
  async function createChain() {
    const pid = currentProjectId();
    if (!pid) { toast('Create or select a project first'); return; }
    const conv = S.conversation;
    if (!conv) {
      await createTask(pid, 'orch');
      return;
    }
    const seq = ++conversationSelectSeq;
    closeAutomationView();
    try {
      const res = await api.createAgentNode(conv.id, { agentId: 'orch' });
      if (seq !== conversationSelectSeq) return;
      S.projects = res.projects || S.projects;
      S.activeProjectId = conv.projectId || currentProjectId();
      S.activeConversationId = conv.id;
      YAH.state.setConversation(res.conversation);
      if (res.block?.id) YAH.state.setSelection([res.block.id], res.block.id);
      saveActive();
      YAH.sidebar.render();
      YAH.canvas.render();
      YAH.questionDrawer.render();
      if (res.block?.id) requestAnimationFrame(() => YAH.canvas.highlightBlock(res.block.id, { scroll: true }));
      toast('New chain created', 'success');
    } catch (error) {
      toast(error.message || 'Failed to create chain');
    }
  }

  // Dropping an Agent onto the canvas adds a new Agent node to the current
  // conversation (current canvas). Only when no conversation exists does it
  // start a fresh Agent-rooted conversation.
  async function addAgentToCanvas(agentId, agentName) {
    const conv = S.conversation;
    if (!conv) {
      await createTask(currentProjectId(), agentId, agentName);
      return;
    }
    try {
      const res = await api.createAgentNode(conv.id, { agentId });
      S.projects = res.projects || S.projects;
      YAH.state.setConversation(res.conversation);
      if (res.block?.id) YAH.state.setSelection([res.block.id], res.block.id);
      saveActive();
      YAH.sidebar.render();
      YAH.canvas.render();
      YAH.questionDrawer.render();
      if (res.block?.id) requestAnimationFrame(() => YAH.canvas.highlightBlock(res.block.id, { scroll: true }));
      toast(`${agentName || 'Agent'} node added to the current canvas`, 'success');
    } catch (error) {
      toast(error.message || 'Failed to add Agent node');
    }
  }

  function autoGrowSpace() {
    spaceInput.style.height = 'auto';
    spaceInput.style.height = `${Math.min(spaceInput.scrollHeight, 88)}px`;
  }

  function conversationAgentBlock() {
    return (S.conversation?.blocks || []).find(block => block.kind === 'agent') || null;
  }

  function focusComposer() {
    if (!currentProjectId()) { toast('Create or select a project first'); return; }
    autoGrowSpace();
    requestAnimationFrame(() => spaceInput.focus());
  }

  function openSpace() {
    focusComposer();
  }

  async function submitSpace() {
    if (spaceSubmitting) return;
    const text = String(spaceInput.value || '').trim();
    if (!text) { spaceInput.focus(); return; }
    const activeConv = S.conversation;
    const projectId = activeConv?.projectId || currentProjectId();
    if (!projectId) { spaceError.textContent = 'Create or select a project first'; return; }
    conversationSelectSeq += 1;
    closeAutomationView();
    spaceSubmitting = true;
    spaceError.textContent = '';
    spaceInput.value = '';
    autoGrowSpace();
    try {
      // Every input box sends requirements into the goal system (raw
      // requirement -> goal board -> Orchestrator loop).
      const res = await api.addRawRequirement(projectId, { conversationId: activeConv?.id || '', input: text });
      S.projects = res.projects || S.projects;
      if (res.conversation) {
        const conv = res.conversation;
        S.activeConversationId = conv.id;
        S.activeProjectId = conv.projectId;
        YAH.state.setConversation(conv);
        if (res.block?.id) YAH.state.setSelection([res.block.id], res.block.id);
        saveActive();
        YAH.sidebar.render();
        if (res.block?.id && YAH.canvas.selectChain) YAH.canvas.selectChain(res.block.id, { keepSelection: true });
        else YAH.canvas.render();
        YAH.questionDrawer.render();
        if (res.block?.id) requestAnimationFrame(() => YAH.canvas.highlightBlock(res.block.id, { scroll: true, center: false }));
      }
      toast('Requirement submitted to goal board', 'success');
      syncGoalView();
    } catch (error) {
      spaceInput.value = text;
      autoGrowSpace();
      spaceError.textContent = error.message || 'Submission failed';
    } finally {
      spaceSubmitting = false;
      requestAnimationFrame(() => spaceInput.focus());
    }
  }

  /* ---------- selection ---------- */
  function selectBlock(id, { additive = false } = {}) {
    if (!YAH.state.blockById(id)) return;
    if (additive) {
      const current = Array.isArray(S.selectedBlockIds) ? S.selectedBlockIds.slice() : [];
      const wasSelected = current.includes(id);
      const next = wasSelected ? current.filter(item => item !== id) : [...current, id];
      const primary = wasSelected ? (next[next.length - 1] || null) : id;
      YAH.state.setSelection(next, primary);
      YAH.canvas.render();
      return;
    }
    YAH.state.setSelection([id], id);
    YAH.canvas.render();
  }

  function clearSelection() {
    YAH.state.clearSelection();
    YAH.canvas.render();
  }

  async function resolveBlock(blockId, payload) {
    try {
      await api.resolveBlock(blockId, payload);
      if (S.conversation) {
        const res = await api.getConversation(S.conversation.id);
        if (S.conversation && res.conversation.id === S.conversation.id) replaceConversation(res.conversation);
      }
    } catch (error) {
      toast(error.message || 'Submission failed');
      throw error;
    }
  }

  async function applyBlockDeletion(result) {
    if (!result) return;
    const conversationId = result.conversationId;
    if (!S.conversation || conversationId !== S.conversation.id) {
      if (Array.isArray(result.projects)) {
        S.projects = result.projects;
        YAH.state.replaceProjectList(S.projects);
        YAH.sidebar.render();
      }
      return;
    }
    if (Array.isArray(result.projects)) {
      S.projects = result.projects;
      YAH.state.replaceProjectList(S.projects);
    }
    let conversation = result.conversation;
    if (!conversation) {
      try {
        conversation = (await api.getConversation(conversationId)).conversation;
      } catch (_) { return; }
    }
    replaceConversation(conversation);
  }

  async function deleteNode(blockId) {
    if (!blockId) return;
    const target = YAH.state.blockById(blockId);
    if (!target) return;
    try {
      const res = await api.deleteBlock(blockId);
      await applyBlockDeletion(res);
      const count = Array.isArray(res.blockIds) ? res.blockIds.length : 1;
      toast(`Deleted ${count} nodes`, 'success');
    } catch (error) {
      toast(error.message || 'Delete failed');
    }
  }

  async function stopBackgroundBlock(blockId) {
    if (!blockId) return;
    try {
      const res = await api.stopBackgroundBlock(blockId);
      await applyBlockDeletion(res);
    } catch (error) {
      toast(error.message || 'Failed to stop background task');
    }
  }

  async function controlBlock(blockId, action) {
    if (!blockId || !action) return;
    try {
      if (action === 'pause') await api.pauseBlock(blockId);
      else if (action === 'restart') await api.restartBlock(blockId);
      else if (action === 'terminate') await api.terminateBlock(blockId);
      else if (action === 'redispatch') await api.redispatchBlock(blockId);
    } catch (error) {
      const label = action === 'pause' ? 'Pause failed' : action === 'terminate' ? 'Terminate failed' : action === 'redispatch' ? 'Redispatch failed' : 'Restart failed';
      toast(error.message || label);
    }
  }

  function openNodeContextMenu(nodeId, x, y) {
    const block = YAH.state.blockById(nodeId);
    if (!block || block.kind === 'agent') return;
    YAH.contextmenu.open([
      {
        label: 'Delete',
        icon: dom.ICONS.trash,
        danger: true,
        action: () => deleteNode(nodeId),
      },
    ], x, y);
  }

  /* ---------- events ---------- */
  function handleProjectsPayload(event) {
    const activeIdBefore = S.activeConversationId;
    const hadConversation = !!S.conversation;
    YAH.state.replaceProjectList(event.projects || []);
    let conversationChanged = false;
    const matched = S.activeConversationId ? findRootInProjects(S.activeConversationId) : null;
    if (matched && S.conversation) {
      if (S.conversation.title !== matched.root.title) {
        S.conversation.title = matched.root.title;
        conversationChanged = true;
      }
      const nextStatus = matched.root.requirementStatus || S.conversation.status;
      if (S.conversation.status !== nextStatus) {
        S.conversation.status = nextStatus;
        conversationChanged = true;
      }
      if (matched.root.requirementInput && S.conversation.requirementInput !== matched.root.requirementInput) {
        S.conversation.requirementInput = matched.root.requirementInput;
        conversationChanged = true;
      }
    }
    if (hadConversation && !S.conversation) {
      if (activeIdBefore) conversationCache.delete(activeIdBefore);
      const project = (S.projects || []).find(item => item.kind !== 'rhsi' && item.id === S.activeProjectId)
        || (S.projects || []).find(item => item.kind !== 'rhsi' && (item.roots || []).length)
        || (S.projects || []).find(item => (item.roots || []).length);
      const pick = project ? pickPreferredRoot(project) : null;
      YAH.sidebar.render();
      YAH.automation?.onProjectsChanged?.();
      syncGoalView();
      if (pick) selectConversation(pick.id);
      return { skipCanvas: true, canvas: false, drawer: false };
    }
    YAH.sidebar.render();
    YAH.automation?.onProjectsChanged?.();
    syncGoalView();
    return { skipCanvas: false, canvas: conversationChanged, drawer: conversationChanged };
  }

  function scheduleVisualFlush() {
    if (visualFlushRaf) return;
    visualFlushRaf = requestAnimationFrame(flushVisualUpdates);
  }

  function flushVisualUpdates() {
    visualFlushRaf = 0;
    const streamIds = pendingStreamBlockIds;
    pendingStreamBlockIds = new Set();
    const projectsEvent = pendingProjectsEvent;
    pendingProjectsEvent = null;
    let fullCanvas = pendingFullCanvas;
    pendingFullCanvas = false;
    let drawer = pendingDrawer;
    pendingDrawer = false;
    if (projectsEvent) {
      const result = handleProjectsPayload(projectsEvent);
      if (result.skipCanvas) return;
      if (result.canvas) fullCanvas = true;
      if (result.drawer) drawer = true;
    }
    if (streamIds.size) {
      // Streaming only patches the changed card(s), never the whole chain panel.
      // On a full repaint, invalidate the mutated Block's cached card instead.
      for (const id of streamIds) {
        if (fullCanvas) YAH.canvas.invalidateBlock?.(id);
        else YAH.canvas.updateStreamBlock?.(id);
      }
    }
    if (fullCanvas) {
      YAH.canvas.render();
      YAH.questionDrawer.render();
      return;
    }
    if (drawer) YAH.questionDrawer.render();
  }

  function startEvents() {
    if (eventSource) eventSource.close();
    eventSource = api.subscribeEvents(event => {
      if (event.type === 'block-stream') {
        const block = S.conversation ? YAH.state.blockById(event.blockId) : null;
        if (!block) return;
        YAH.dom.applyBlockStream(block, event);
        pendingStreamBlockIds.add(block.id);
        scheduleVisualFlush();
        return;
      }
      YAH.automation?.onEvent?.(event);
      YAH.backgroundView?.onEvent?.(event);
      if (event.type === 'block') {
        const changed = event.block;
        if (changed) {
          YAH.board?.onBlockUpdate?.(changed);
          if (['running', 'waiting', 'done', 'error', 'cancelled'].includes(changed.status)) {
            const changedProjectId = findRootInProjects(changed.conversationId)?.project?.id || '';
            if (changedProjectId && changedProjectId === currentProjectId()) YAH.goalView?.onEvent?.(changed);
          }
        }
        if (changed && (changed.status === 'waiting' || pendingItems.some(item => item.blockId === changed.id))) {
          schedulePendingRefresh();
        }
      } else if (event.type === 'blocks.deleted' || event.type === 'blocks.cancelled') {
        schedulePendingRefresh();
      }
      if (event.type === 'board') {
        YAH.board?.onBoardEvent?.(event.projectId || '');
        return;
      }
      if (event.type === 'design') {
        if (!event.projectId || event.projectId === currentProjectId()) YAH.board?.onDesignEvent?.(event.designId || '');
        return;
      }
      if (event.type === 'goals') {
        YAH.goalView?.onEvent?.(event);
        return;
      }
      if (event.type === 'report') {
        const report = event.report || {};
        toast(`Completion report received: ${report.title || 'Requirement completion report'}`, 'success');
        YAH.goalView?.onEvent?.(event);
        return;
      }
      if (event.type === 'projects') {
        pendingProjectsEvent = event;
        scheduleVisualFlush();
        return;
      }
      if (event.type === 'block') {
        const block = event.block;
        if (!block || !S.conversation || block.conversationId !== S.conversation.id) return;
        // Drop the matching skeleton placeholder as soon as the real block
        // arrives over SSE (may beat the POST response).
        const temp = (S.conversation.blocks || []).find(item => item.inputMeta?.optimistic
          && (item.parentBlockId === block.parentBlockId || !item.parentBlockId)
          && String(item.input || '') === String(block.input || ''));
        if (temp) removeOptimisticBlock(temp.id);
        YAH.state.upsertBlock(block);
        pendingFullCanvas = true;
        pendingDrawer = true;
        scheduleVisualFlush();
      } else if (event.type === 'blocks.cancelled') {
        if (!S.conversation) return;
        let changed = false;
        for (const id of event.blockIds || []) {
          const block = YAH.state.blockById(id);
          if (block) {
            block.status = 'cancelled';
            YAH.canvas.invalidateBlock?.(id);
            changed = true;
          }
        }
        if (changed) {
          pendingFullCanvas = true;
          pendingDrawer = true;
          scheduleVisualFlush();
        }
      } else if (event.type === 'blocks.deleted') {
        if (!S.conversation || event.conversationId !== S.conversation.id) return;
        if (!(event.blockIds || []).some(id => YAH.state.blockById(id))) return;
        applyBlockDeletion(event).catch(() => {});
      } else if (event.type === 'blocks.archived') {
        if (!S.conversation || event.conversationId !== S.conversation.id) return;
        api.getConversation(S.conversation.id).then(res => {
          if (S.conversation && res.conversation.id === S.conversation.id) replaceConversation(res.conversation);
        }).catch(() => {});
      } else if (event.type === 'notification') {
        if (event.notification) {
          notificationItems = [event.notification, ...notificationItems.filter(item => item.id !== event.notification.id)];
          notificationsLoaded = true;
        }
        if (notifyPanel?.classList.contains('open')) renderNotificationCenter();
      } else if (event.type === 'approval-reminder') {
        refreshPending();
        const tool = event.tool || 'Tool';
        const minutes = Math.max(1, Math.round((Number(event.elapsedMs) || 0) / 60000));
        toast(`Tool "${tool}" is still waiting for your decision (waited ${minutes} min): keep waiting or terminate the tool`, 'warning');
        YAH.questionDrawer?.render?.();
      }
    });
  }

  /* ---------- modal callbacks ---------- */
  YAH.modals.configure({
    onProjectCreated: async project => {
      try {
        const res = await api.listProjects();
        S.projects = res.projects || [];
        S.activeProjectId = project.id;
        S.activeConversationId = null;
        S.conversation = null;
        YAH.state.setConversation(null);
        saveActive();
        YAH.sidebar.render();
        YAH.canvas.resetView();
        YAH.canvas.render();
        YAH.questionDrawer.render();
        syncGoalView();
        toast(`Project "${project.name}" created`, 'success');
      } catch (error) { toast(error.message); }
    },
    onConversationRenamed: async conversation => {
      if (S.conversation && S.conversation.id === conversation.id) S.conversation.title = conversation.title;
      await refreshProjects();
      toast('Renamed', 'success');
    },
    onConversationPublished: async res => {
      await refreshProjects();
      const target = res?.targetBranch || '';
      toast(res?.queued ? `Workspace publish prompt queued for ${target}` : `Workspace publish requested for ${target}`, 'success');
    },
    onConversationDeleted: async conversationId => {
      conversationCache.delete(conversationId);
      const wasActive = S.activeConversationId === conversationId;
      if (wasActive) {
        S.activeConversationId = null;
        S.conversation = null;
        YAH.state.setConversation(null);
      }
      await refreshProjects();
      if (wasActive) {
        const project = (S.projects || []).find(item => item.id === S.activeProjectId);
        const pick = pickPreferredRoot(project);
        if (pick) await selectConversation(pick.id);
        else {
          YAH.sidebar.render();
          YAH.canvas.resetView();
          YAH.canvas.render();
        }
      }
      toast('Workspace deleted', 'success');
    },
    onProjectRenamed: async project => {
      await refreshProjects();
      toast(`Project renamed to "${project.name}"`, 'success');
    },
    onProjectDeleted: async projectId => {
      const activeDeleted = S.activeProjectId === projectId;
      if (S.conversation && S.conversation.projectId === projectId) {
        S.activeConversationId = null;
        S.conversation = null;
        YAH.state.setConversation(null);
      }
      await refreshProjects();
      if (activeDeleted) {
        const normal = (S.projects || []).filter(item => item.kind !== 'rhsi');
        S.activeProjectId = normal[0]?.id || (S.projects || [])[0]?.id || null;
        saveActive();
        const project = (S.projects || []).find(item => item.id === S.activeProjectId);
        const pick = pickPreferredRoot(project);
        if (pick) await selectConversation(pick.id);
        else {
          YAH.sidebar.render();
          YAH.canvas.resetView();
          YAH.canvas.render();
        }
      }
      toast('Project deleted', 'success');
    },
  });

  /* ---------- configure modules ---------- */
  YAH.sidebar.configure({
    onSelectConversation: id => selectConversation(id),
    onOpenAutomation: () => openAutomation(),
    onNewProject: () => YAH.modals.openNewProject(),
    onNewWorkspace: projectId => createTask(projectId),
    onNewTask: projectId => createTask(projectId),
    onEnv: projectId => openEnvWindow(projectId),
    onWorkMemory: projectId => openWorkMemoryWindow(projectId),
    onGoalBoard: projectId => openGoalBoardWindow(projectId),
    onConversationContextMenu: (conversationId, x, y) => {
      const matched = findRootInProjects(conversationId);
      const isRhsi = matched?.project?.kind === 'rhsi';
      const items = [];
      if (!isRhsi) {
        items.push({
          label: 'Initialize Workspace',
          icon: dom.ICONS.agent,
          action: () => api.initializeWorkspace(conversationId, { force: true })
            .then(() => toast('Workspace initialization prompt queued', 'success'))
            .catch(error => toast(error.message || 'Failed to queue initialization')),
        });
        items.push({
          label: 'Merge Chains into Workspace',
          icon: dom.ICONS.publish,
          action: () => api.integrateWorkspace(conversationId)
            .then(res => toast(res.queued ? `${res.queued} chain merge prompt${res.queued === 1 ? '' : 's'} queued` : 'No unmerged chains found', 'success'))
            .catch(error => toast(error.message || 'Failed to queue chain merge')),
        });
      }
      items.push({ label: 'Publish Workspace…', icon: dom.ICONS.publish, action: () => YAH.modals.openPublishConversation(conversationId) });
      if (!isRhsi) {
        items.push({ label: 'Open workspace folder', icon: dom.ICONS.folder, action: () => openWorkspaceFolder(conversationId) });
      } else {
        items.push({ label: 'Rename', icon: dom.ICONS.edit, action: () => YAH.modals.openRenameConversation(conversationId) });
      }
      items.push({ label: 'Delete', icon: dom.ICONS.trash, danger: true, action: () => YAH.modals.openDeleteConversation(conversationId) });
      YAH.contextmenu.open(items, x, y);
    },
    onProjectContextMenu: (projectId, x, y) => {
      YAH.contextmenu.open([
        { label: 'Rename', icon: dom.ICONS.edit, action: () => YAH.modals.openRenameProject(projectId) },
        { label: 'Delete', icon: dom.ICONS.trash, danger: true, action: () => YAH.modals.openDeleteProject(projectId) },
      ], x, y);
    },
    onOpenProjectAgent: projectId => openAgentConfigWindow('worker', projectId),
    onOpenTools: () => openAuxWindow('tools'),
    onOpenProvider: () => openAuxWindow('provider'),
    onOpenSettings: () => openAuxWindow('settings'),
  });
  YAH.taskSwitcher?.configure({
    onSwitch: id => selectConversation(id),
  });
  YAH.canvas.configure({
    onSelect: (id, opts) => selectBlock(id, opts),
    onContextMenu: (id, x, y) => openNodeContextMenu(id, x, y),
    onOpen: id => openBlockWindow(id),
    onOpenReport: id => openReportWindow(id),
    onOpenWorktree: id => openWorktreeFolder(id),
    onBlockControl: (id, action) => controlBlock(id, action),
    onStopBackground: id => stopBackgroundBlock(id),
    onClearSelection: () => clearSelection(),
    onDropAgent: (agentId, agentName) => addAgentToCanvas(agentId, agentName),
    onOpenTaskSwitcher: () => YAH.taskSwitcher?.open?.(),
    onSwitchTask: (conversationId, blockId) => switchToTask(conversationId, blockId),
    onTaskForked: res => handleTaskForked(res),
    onNewChain: () => createChain(),
    onNewQuestion: () => openSpace(),
    onToast: (message, tone) => toast(message, tone === 'error' ? 'error' : 'success'),
  });
  YAH.board?.configure({
    onSwitchTask: (conversationId, blockId) => switchToTask(conversationId, blockId),
    onOpenBlock: (blockId, conversationId) => openBlockWindow(blockId, conversationId),
    onNoteSent: res => handleNoteSent(res),
  });
  YAH.questionDrawer.configure({
    onResolve: (blockId, payload) => resolveBlock(blockId, payload),
  });
  YAH.automation?.configure({
    onToast: (message, tone) => toast(message, tone === 'error' ? 'error' : 'success'),
    onOpenConversation: id => selectConversation(id),
  });

  document.addEventListener('click', ev => {
    const btn = ev.target?.closest?.('[data-space-view]');
    if (!btn) return;
    ev.preventDefault();
    ev.stopPropagation();
    setMainView(btn.dataset.spaceView);
  });
  setMainView(mainView);
  spaceInput.addEventListener('input', () => {
    autoGrowSpace();
    if (spaceError.textContent) spaceError.textContent = '';
  });
  spaceInput.addEventListener('keydown', ev => {
    if (ev.isComposing) return;
    if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); spaceInput.blur(); return; }
    if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); submitSpace(); }
  });
  document.getElementById('space-send')?.addEventListener('click', ev => {
    ev.preventDefault();
    submitSpace();
  });

  /* ---------- window controls / keyboard ---------- */
  document.addEventListener('contextmenu', ev => ev.preventDefault());
  window.addEventListener('contextmenu', ev => ev.preventDefault());
  function bindWindowControls() {
    if (window.yah || new URLSearchParams(location.search).get('shell') === 'electron') {
      document.body.classList.add('electron');
    }
    document.getElementById('win-min').addEventListener('click', () => window.yah?.minimize?.());
    document.getElementById('win-max').addEventListener('click', () => window.yah?.maximize?.());
    document.getElementById('win-close').addEventListener('click', () => window.yah?.close?.());
    document.getElementById('win-notify')?.addEventListener('click', ev => {
      ev.stopPropagation();
      toggleNotificationCenter();
    });
    notifyClose?.addEventListener('click', () => closeNotificationCenter());
    notifyBody?.addEventListener('click', ev => {
      const btn = ev.target.closest?.('[data-notify-pending]');
      if (!btn) return;
      const index = Number(btn.dataset.notifyPending);
      const item = pendingItems[index];
      if (item) goToPendingItem(item);
    });
    document.addEventListener('click', ev => {
      if (!notifyPanel?.classList.contains('open')) return;
      if (ev.target.closest?.('#notify-panel') || ev.target.closest?.('#win-notify')) return;
      closeNotificationCenter();
    });
    const syncWindowMaximized = () => {
      if (!window.yah?.isMaximized) return;
      Promise.resolve(window.yah.isMaximized()).then(maximized => {
        document.body.classList.toggle('window-maximized', !!maximized);
      }).catch(() => {});
    };
    syncWindowMaximized();
    window.yah?.onWindowActivity?.(syncWindowMaximized);
  }
  document.addEventListener('keydown', ev => {
    if (ev.key === 'Escape') {
      if (notifyPanel?.classList.contains('open')) { ev.preventDefault(); closeNotificationCenter(); }
      return;
    }
    if (ev.code !== 'Space' || ev.repeat || ev.ctrlKey || ev.metaKey || ev.altKey) return;
    if (overlay.classList.contains('open')) return;
    if (document.body.classList.contains('context-menu-open')) return;
    const target = ev.target;
    const tag = target && target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (target && target.isContentEditable)) return;
    ev.preventDefault();
    focusComposer();
  });

  /* ---------- boot ---------- */
  async function boot() {
    const bootStart = performance.now();
    const finishBootPerf = (extra = {}) => {
      YAH.perf?.mark?.('boot-done');
      YAH.perf?.paint?.('first-paint');
      YAH.perf?.report?.({ bootMs: Math.round(performance.now() - bootStart), ...extra });
    };
    YAH.perf?.mark?.('boot-start');
    bindWindowControls();
    refreshPending();
    setInterval(refreshPending, 8000);
    try {
      const bootData = await api.bootstrap();
      YAH.perf?.mark?.('bootstrap-done');
      S.projects = bootData.projects || [];
      S.agents = bootData.agents || [];
      S.skills = bootData.skills || [];
      S.tools = bootData.tools || [];
      S.provider = bootData.provider || null;
      S.settings = bootData.settings || null;
      startEvents();
      let savedConversation = null;
      let savedProject = null;
      try {
        savedConversation = localStorage.getItem('yah.activeConversation');
        savedProject = localStorage.getItem('yah.activeProject');
      } catch (_) {}
      const saved = savedConversation ? findRootInProjects(savedConversation) : null;
      if (saved) {
        await selectConversation(savedConversation);
        finishBootPerf({ conversationId: savedConversation });
        return;
      }
      let project = savedProject ? S.projects.find(item => item.id === savedProject) : null;
      if (!project || project.kind === 'rhsi' || !(project.roots || []).length) {
        const normal = S.projects.filter(item => item.kind !== 'rhsi');
        project = normal.find(item => (item.roots || []).length) || normal[0] || null;
      }
      S.activeProjectId = project?.id || null;
      if (project) {
        const pick = pickPreferredRoot(project);
        if (pick) {
          await selectConversation(pick.id);
          finishBootPerf({ conversationId: pick.id });
          return;
        }
      }
      YAH.sidebar.render();
      YAH.canvas.resetView();
      YAH.canvas.render();
      YAH.questionDrawer.render();
      finishBootPerf();
    } catch (error) {
      console.error(error);
      toast(error.message || 'Failed to start');
    }
  }

  boot();
})();
