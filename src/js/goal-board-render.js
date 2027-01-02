'use strict';

// Shared Goal Board renderer for the main workspace panel and the detached
// Goal Board window. Requirements (active and completed together) render as
// compact two-line rows, collapsed by default, newest first. The Pull
// Requests section shows the serialized requirement merge queue.
(function () {
  const TMF = (window.TMF = window.TMF || {});
  const { esc } = TMF.dom;

  function pad2(value) { return String(value).padStart(2, '0'); }
  function fmtShortTime(ts) {
    const n = Number(ts) || 0;
    if (!n) return '';
    const d = new Date(n);
    if (Number.isNaN(d.getTime())) return '';
    return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }
  function goalStatusLabel(status) {
    return ({ open: 'Open', doing: 'In progress', done: 'Done', blocked: 'Blocked', cancelled: 'Cancelled' })[status] || status || 'Open';
  }
  function reqStatusLabel(status) {
    return ({ open: 'Open', doing: 'In progress', done: 'Done', blocked: 'Blocked', cancelled: 'Cancelled' })[status] || status || 'Open';
  }
  function convTitle(board, conversationId) {
    return board?.conversations?.[conversationId]?.title || '';
  }
  function claimedWorkspace(board, goal) {
    const id = String(goal.claimedByConversationId || '').trim();
    return id ? (convTitle(board, id) || id) : '';
  }
  function testBundleMeta(board, goal) {
    const bundle = String(goal.testBundle || '').trim();
    if (!bundle) return '';
    const locked = String(goal.testBundleWorkspaceId || '').trim();
    return locked ? `Test bundle ${bundle} · ${convTitle(board, locked) || locked}` : `Test bundle ${bundle}`;
  }
  function withTestBundle(board, goal, meta) {
    const bundle = testBundleMeta(board, goal);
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
  function goalNestedMeta(board, goal) {
    const ws = claimedWorkspace(board, goal);
    let meta = '';
    if (goal.status === 'done') meta = ws ? `Done · ${ws}` : 'Done';
    else if (goal.status === 'doing') meta = ws ? `In progress · claimed by ${ws}` : 'In progress';
    else if (goal.status === 'open') meta = 'Open';
    else meta = goalStatusLabel(goal.status);
    const prefix = goal.design ? 'Design · ' : '';
    return withTestBundle(board, goal, `${prefix}${meta}`);
  }
  function goalFlatMeta(board, goal) {
    const ws = claimedWorkspace(board, goal);
    const tasks = Array.isArray(goal.tasks) ? goal.tasks : [];
    const taskPart = tasks.length ? ` · ${tasks.length} tasks` : '';
    let meta = '';
    if (goal.status === 'done') meta = `${ws ? `Done in ${ws}` : 'Done'}${taskPart}`;
    else if (goal.status === 'doing') meta = `${ws ? `Claimed by ${ws}` : 'In progress'}${taskPart}`;
    else if (goal.status === 'open') meta = `Open${taskPart}`;
    else meta = `${goalStatusLabel(goal.status)}${taskPart}`;
    const prefix = goal.design ? 'Design · ' : '';
    return withTestBundle(board, goal, `${prefix}${meta}`);
  }
  function reportHtml(report) {
    return `<details class="req-report">
      <summary><svg viewBox="0 0 12 12" width="10" height="10" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true"><path d="M3 1.8h4.2L9 3.6v6.6H3z"/><path d="M7 1.8v2h2"/></svg><span>Report · ${esc(report.title || 'Completion report')}</span><span class="req-report-time">${esc(fmtShortTime(report.createdAt))}</span></summary>
      <div class="req-report-body">${TMF.dom.rich(report.content || '')}</div>
    </details>`;
  }
  function goalGrowHtml(board, goal) {
    const status = ['open', 'doing', 'done', 'blocked', 'cancelled'].includes(goal.status) ? goal.status : 'open';
    const title = String(goal.description || goal.progressNote || goal.title || '');
    return `<div class="grow ${esc(status)}" data-goal-id="${esc(goal.id || '')}" title="${esc(title)}">
      ${goalMarkHtml(status)}
      <span class="gname">${goal.design ? '<span class="goal-design-tag">DESIGN</span>' : ''}${esc(goal.title || '')}</span>
      <span class="gmeta">${esc(goalNestedMeta(board, goal))}</span>
    </div>`;
  }
  function goalRowHtml(board, goal, options = {}) {
    const status = ['open', 'doing', 'done', 'blocked', 'cancelled'].includes(goal.status) ? goal.status : 'open';
    const value = Math.max(0, Math.min(100, Number(goal.progress) || (status === 'done' ? 100 : 0)));
    const reqNo = options.reqNo || '';
    const reqTitle = String(options.reqTitle || '').slice(0, 34);
    const rel = reqNo
      ? `For <b>${esc(reqNo)}${reqTitle ? ` · ${esc(reqTitle)}` : ''}</b> · ${esc(goalFlatMeta(board, goal))}`
      : `Standalone goal · ${esc(goalFlatMeta(board, goal))}`;
    const title = String(goal.description || goal.progressNote || goal.title || '');
    return `<div class="goal-row ${esc(status)}" data-goal-id="${esc(goal.id || '')}" title="${esc(title)}">
      ${goalMarkHtml(status)}
      <div class="goal-txt">
        <div class="goal-name">${goal.design ? '<span class="goal-design-tag">DESIGN</span>' : ''}${esc(goal.title || '')}</div>
        <div class="goal-rel">${rel}</div>
      </div>
      <div class="goal-right">
        <span class="goal-state ${esc(status)}">${esc(goalStatusLabel(status))}</span>
        <span class="mini-bar"><i style="width:${value}%"></i></span>
        <span class="goal-pct">${value}%</span>
      </div>
    </div>`;
  }

  function requirementMergeStatusLabel(merge) {
    const status = String(merge?.status || 'pending');
    if (status === 'done') return 'Merged';
    if (status === 'error') return 'Failed';
    if (status === 'pending') return 'Queued';
    const stage = String(merge?.stage || '');
    if (stage === 'workspace_merge') return 'Merging chains';
    if (stage === 'main_merge') return 'Merging main';
    if (stage === 'workspace_sync') return 'Syncing workspaces';
    return 'Merging';
  }
  function contributionStatusLabel(status) {
    return ({
      pending: 'Waiting',
      claimed: 'Merging chains',
      running: 'Merging chains',
      done: 'Merged',
      skipped: 'No changes',
      error: 'Failed',
    })[status] || status || 'Waiting';
  }
  function contributionDetail(item) {
    const parts = [contributionStatusLabel(item?.status)];
    if (item?.syncStatus === 'running') parts.push('syncing');
    else if (item?.syncStatus === 'error') parts.push('sync failed');
    else if (item?.syncStatus === 'done' || item?.syncedAt) parts.push('synced');
    else if (item?.syncStatus === 'pending' || item?.syncRequestId) parts.push('sync queued');
    return parts.join(' · ');
  }
  function requirementMergeStageText(merge) {
    const status = String(merge?.status || 'pending');
    const workspaces = Array.isArray(merge?.workspaces) ? merge.workspaces : [];
    if (status === 'done') return 'Merged into main and synced to workspaces';
    if (status === 'error') return merge.error || 'Pull request merge failed';
    if (status === 'pending') return 'Waiting in the Pull Request merge queue';
    const stage = String(merge?.stage || '');
    if (stage === 'workspace_merge') {
      const done = workspaces.filter(item => ['done', 'skipped'].includes(String(item.status || ''))).length;
      return `Step 1 · chains to workspace (${done}/${workspaces.length} workspaces)`;
    }
    if (stage === 'main_merge') {
      const done = workspaces.filter(item => String(item.status || '') === 'done').length;
      return `Step 2 · workspaces to main (${done}/${workspaces.length} merged locally)`;
    }
    if (stage === 'workspace_sync') {
      const done = workspaces.filter(item => item.syncStatus === 'done' || item.syncedAt).length;
      return `Step 3 · main to workspaces (${done}/${workspaces.length} synced)`;
    }
    return 'Merging';
  }
  function requirementMergeHtml(board, merge, options = {}) {
    const status = String(merge?.status || 'pending');
    const completed = status === 'done';
    const workspaces = Array.isArray(merge?.workspaces) ? merge.workspaces : [];
    const title = String(merge?.requirementTitle || merge?.requirementId || '').replace(/\s+/g, ' ').trim().slice(0, 180);
    const reqName = String(merge?.requirementName || '').trim();
    const queueIndex = Number(options.queueIndex) || 0;
    const when = fmtShortTime(merge?.updatedAt || merge?.completedAt || merge?.createdAt);
    const chips = workspaces.map(item => {
      const ws = String(item.workspaceTitle || item.workspaceId || 'Workspace');
      const branchText = Array.isArray(item.branches) ? item.branches.join(', ') : '';
      const tip = [item.syncError, item.error, branchText, ws].filter(Boolean).join(' | ');
      const chipClass = (item.status === 'error' || item.syncStatus === 'error') ? 'error'
        : (item.syncStatus === 'running' || item.status === 'running' || item.status === 'claimed') ? 'running'
          : String(item.status || 'pending');
      return `<span class="merge-ws-chip ${esc(chipClass)}" title="${esc(tip)}">${esc(ws)} · ${esc(contributionDetail(item))}</span>`;
    }).join('');
    const detail = requirementMergeStageText(merge);
    const queueText = status === 'pending' && queueIndex ? `Queue #${queueIndex}` : '';
    const label = `${reqName ? `tmf/${reqName} · ` : ''}${title || merge?.requirementId || 'Requirement'}`;
    return `<div class="merge-row requirement ${esc(status)}${completed ? ' completed' : ''}" title="${esc(detail)}">
      <span class="merge-dot" aria-hidden="true"></span>
      <div class="merge-main">
        <div class="merge-line">
          <span class="merge-ws">Pull Request</span>
          <span class="merge-title">${esc(label)}</span>
          <span class="merge-status ${esc(status)}">${esc(requirementMergeStatusLabel(merge))}</span>
        </div>
        <div class="merge-sub">
          ${queueText ? `<span class="merge-route">${esc(queueText)}</span>` : ''}
          ${when ? `<span class="merge-time">${esc(when)}</span>` : ''}
          <span class="merge-detail">${esc(detail)}</span>
        </div>
        <div class="merge-workspaces">${chips || '<span class="merge-ws-chip pending">No workspaces</span>'}</div>
      </div>
    </div>`;
  }

  function requirementCardHtml(board, item, expandedReqs, mergeByReq = null) {
    const id = String(item?.id || '');
    const linkedGoals = Array.isArray(item?.linkedGoals)
      ? item.linkedGoals
      : (Array.isArray(item?.goals) ? item.goals : []);
    const reports = Array.isArray(item?.reports) ? item.reports : [];
    const doneCount = linkedGoals.filter(goal => goal.status === 'done').length;
    const displayStatus = reqDisplayStatus(item, linkedGoals);
    const completed = item.status === 'done' || item.status === 'cancelled';
    const progress = item.status === 'done'
      ? 100
      : item.status === 'cancelled'
        ? 0
        : Math.max(0, Math.min(100, Number(item.progress) || 0));
    const origin = convTitle(board, item.conversationId);
    const expanded = expandedReqs instanceof Set ? expandedReqs.has(id) : false;
    const collapsed = !expanded;
    const text = String(item.input || '').replace(/\s+/g, ' ').trim();
    const goalRows = linkedGoals.length
      ? linkedGoals.map(goal => goalGrowHtml(board, goal)).join('')
      : '<div class="empty">No goals</div>';
    const merge = mergeByReq ? mergeByReq.get(id) : null;
    const mergeWorkspaces = Array.isArray(merge?.workspaces) ? merge.workspaces : [];
    const mergeDone = mergeWorkspaces.filter(ws => ['done', 'skipped'].includes(String(ws.status || ''))).length;
    const mergeChip = merge
      ? `<span class="req-merge-state ${esc(merge.status || 'pending')}">Pull Request ${mergeDone}/${mergeWorkspaces.length}</span>`
      : '';
    const mergeDetail = merge
      ? `<div class="req-merge-detail">
          <span class="req-merge-heading">Pull Request · ${esc(requirementMergeStatusLabel(merge))}</span>
          <span class="req-merge-ws-list">${mergeWorkspaces.map(ws => `<span class="merge-ws-chip ${esc(ws.status || 'pending')}" title="${esc([ws.syncError, ws.error, Array.isArray(ws.branches) ? ws.branches.join(', ') : ''].filter(Boolean).join(' | '))}">${esc(ws.workspaceTitle || ws.workspaceId)} · ${esc(contributionDetail(ws))}</span>`).join('') || '<span class="merge-ws-chip pending">No workspaces</span>'}</span>
        </div>`
      : '';
    const detailParts = [
      mergeDetail,
      `<div class="req-goals">${goalRows}</div>`,
      item.completionNote ? `<div class="req-note">${esc(item.completionNote)}</div>` : '',
      reports.length ? reports.map(reportHtml).join('') : '',
    ].filter(Boolean).join('');
    return `<article class="req ${esc(displayStatus)}${completed ? ' completed' : ''}${collapsed ? ' collapsed' : ''}" data-req-id="${esc(id)}">
      <button class="req-summary" type="button" data-req-fold="${esc(id)}" aria-expanded="${expanded ? 'true' : 'false'}" title="${esc(text)}">
        <span class="req-line req-line-main">
          <span class="req-chev" aria-hidden="true"><svg viewBox="0 0 12 12"><path d="M2.5 4.5 6 8l3.5-3.5"/></svg></span>
          <span class="req-text">${esc(text)}</span>
          <span class="req-pct">${progress}%</span>
        </span>
        <span class="req-line req-line-sub">
          ${reqStateHtml(displayStatus)}
          <span class="req-count">Goals ${doneCount}/${linkedGoals.length}</span>
          ${mergeChip}
          ${origin ? `<span class="req-origin">From ${esc(origin)}</span>` : ''}
          ${TMF.dom.requirementTimeHtml(item)}
        </span>
      </button>
      <div class="req-detail">${detailParts}</div>
    </article>`;
  }

  function mergeStatusLabel(status) {
    return ({
      pending: 'Queued',
      dispatched: 'Merging',
      done: 'Merged',
      skipped: 'No changes',
      error: 'Failed',
      cancelled: 'Cancelled',
    })[status] || status || 'Queued';
  }

  function mergeRequestHtml(board, request) {
    const status = String(request?.status || 'pending');
    const completed = ['done', 'skipped', 'cancelled'].includes(status);
    const ws = String(request.workspaceTitle || convTitle(board, request.workspaceId) || request.workspaceId || 'Workspace');
    const title = String(request.title || (request.requestType === 'workspace_publish' ? 'Publish workspace' : 'Merge chain'));
    const route = [request.sourceBranch, request.targetBranch].filter(Boolean).join(' → ');
    const when = fmtShortTime(request.updatedAt || request.endedAt || request.createdAt);
    const rawDetail = status === 'error'
      ? (request.error || '')
      : (status === 'skipped' ? (request.result || '') : '');
    const detail = String(rawDetail).replace(/\s+/g, ' ').trim().slice(0, 180);
    return `<div class="merge-row ${esc(status)}${completed ? ' completed' : ''}" title="${esc(detail || title)}">
      <span class="merge-dot" aria-hidden="true"></span>
      <div class="merge-main">
        <div class="merge-line">
          <span class="merge-ws">${esc(ws)}</span>
          <span class="merge-title">${esc(title)}</span>
          <span class="merge-status ${esc(status)}">${esc(mergeStatusLabel(status))}</span>
        </div>
        <div class="merge-sub">
          ${route ? `<span class="merge-route">${esc(route)}</span>` : ''}
          ${when ? `<span class="merge-time">${esc(when)}</span>` : ''}
          ${detail ? `<span class="merge-detail">${esc(detail)}</span>` : ''}
        </div>
      </div>
    </div>`;
  }

  function renderHtml(board, state = {}) {
    const expandedReqs = state.expandedReqs instanceof Set ? state.expandedReqs : new Set();
    const requirements = Array.isArray(board?.requirements) ? board.requirements : [];
    const unfinishedGoals = (Array.isArray(board?.goals) ? board.goals : []).slice().sort((a, b) => (
      (Number(a?.createdAt) || 0) - (Number(b?.createdAt) || 0)
    ));
    const reports = Array.isArray(board?.reports) ? board.reports : [];
    const mergeRequests = Array.isArray(board?.mergeRequests) ? board.mergeRequests : [];
    const requirementMerges = Array.isArray(board?.requirementMerges) ? board.requirementMerges : [];
    const mergeByReq = new Map(requirementMerges.map(merge => [String(merge.requirementId || ''), merge]));
    const totalReqs = Math.max(Number(board?.requirementsTotal) || 0, requirements.length);

    const refs = Array.isArray(board?.requirementRefs) && board.requirementRefs.length
      ? board.requirementRefs
      : requirements.map((raw, index) => ({
        id: raw.id,
        index: index + 1,
        title: String(raw.input || '').replace(/\s+/g, ' ').trim().slice(0, 60),
      }));
    const reqNoById = new Map();
    const reqTitleById = new Map();
    refs.forEach((ref, index) => {
      const id = String(ref.id || '');
      if (!id) return;
      reqNoById.set(id, pad2(Number(ref.index) || index + 1));
      reqTitleById.set(id, String(ref.title || '').slice(0, 34));
    });

    const cardsHtml = requirements.length
      ? requirements.map(item => requirementCardHtml(board, item, expandedReqs, mergeByReq)).join('')
      : (state.loading ? '' : '<div class="empty">No requirements</div>');

    const looseReports = reports.filter(report => !report.requirementId);
    const looseReportsHtml = looseReports.length
      ? `<div class="goal-loose-reports">${looseReports.map(reportHtml).join('')}</div>`
      : ''; 

    const moreFootHtml = board?.requirementsHasMore
      ? `<div class="req-foot"><button class="load-more" type="button" data-gv-load-more${state.loadingMore ? ' disabled' : ''}>${state.loadingMore ? 'Loading…' : 'Load more'}</button></div>`
      : (totalReqs > 0 ? `<div class="archived-end">All ${totalReqs} loaded</div>` : '');

    // Pull Requests tab is dedicated to the serialized requirement merge
    // queue (workspace chain merges -> exclusive main merge -> workspace sync).
    // Internal chain/write requests are never shown here.
    const queueMerges = requirementMerges.filter(merge => ['pending', 'in_progress'].includes(String(merge?.status || '')));
    const activeReqMerges = queueMerges.filter(merge => String(merge?.status || '') === 'in_progress').length;
    const queuedReqMerges = queueMerges.length - activeReqMerges;
    const queueHints = [];
    if (activeReqMerges) queueHints.push(`${activeReqMerges} merging`);
    if (queuedReqMerges) queueHints.push(`${queuedReqMerges} queued`);
    const mergeHint = queueHints.length ? queueHints.join(' · ') : 'Serialized merge queue';
    const queueIndexById = new Map(queueMerges.map((merge, index) => [String(merge.id || ''), index + 1]));
    const requirementMergeRows = requirementMerges.map(merge => requirementMergeHtml(board, merge, {
      queueIndex: queueIndexById.get(String(merge.id || '')) || 0,
    })).join('');
    const mergeBody = requirementMerges.length
      ? `<div class="merge-list">${requirementMergeRows}</div>`
      : '<div class="empty">No pull requests</div>';

    const goalsHtml = unfinishedGoals.length
      ? unfinishedGoals.map(goal => goalRowHtml(board, goal, {
        reqNo: reqNoById.get(goal.rawRequirementId) || '',
        reqTitle: reqTitleById.get(goal.rawRequirementId) || '',
      })).join('')
      : '<div class="empty">No unfinished goals</div>';

    const tabDefs = [
      {
        key: 'merges',
        label: 'Pull Requests',
        count: requirementMerges.length,
        hint: mergeHint,
        body: mergeBody,
      },
      {
        key: 'requirements',
        label: 'Requirements',
        count: totalReqs,
        hint: 'Newest first',
        body: `${cardsHtml}${looseReportsHtml}${moreFootHtml}`,
      },
      {
        key: 'goals',
        label: 'Goals',
        count: unfinishedGoals.length,
        body: `<div class="goals-list">${goalsHtml}</div>`,
      },
    ];
    if (state.includeBackground === true) {
      tabDefs.push({
        key: 'backgrounds',
        label: 'Background',
        count: null,
        body: '<div class="gv-bg-host" id="gv-bg-host"></div>',
      });
    }
    const requestedTab = String(state?.activeTab || '').trim();
    const activeTab = tabDefs.some(tab => tab.key === requestedTab) ? requestedTab : 'requirements';
    const activeDef = tabDefs.find(tab => tab.key === activeTab) || tabDefs[1];
    const tabsHtml = `<div class="gv-tabbar">
      <div class="gv-tabs" role="tablist" aria-label="Goal board sections">
        ${tabDefs.map(tab => `<button class="gv-tab${tab.key === activeTab ? ' active' : ''}" type="button" role="tab" id="gv-tab-${tab.key}" data-gv-tab="${tab.key}" aria-selected="${tab.key === activeTab ? 'true' : 'false'}" aria-controls="gv-panel-${tab.key}">${esc(tab.label)}${tab.count == null ? '' : `<em>${tab.count}</em>`}</button>`).join('')}
      </div>
    </div>`;

    return `${tabsHtml}
      <section class="gv-tab-panel" id="gv-panel-${activeTab}" role="tabpanel" aria-labelledby="gv-tab-${activeTab}" data-gv-panel="${activeTab}">${activeDef.body}</section>`;
  }

  TMF.goalBoardRender = {
    renderHtml,
    requirementCardHtml,
    mergeRequestHtml,
    mergeStatusLabel,
  };
})();
