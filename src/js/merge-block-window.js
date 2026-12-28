'use strict';

// Detail window content for automatic Merge lips (kind='merge'): node info,
// merge log, mode/flow selection and retry / conflict-resolution actions.
(function () {
  const YAH = (window.YAH = window.YAH || {});

  function init(ctx = {}) {
    const dom = YAH.dom;
    const api = YAH.api;
    const esc = dom.esc;
    const blockId = String(ctx.blockId || ctx.block?.id || '');
    const subrail = ctx.subrail || document.getElementById('subrail');
    const subcontent = ctx.subcontent || document.getElementById('subcontent');
    if (!blockId) return;
    let block = ctx.block || null;
    let job = null;
    let activePane = 'node';
    let busy = false;
    let refreshTimer = 0;
    let disposed = false;

    const ROLE_LABEL = { enter: '进入 Merge', leave: '离开 Merge' };
    const stateOf = () => String(block?.inputMeta?.mergeState || 'pending');
    const roleOf = () => String(block?.inputMeta?.mergeRole || 'enter');

    function fmtTime(ts) {
      const d = new Date(Number(ts) || Date.now());
      if (Number.isNaN(d.getTime())) return '';
      const pad = n => String(n).padStart(2, '0');
      return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    }
    function shortOid(oid) { return String(oid || '').slice(0, 7); }

    function statusInfo() {
      const state = stateOf();
      const role = roleOf();
      if (role === 'enter') {
        if (state === 'synced') return { label: 'main 已同步', tone: 'ok' };
        if (state === 'syncing') return { label: '同步中…', tone: 'busy' };
        if (state === 'conflict') return { label: '冲突 · 待解决', tone: 'error' };
        if (state === 'skipped') return { label: '已跳过', tone: 'warn' };
        if (state === 'error') return { label: '同步失败', tone: 'error' };
        return { label: '待同步', tone: 'idle' };
      }
      if (state === 'merged') return { label: '已合回', tone: 'ok' };
      if (state === 'delegated') return { label: '由后续节点合回', tone: 'idle' };
      if (state === 'queued') return { label: job?.status === 'queued' ? '排队中' : '合回中…', tone: 'busy' };
      if (state === 'merging') return { label: '合回中…', tone: 'busy' };
      if (state === 'verifying') return { label: '验证中…', tone: 'busy' };
      if (state === 'fixing') return { label: '修复中…', tone: 'busy' };
      if (state === 'conflict') return { label: '冲突 · 待解决', tone: 'error' };
      if (state === 'verify_failed') return { label: '测试未通过', tone: 'error' };
      if (state === 'ready') return { label: '待确认合回', tone: 'warn' };
      if (state === 'cancelled') return { label: '已取消合回', tone: 'warn' };
      if (state === 'skipped') return { label: '已跳过', tone: 'warn' };
      if (state === 'error') return { label: '合回失败', tone: 'error' };
      return { label: '待合回', tone: 'idle' };
    }

    function logs() {
      const metaLog = Array.isArray(block?.inputMeta?.log) ? block.inputMeta.log : [];
      const jobLog = Array.isArray(job?.log) ? job.log : [];
      const seen = new Set();
      const all = [];
      for (const item of [...metaLog, ...jobLog]) {
        if (!item || !item.text) continue;
        const key = `${item.at || 0}:${item.text}`;
        if (seen.has(key)) continue;
        seen.add(key);
        all.push(item);
      }
      return all.sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0));
    }

    function ownerInfo() {
      const ownerId = String(block?.inputMeta?.ownerBlockId || '');
      const meta = block?.inputMeta || {};
      return { ownerId, title: meta.ownerTitle || '', worktreeId: meta.worktreeId || '', branch: meta.worktreeBranch || '' };
    }

    function actionButtons() {
      const state = stateOf();
      const role = roleOf();
      const conflict = state === 'conflict';
      const buttons = [];
      if (conflict) {
        buttons.push('<button class="mdet-btn primary" type="button" data-mact="resolve">已解决，继续</button>');
        buttons.push('<button class="mdet-btn ghost" type="button" data-mact="agent">让 Agent 解决</button>');
        buttons.push('<button class="mdet-btn ghost danger" type="button" data-mact="abort">取消合并</button>');
      } else if (role === 'enter') {
        if (!['syncing'].includes(state)) buttons.push('<button class="mdet-btn primary" type="button" data-mact="retry">重新同步</button>');
      } else if (state === 'ready') {
        buttons.push('<button class="mdet-btn primary" type="button" data-mact="confirm">合回主分支</button>');
      } else if (['verify_failed', 'error', 'cancelled'].includes(state)) {
        buttons.push('<button class="mdet-btn primary" type="button" data-mact="retry">重新验证并合回</button>');
      } else if (state === 'merged') {
        buttons.push('<button class="mdet-btn ghost" type="button" data-mact="retry">再次合回</button>');
      }
      buttons.push('<button class="mdet-btn ghost" type="button" data-mact="folder"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2Z"/></svg>打开文件夹</button>');
      return buttons.join('');
    }

    function renderRail() {
      const title = ROLE_LABEL[roleOf()] || 'Merge';
      const count = logs().length;
      subrail.innerHTML = `
        <div class="subrail-title"><span class="subrail-dot"></span><span>${esc(title)}</span></div>
        <div class="subrail-tabs">
          <button class="subtab${activePane === 'node' ? ' active' : ''}" type="button" data-mtab="node"><span class="subtab-label">NODE</span></button>
          <button class="subtab${activePane === 'log' ? ' active' : ''}" type="button" data-mtab="log"><span class="subtab-label">合并过程</span><span class="subtab-count">${count}</span></button>
        </div>`;
    }

    function nodePaneHtml() {
      const meta = block?.inputMeta || {};
      const role = roleOf();
      const owner = ownerInfo();
      const state = stateOf();
      const flow = meta.flow === 'pull-then-push' ? 'pull-then-push' : 'direct';
      const rows = [];
      rows.push(['所属节点', `${owner.title || '任务节点'} · ${owner.ownerId || '—'}`]);
      rows.push(['位置', role === 'enter' ? '自动附加 · 节点开始处' : '自动附加 · 节点结束处']);
      rows.push(['Worktree', `${owner.worktreeId || '—'} · ${owner.branch || ''}`]);
      rows.push(['分支', role === 'enter' ? `${owner.branch || '—'} ← main` : `${owner.branch || '—'} → 主分支`]);
      if (role === 'enter') {
        rows.push(['同步结果', meta.mergeState === 'synced' ? `已同步 main @ ${shortOid(meta.mainCommit)}` : (meta.error || statusInfo().label)]);
      } else {
        const verify = meta.lastVerify;
        const verifyText = !verify ? '—' : verify.skipped ? '未配置验证命令（跳过）' : `${verify.ok ? '通过' : '未通过'} · ${verify.command || ''}`;
        rows.push(['验证', verifyText]);
        if (meta.dispatch && Array.isArray(meta.dispatch.childIds) && meta.dispatch.childIds.length) {
          rows.push(['分派子任务', `${Number(meta.dispatch.done) || 0}/${meta.dispatch.childIds.length} 成功 · ${Number(meta.dispatch.failed) || 0} 失败/取消 · ${meta.dispatch.status}`]);
        }
        rows.push(['合回结果', state === 'merged' ? `已合回主分支 @ ${shortOid(meta.mainCommit)}` : (meta.error || statusInfo().label)]);
      }
      const infoHtml = `<dl class="mdet-info">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd title="${esc(v)}">${esc(v)}</dd>`).join('')}</dl>`;
      let body = '';
      if (role === 'enter') {
        body = `
          <div class="mdet-sec">行为</div>
          <div class="mdet-note-card"><b>开工前自动对齐主分支</b><span>节点开始执行前由固定流程执行：把主分支最新提交 merge 进自己的 worktree（冲突由解冲突子任务处理）→ 通过后才允许节点开始工作。</span></div>`;
      } else {
        body = `
          <div class="mdet-sec">后续合回方式</div>
          <div class="mdet-modes">
            <button class="mdet-mode${flow === 'direct' ? ' on' : ''}" type="button" data-mflow="direct">
              <span class="mdet-mode-top">立即合回<i></i></span>
              <small>测试通过后自动进入 MergeManager 队列：并入最新 main → 重测 → 写主分支；不绕过任何安全校验。</small>
            </button>
            <button class="mdet-mode${flow === 'pull-then-push' ? ' on' : ''}" type="button" data-mflow="pull-then-push">
              <span class="mdet-mode-top">先拉后推<i></i></span>
              <small>测试通过后停在检查点，你点「合回主分支」时再由管理员并入最新 main、重测并写回。</small>
            </button>
          </div>`;
      }
      const conflictFiles = Array.isArray(meta.conflictFiles) ? meta.conflictFiles : [];
      const conflictHtml = state === 'conflict' && conflictFiles.length
        ? `<div class="mdet-conflict"><b>冲突文件</b>${conflictFiles.map(file => `<code>${esc(file)}</code>`).join('')}</div>` : '';
      const note = state === 'merged' && role === 'leave' ? '该块随节点自动生成，删除节点时一并移除' : '';
      return `${infoHtml}${body}${conflictHtml}<div class="mdet-actions">${actionButtons()}<span class="mdet-action-note">${esc(note)}</span></div>`;
    }

    function logPaneHtml() {
      const items = logs();
      if (!items.length) return '<div class="pane-empty">暂无记录</div>';
      const toneIcon = tone => tone === 'ok' ? '✓' : tone === 'error' ? '!' : tone === 'warn' ? '!' : '·';
      return `<div class="mdet-timeline">${items.map(item => `<div class="mdet-tl-row">
        <span class="mdet-tl-ico ${esc(item.tone || 'info')}">${toneIcon(item.tone)}</span>
        <div class="mdet-tl-main">${esc(item.text)}</div>
        <span class="mdet-tl-time">${esc(fmtTime(item.at))}</span>
      </div>`).join('')}</div>`;
    }

    function renderContent() {
      if (!block) return;
      const status = statusInfo();
      const role = roleOf();
      const title = ROLE_LABEL[role] || 'Merge';
      document.title = `${title} · ${status.label}`;
      const pane = activePane === 'log'
        ? `<div class="mdet-sec">合并过程</div>${logPaneHtml()}`
        : nodePaneHtml();
      subcontent.innerHTML = `
        <div class="pane merge-detail">
          <div class="mdet-head">
            <div class="mdet-head-main">
              <span class="mdet-title">${esc(title)}</span>
              <span class="mdet-id">${esc(block.id)}</span>
            </div>
            <span class="mdet-pill ${esc(status.tone)}"><i></i>${esc(status.label)}</span>
          </div>
          <div class="mdet-pane">${pane}</div>
        </div>`;
    }

    function render() {
      if (disposed) return;
      renderRail();
      renderContent();
    }

    async function refreshJob() {
      try {
        const res = await api.getMergeBlock(blockId);
        if (res?.block) block = res.block;
        if (res?.job) job = res.job;
        render();
      } catch (_) { /* keep current */ }
    }
    function scheduleRefresh() {
      if (refreshTimer) return;
      refreshTimer = setTimeout(() => { refreshTimer = 0; refreshJob(); }, 120);
    }

    async function runAction(action, btn) {
      if (busy) return;
      if (action === 'folder') {
        if (window.yah?.openWorktreeFolder) {
          const res = await window.yah.openWorktreeFolder({ blockId }).catch(error => ({ ok: false, error: error?.message || String(error) }));
          if (res?.ok === false && YAH.toast) YAH.toast(res.error || '打开 worktree 文件夹失败');
        }
        return;
      }
      busy = true;
      if (btn) btn.disabled = true;
      try {
        if (action === 'retry') await api.retryMergeBlock(blockId);
        else if (action === 'confirm') await api.confirmMergeBlock(blockId);
        else if (action === 'resolve') await api.resolveMergeBlock(blockId);
        else if (action === 'abort') await api.abortMergeBlock(blockId);
        else if (action === 'agent') await api.agentResolveMergeBlock(blockId);
        await refreshJob();
      } catch (error) {
        if (window.YAH?.toast) YAH.toast(error?.message || '操作失败');
        else { window.alert?.(error?.message || '操作失败'); }
      } finally {
        busy = false;
        if (btn && btn.isConnected) btn.disabled = false;
      }
    }

    subrail.addEventListener('click', ev => {
      const tab = ev.target.closest?.('[data-mtab]');
      if (!tab) return;
      activePane = tab.dataset.mtab === 'log' ? 'log' : 'node';
      render();
    });
    subcontent.addEventListener('click', ev => {
      const actBtn = ev.target.closest?.('[data-mact]');
      if (actBtn) { runAction(actBtn.dataset.mact, actBtn); return; }
      const flowBtn = ev.target.closest?.('[data-mflow]');
      if (flowBtn && !busy) {
        busy = true;
        api.setMergeFlow(blockId, flowBtn.dataset.mflow)
          .then(res => { if (res?.block) block = res.block; render(); })
          .catch(error => { if (window.YAH?.toast) YAH.toast(error?.message || '操作失败'); })
          .finally(() => { busy = false; });
      }
    });
    const unsubscribe = api.subscribeEvents(event => {
      if (event.type === 'block' && event.block?.id === blockId) {
        block = event.block;
        render();
      } else if (event.type === 'merge-queue') {
        scheduleRefresh();
      } else if (event.type === 'blocks.deleted' && (event.blockIds || []).includes(blockId)) {
        disposed = true;
        subrail.innerHTML = '';
        subcontent.innerHTML = '<div class="pane pane-empty">已删除</div>';
      }
    });
    window.addEventListener('beforeunload', () => { try { unsubscribe?.close?.(); } catch (_) {} });

    // Enrich with owner task title from the conversation when available.
    if (ctx.conversation?.blocks) {
      const owner = ctx.conversation.blocks.find(item => item.id === block?.inputMeta?.ownerBlockId);
      if (owner) {
        block.inputMeta = { ...(block.inputMeta || {}), ownerTitle: (owner.input || '').split(/\r?\n/)[0].slice(0, 42) };
      }
    }
    render();
    refreshJob();
  }

  YAH.mergeBlockWindow = { init };
})();
