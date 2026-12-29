'use strict';

(function () {
  const YAH = (window.YAH = window.YAH || {});
  const S = YAH.state.state;
  const api = YAH.api;
  const dom = YAH.dom;

  const overlay = document.getElementById('modal-overlay');
  const toastStack = document.getElementById('toast-stack');
  const spaceOverlay = document.getElementById('space-overlay');
  const spaceInput = document.getElementById('space-input');
  const spaceProject = document.getElementById('space-project');
  const spaceMode = document.getElementById('space-mode');
  const spaceError = document.getElementById('space-error');
  const notifyPanel = document.getElementById('notify-panel');
  const notifyBody = document.getElementById('notify-body');
  const notifyClose = document.getElementById('notify-close');

  let eventSource = null;
  let notificationItems = [];
  let notificationsLoaded = false;
  let notificationsLoading = false;
  let spaceSubmitting = false;
  let spaceProjectId = null;
  let spaceParentId = null;
  let spaceSavedView = null;
  let virtualDraftId = null;
  let optimisticSeq = 0;
  let pendingItems = [];
  let pendingRefreshTimer = 0;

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
      sender: { kind: 'user', name: '用户' },
      inputMeta: { optimistic: true, requirement: true, question: text, title: YAH.nodeCard.firstLine(text, 32) || '处理中' },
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

  // Local-only preview of the orch node being composed in the Space dock.
  // It is never persisted; the real Agent root, node and worktree are created
  // only when the requirement is actually published.
  function createVirtualDraft(parentBlockId, text = '') {
    if (!S.conversation) return null;
    if (virtualDraftId) removeVirtualDraft();
    optimisticSeq += 1;
    const id = `virtual_${Date.now().toString(36)}_${optimisticSeq}`;
    const conv = S.conversation;
    const seq = Math.max(
      0,
      ...(conv.blocks || []).map(block => Number(block.seq) || 0),
    ) + 1;
    const block = {
      id,
      conversationId: conv.id,
      parentBlockId: parentBlockId || null,
      kind: 'task',
      seq,
      input: String(text || ''),
      result: '',
      status: 'queued',
      skills: [],
      tools: [],
      sender: { kind: 'user', name: '用户' },
      inputMeta: {
        agentId: 'orch',
        agentName: 'Orchestrator',
        virtual: true,
        requirement: true,
        question: String(text || ''),
        title: YAH.nodeCard.firstLine(text, 32) || 'Orchestrator',
      },
    };
    virtualDraftId = id;
    YAH.state.upsertBlock(block);
    return block;
  }

  function updateVirtualDraft(text) {
    if (!virtualDraftId) return;
    const block = YAH.state.blockById(virtualDraftId);
    if (!block) return;
    block.input = String(text || '');
    block.inputMeta = { ...(block.inputMeta || {}), question: String(text || ''), title: YAH.nodeCard.firstLine(text, 32) || 'Orchestrator' };
    YAH.canvas.render();
  }

  function removeVirtualDraft() {
    const id = virtualDraftId;
    virtualDraftId = null;
    if (!id) return;
    removeOptimisticBlock(id);
    const state = YAH.state.state;
    const selected = Array.isArray(state.selectedBlockIds) ? state.selectedBlockIds.filter(item => item !== id) : [];
    if (state.selectedBlockId === id || selected.length !== (state.selectedBlockIds || []).length) {
      YAH.state.setSelection(selected, selected[selected.length - 1] || null);
    }
  }

  function toast(message, tone = 'error') {
    const el = document.createElement('div');
    el.className = `toast ${tone}`;
    el.textContent = String(message || '');
    toastStack.appendChild(el);
    setTimeout(() => { el.remove(); }, 4500);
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
    const label = count > 0 ? `${count} 项等待人工处理` : '没有等待人工处理的内容';
    btn.title = count > 0 ? `${label} · 点击打开通知中心` : `${label} · 点击打开通知中心`;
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
    if (item.timeout) return allow ? '继续等待' : '终止工具';
    return allow ? '允许执行' : '拒绝执行';
  }

  function renderNotificationCenter() {
    if (!notifyBody) return;
    const parts = [];
    if (pendingItems.length) {
      parts.push(`<div class="notify-section-title">等待人工处理 <em>${pendingItems.length}</em></div><div class="notify-pending-list">${pendingItems.map((item, index) => {
        const kind = item.type === 'approval' ? '工具审批' : (item.type === 'question' ? '提问' : '等待');
        const sub = [item.projectName, item.conversationTitle, formatNotifyTime(item.createdAt)].filter(Boolean).join(' · ');
        return `<button class="notify-pending-item" type="button" data-notify-pending="${index}"><span class="notify-pending-main"><span class="notify-pending-title">${dom.esc(item.title || item.blockId || '')}</span><span class="notify-pending-sub">${dom.esc(sub)}</span></span><span class="notify-pending-kind">${dom.esc(kind)}</span></button>`;
      }).join('')}</div>`);
    }
    const approvals = notificationItems.filter(item => item && item.type === 'approval');
    parts.push(`<div class="notify-section-title">审批过的命令 <em>${approvals.length}</em></div>`);
    if (!notificationsLoaded && notificationsLoading) {
      parts.push('<div class="notify-empty">读取中…</div>');
    } else if (!approvals.length) {
      parts.push('<div class="notify-empty">暂无审批记录</div>');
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
          <pre class="notify-command">${dom.esc(item.command || '（无参数）')}</pre>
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
    if (spaceOverlay.classList.contains('open')) closeSpace();
    const target = targetItem || pendingItems[0];
    if (!target) return;
    closeNotificationCenter();
    if (target.projectId) S.activeProjectId = target.projectId;
    if (target.conversationId && S.conversation?.id !== target.conversationId) {
      await selectConversation(target.conversationId);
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
    return S.activeProjectId || S.conversation?.projectId || S.projects?.[0]?.id || null;
  }

  async function refreshProjects() {
    try {
      const res = await api.listProjects();
      S.projects = res.projects || [];
      const matched = S.activeConversationId ? findRootInProjects(S.activeConversationId) : null;
      if (S.activeConversationId && !matched) {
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
        S.activeProjectId = matched?.project?.id || S.projects[0]?.id || null;
      }
      saveActive();
      YAH.sidebar.render();
      YAH.canvas.render();
      YAH.questionDrawer.render();
    } catch (error) { toast(error.message); }
  }

  /* ---------- conversation selection ---------- */
  async function selectConversation(conversationId) {
    if (!conversationId) return;
    if (spaceOverlay.classList.contains('open')) closeSpace();
    try {
      const res = await api.getConversation(conversationId);
      const conv = res.conversation;
      S.activeConversationId = conversationId;
      S.activeProjectId = conv.projectId;
      saveActive();
      YAH.state.setConversation(conv);
      YAH.sidebar.render();
      YAH.canvas.resetView();
      YAH.canvas.render();
      YAH.questionDrawer.render();
    } catch (error) {
      toast(error.message || '加载对话失败');
    }
  }

  function replaceConversation(conversation) {
    if (!conversation) return;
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
    if (Array.isArray(res.projects)) S.projects = res.projects;
    S.activeConversationId = res.conversation.id;
    S.activeProjectId = res.conversation.projectId;
    YAH.state.setConversation(res.conversation);
    if (res.block?.id) YAH.state.setSelection([res.block.id], res.block.id);
    else YAH.state.clearSelection();
    saveActive();
    YAH.sidebar.render();
    YAH.canvas.render();
    YAH.questionDrawer.render();
    if (res.block?.id) requestAnimationFrame(() => YAH.canvas.highlightBlock(res.block.id, { scroll: true, center: true }));
    toast('已创建分叉任务', 'success');
  }

  function handleNoteSent(res) {
    if (!res) return;
    if (Array.isArray(res.projects)) S.projects = res.projects;
    if (res.conversation && S.conversation?.id === res.conversation.id) {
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

  async function openBlockWindow(blockId, conversationIdOverride = '') {
    if (!blockId) return;
    const activeConv = S.conversation;
    let conv = activeConv && (!conversationIdOverride || activeConv.id === conversationIdOverride) ? activeConv : null;
    let block = conv ? (conv.blocks || []).find(item => item.id === blockId) || null : null;
    if (!conv && conversationIdOverride) {
      try {
        const res = await api.getConversation(conversationIdOverride);
        conv = res?.conversation || null;
        block = conv ? (conv.blocks || []).find(item => item.id === blockId) || null : null;
      } catch (_) { conv = null; block = null; }
    }
    if (!block && activeConv && activeConv.id === (conversationIdOverride || activeConv.id)) {
      block = YAH.state.blockById(blockId) || null;
      if (block) conv = conv || activeConv;
    }
    if (block?.kind === 'compact') { openCompactWindow(blockId); return; }
    if (!block || !conv) return;
    const payload = {
      blockId,
      conversationId: conv.id,
      projectId: conv.projectId || S.activeProjectId || '',
      // First-paint snapshot: the detail window renders immediately and only
      // refreshes calls/conversation from the API in the background.
      seed: {
        block,
        conversation: { id: conv.id, projectId: conv.projectId || null, title: conv.title || '', status: conv.status || '', skillVersions: conv.skillVersions || {} },
      },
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
      if (res && res.ok === false) toast(res.error || '打开 worktree 文件夹失败');
      return;
    }
    try {
      const res = await api.getBlockWorktree(blockId);
      if (res?.path) toast(res.path, 'success');
    } catch (error) {
      toast(error.message || '打开 worktree 文件夹失败');
    }
  }

  function openReportWindow(blockId) {
    if (!blockId) return;
    const block = YAH.state.blockById(blockId);
    const payload = { blockId, seed: block ? { block } : null };
    if (window.yah?.openReportWindow) {
      window.yah.openReportWindow(payload).catch(() => {});
      return;
    }
    window.open(`/window.html?window=report&blockId=${encodeURIComponent(blockId)}`, '_blank', 'popup=yes,width=860,height=720');
  }

  function openMemoryWindow(projectId) {
    const pid = projectId || S.conversation?.projectId || currentProjectId();
    if (!pid) return;
    if (window.yah?.openMemoryWindow) {
      window.yah.openMemoryWindow({ projectId: pid }).catch(() => {});
      return;
    }
    window.open(`/window.html?window=memory&projectId=${encodeURIComponent(pid)}`, '_blank', 'popup=yes,width=860,height=620');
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

  function openEnvWindow(projectId) {
    const pid = projectId || S.conversation?.projectId || currentProjectId();
    if (!pid) return;
    if (window.yah?.openEnvWindow) {
      window.yah.openEnvWindow({ projectId: pid }).catch(() => {});
      return;
    }
    window.open(`/window.html?window=env&projectId=${encodeURIComponent(pid)}`, '_blank', 'popup=yes,width=620,height=360');
  }

  function agentWindowTarget(agentId, agentName) {
    const fallback = S.agents?.[0] || {};
    const id = String(agentId || fallback.id || 'worker').trim();
    const name = String(agentName || fallback.name || id).trim();
    return { id, name };
  }

  function openAgentConfigWindow(agentId = 'worker', agentName = '') {
    const target = agentWindowTarget(agentId, agentName);
    if (window.yah?.openAgentConfigWindow) {
      window.yah.openAgentConfigWindow({ agentId: target.id }).catch(() => {});
      return;
    }
    window.open(`/window.html?window=agent-config&agentId=${encodeURIComponent(target.id)}`, '_blank', 'popup=yes,width=1180,height=700');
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

  /* ---------- manual tasks + Space dock: chain task after selected node ---------- */
  async function createTask(projectId, agentId = '', agentName = '') {
    const pid = projectId || currentProjectId();
    if (!pid) { toast('请先创建或选择一个项目'); return; }
    if (spaceOverlay.classList.contains('open')) closeSpace();
    try {
      const res = await api.createTask(pid, agentId ? { agentId } : {});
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
      if (agentName) toast(`${agentName} 已创建新会话`, 'success');
    } catch (error) {
      toast(error.message || '创建任务失败');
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
    if (spaceOverlay.classList.contains('open')) closeSpace();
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
      toast(`${agentName || 'Agent'} 节点已添加到当前画布`, 'success');
    } catch (error) {
      toast(error.message || '添加 Agent 节点失败');
    }
  }

  function autoGrowSpace() {
    spaceInput.style.height = 'auto';
    spaceInput.style.height = `${Math.min(spaceInput.scrollHeight, 170)}px`;
  }

  function conversationAgentBlock() {
    return (S.conversation?.blocks || []).find(block => block.kind === 'agent') || null;
  }

  function taskChainTail() {
    const blocks = (S.conversation?.blocks || []).filter(block => block
      && block.kind !== 'agent'
      && block.kind !== 'background'
      && block.kind !== 'compact'
      && !block.inputMeta?.threadGroupId
      && block.inputMeta?.optimistic !== true
      && block.inputMeta?.virtual !== true);
    blocks.sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0));
    return blocks[blocks.length - 1] || null;
  }

  // New questions append to the end of the current task's flat O-W-O chain;
  // branching into an independent task is done with the Block 「分叉」 action.
  function selectedSpaceParent() {
    return taskChainTail() || conversationAgentBlock();
  }

  function openSpace() {
    if (!S.conversation) { toast('请先新建或选择一个任务'); return; }
    const projectId = S.conversation.projectId || currentProjectId();
    const project = (S.projects || []).find(item => item.id === projectId);
    const parent = selectedSpaceParent();
    spaceProjectId = projectId || null;
    spaceParentId = parent?.id || null;
    spaceSavedView = YAH.canvas.getView();
    spaceProject.textContent = project?.name || 'Dev';
    if (spaceMode) spaceMode.textContent = '新问题';
    spaceInput.placeholder = '输入新问题…';
    spaceError.textContent = '';
    spaceOverlay.classList.add('open');
    spaceOverlay.setAttribute('aria-hidden', 'false');
    document.body.classList.add('space-open');
    createVirtualDraft(parent?.id || null, spaceInput.value || '');
    if (virtualDraftId) YAH.canvas.selectChain?.(virtualDraftId);
    else YAH.canvas.render();
    if (virtualDraftId) YAH.canvas.focusBlock(virtualDraftId, { scale: 1.15 });
    else if (parent?.id) YAH.canvas.focusBlock(parent.id, { scale: 1.15 });
    autoGrowSpace();
    requestAnimationFrame(() => spaceInput.focus());
  }

  function closeSpace() {
    const hadVirtual = !!virtualDraftId;
    removeVirtualDraft();
    spaceOverlay.classList.remove('open');
    spaceOverlay.setAttribute('aria-hidden', 'true');
    document.body.classList.remove('space-open');
    spaceError.textContent = '';
    spaceParentId = null;
    spaceInput.value = '';
    autoGrowSpace();
    if (hadVirtual) YAH.canvas.render();
    if (spaceSavedView) {
      const saved = spaceSavedView;
      spaceSavedView = null;
      YAH.canvas.restoreView(saved);
    }
  }

  async function submitSpace() {
    if (spaceSubmitting) return;
    const text = String(spaceInput.value || '').trim();
    if (!text) { spaceInput.focus(); return; }
    const activeConv = S.conversation;
    if (!activeConv) { spaceError.textContent = '请先新建或选择一个任务'; return; }
    const projectId = activeConv.projectId || spaceProjectId || currentProjectId();
    const parentId = spaceParentId;
    const firstRequirement = !(activeConv.blocks || []).some(block => block.kind === 'task' && !block.inputMeta?.virtual);
    const agentRoot = (activeConv.blocks || []).find(block => block.kind === 'agent') || null;
    const optimistic = createOptimisticBlock(activeConv, parentId || agentRoot?.id || null, text);
    spaceSubmitting = true;
    spaceError.textContent = '';
    // Instant feedback: close the input dock and show a skeleton node right away,
    // then replace it with the real block once the server responds.
    spaceInput.value = '';
    autoGrowSpace();
    closeSpace();
    YAH.state.upsertBlock(optimistic);
    if (firstRequirement) YAH.canvas.resetView();
    if (YAH.canvas.selectChain) YAH.canvas.selectChain(optimistic.id);
    else YAH.canvas.render();
    try {
      let res;
      if (parentId) {
        res = await api.createChildBlock(activeConv.id, { parentBlockId: parentId, input: text, inputMeta: { requirement: true, question: text } });
      } else {
        res = await api.createRequirement(projectId, activeConv.id, text);
      }
      removeOptimisticBlock(optimistic.id);
      S.projects = res.projects || S.projects;
      const conv = res.conversation;
      S.activeConversationId = conv.id;
      S.activeProjectId = conv.projectId;
      YAH.state.setConversation(conv);
      if (res.block?.id) YAH.state.setSelection([res.block.id], res.block.id);
      saveActive();
      if (firstRequirement) YAH.canvas.resetView();
      YAH.sidebar.render();
      if (res.block?.id && YAH.canvas.selectChain) YAH.canvas.selectChain(res.block.id, { keepSelection: true });
      else YAH.canvas.render();
      YAH.questionDrawer.render();
      if (res.block?.id) {
        requestAnimationFrame(() => YAH.canvas.highlightBlock(res.block.id, { scroll: true, center: false }));
      }
    } catch (error) {
      removeOptimisticBlock(optimistic.id);
      YAH.canvas.render();
      spaceInput.value = text;
      autoGrowSpace();
      openSpace();
      spaceError.textContent = error.message || '提交失败';
    } finally {
      spaceSubmitting = false;
      if (spaceOverlay.classList.contains('open')) spaceInput.focus();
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
      toast(error.message || '提交失败');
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
      toast(`已删除 ${count} 个节点`, 'success');
    } catch (error) {
      toast(error.message || '删除失败');
    }
  }

  async function stopBackgroundBlock(blockId) {
    if (!blockId) return;
    try {
      const res = await api.stopBackgroundBlock(blockId);
      await applyBlockDeletion(res);
    } catch (error) {
      toast(error.message || '中止后台任务失败');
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
      const label = action === 'pause' ? '暂停失败' : action === 'terminate' ? '终止失败' : action === 'redispatch' ? '再次分派失败' : '重启失败';
      toast(error.message || label);
    }
  }

  function openNodeContextMenu(nodeId, x, y) {
    const block = YAH.state.blockById(nodeId);
    if (!block || block.kind === 'agent') return;
    YAH.contextmenu.open([
      {
        label: '删除',
        icon: dom.ICONS.trash,
        danger: true,
        action: () => deleteNode(nodeId),
      },
    ], x, y);
  }

  /* ---------- events ---------- */
  function startEvents() {
    if (eventSource) eventSource.close();
    eventSource = api.subscribeEvents(event => {
      if (event.type === 'block') {
        const changed = event.block;
        if (changed) YAH.board?.onBlockUpdate?.(changed);
        if (changed && (changed.status === 'waiting' || pendingItems.some(item => item.blockId === changed.id))) {
          schedulePendingRefresh();
        }
      } else if (event.type === 'blocks.deleted' || event.type === 'blocks.cancelled' || event.type === 'projects') {
        schedulePendingRefresh();
      }
      if (event.type === 'board') {
        YAH.board?.onBoardEvent?.(event.projectId || '');
        return;
      }
      if (event.type === 'projects') {
        const hadConversation = !!S.conversation;
        YAH.state.replaceProjectList(event.projects || []);
        const matched = S.activeConversationId ? findRootInProjects(S.activeConversationId) : null;
        if (matched && S.conversation) {
          S.conversation.title = matched.root.title;
          S.conversation.status = matched.root.requirementStatus || S.conversation.status;
          S.conversation.requirementInput = matched.root.requirementInput || S.conversation.requirementInput;
        }
        if (hadConversation && !S.conversation) {
          YAH.canvas.resetView();
          const project = (S.projects || []).find(item => item.id === S.activeProjectId)
            || (S.projects || []).find(item => (item.roots || []).length);
          const pick = project ? pickPreferredRoot(project) : null;
          if (pick) { selectConversation(pick.id); return; }
        }
        YAH.sidebar.render();
        YAH.canvas.render();
        YAH.questionDrawer.render();
      } else if (event.type === 'block') {
        const block = event.block;
        if (!block || !S.conversation || block.conversationId !== S.conversation.id) return;
        // Drop the matching skeleton placeholder as soon as the real block
        // arrives over SSE (may beat the POST response).
        const temp = (S.conversation.blocks || []).find(item => item.inputMeta?.optimistic
          && (item.parentBlockId === block.parentBlockId || !item.parentBlockId)
          && String(item.input || '') === String(block.input || ''));
        if (temp) removeOptimisticBlock(temp.id);
        const existed = !!YAH.state.blockById(block.id);
        YAH.state.upsertBlock(block);
        if (!existed) {
          api.getConversation(S.conversation.id).then(res => {
            if (S.conversation && res.conversation.id === S.conversation.id) replaceConversation(res.conversation);
          }).catch(() => {});
        }
        YAH.canvas.render();
        YAH.questionDrawer.render();
      } else if (event.type === 'blocks.cancelled') {
        if (!S.conversation) return;
        let changed = false;
        for (const id of event.blockIds || []) {
          const block = YAH.state.blockById(id);
          if (block) { block.status = 'cancelled'; changed = true; }
        }
        if (changed) YAH.canvas.render();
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
        toast(`项目「${project.name}」已创建`, 'success');
      } catch (error) { toast(error.message); }
    },
    onConversationRenamed: async conversation => {
      if (S.conversation && S.conversation.id === conversation.id) S.conversation.title = conversation.title;
      await refreshProjects();
      toast('对话已重命名', 'success');
    },
    onConversationPublished: async res => {
      await refreshProjects();
      const target = res?.targetBranch || '';
      toast(res?.changed ? `画布已发布到 ${target}` : `目标分支 ${target} 已是最新`, 'success');
    },
    onConversationDeleted: async conversationId => {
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
      toast('对话已删除', 'success');
    },
    onProjectRenamed: async project => {
      await refreshProjects();
      toast(`项目已重命名为「${project.name}」`, 'success');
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
        S.activeProjectId = (S.projects || [])[0]?.id || null;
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
      toast('项目已删除', 'success');
    },
  });

  /* ---------- configure modules ---------- */
  YAH.sidebar.configure({
    onSelectConversation: id => selectConversation(id),
    onNewProject: () => YAH.modals.openNewProject(),
    onNewTask: projectId => createTask(projectId),
    onEnv: projectId => openEnvWindow(projectId),
    onTaskMemory: projectId => openMemoryWindow(projectId),
    onWorkMemory: projectId => openWorkMemoryWindow(projectId),
    onConversationContextMenu: (conversationId, x, y) => {
      YAH.contextmenu.open([
        { label: '发布分支…', icon: dom.ICONS.publish, action: () => YAH.modals.openPublishConversation(conversationId) },
        { label: '重命名', icon: dom.ICONS.edit, action: () => YAH.modals.openRenameConversation(conversationId) },
        { label: '删除', icon: dom.ICONS.trash, danger: true, action: () => YAH.modals.openDeleteConversation(conversationId) },
      ], x, y);
    },
    onProjectContextMenu: (projectId, x, y) => {
      YAH.contextmenu.open([
        { label: '重命名', icon: dom.ICONS.edit, action: () => YAH.modals.openRenameProject(projectId) },
        { label: '删除', icon: dom.ICONS.trash, danger: true, action: () => YAH.modals.openDeleteProject(projectId) },
      ], x, y);
    },
    onOpenAgentConfig: () => openAgentConfigWindow('worker'),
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

  spaceInput.addEventListener('input', () => {
    autoGrowSpace();
    updateVirtualDraft(spaceInput.value);
    if (spaceError.textContent) spaceError.textContent = '';
  });
  spaceOverlay.addEventListener('click', ev => {
    if (!spaceOverlay.classList.contains('open')) return;
    if (ev.target.closest?.('.space-dock')) return;
    closeSpace();
  });
  spaceInput.addEventListener('keydown', ev => {
    if (ev.isComposing) return;
    if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); closeSpace(); return; }
    if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); submitSpace(); }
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
      if (notifyPanel?.classList.contains('open')) { ev.preventDefault(); closeNotificationCenter(); return; }
      if (spaceOverlay.classList.contains('open')) { ev.preventDefault(); closeSpace(); }
      return;
    }
    if (ev.code !== 'Space' || ev.repeat || ev.ctrlKey || ev.metaKey || ev.altKey) return;
    if (spaceOverlay.classList.contains('open') || overlay.classList.contains('open')) return;
    if (document.body.classList.contains('context-menu-open')) return;
    const target = ev.target;
    const tag = target && target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (target && target.isContentEditable)) return;
    ev.preventDefault();
    openSpace();
  });

  /* ---------- boot ---------- */
  async function boot() {
    bindWindowControls();
    refreshPending();
    setInterval(refreshPending, 8000);
    try {
      const bootData = await api.bootstrap();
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
        return;
      }
      let project = savedProject ? S.projects.find(item => item.id === savedProject) : null;
      if (!project || !(project.roots || []).length) {
        project = S.projects.find(item => (item.roots || []).length) || project || S.projects[0] || null;
      }
      S.activeProjectId = project?.id || null;
      if (project) {
        const pick = pickPreferredRoot(project);
        if (pick) {
          await selectConversation(pick.id);
          return;
        }
      }
      YAH.sidebar.render();
      YAH.canvas.resetView();
      YAH.canvas.render();
      YAH.questionDrawer.render();
    } catch (error) {
      console.error(error);
      toast(error.message || '启动失败');
    }
  }

  boot();
})();
