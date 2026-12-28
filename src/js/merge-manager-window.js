'use strict';

// MergeManager window: project-wide merge queue, Cytoscape.js Git tree
// (pan / zoom / fit) and the list of worktrees / branches.
(function () {
  const YAH = (window.YAH = window.YAH || {});
  const api = YAH.api;
  const esc = YAH.dom.esc;
  const params = new URLSearchParams(location.search);
  const projectId = String(params.get('projectId') || '').trim();

  const appEl = document.getElementById('mm-app');
  const projectNameEl = document.getElementById('mmProjectName');
  const mainChipEl = document.getElementById('mmMainChip');
  const verifyBtnEl = document.getElementById('mmVerifyBtn');
  const statusChipEl = document.getElementById('mmStatusChip');
  const queueCountEl = document.getElementById('mmQueueCount');
  const queueEl = document.getElementById('mmQueue');
  const graphEl = document.getElementById('mmGraph');
  const graphEmptyEl = document.getElementById('mmGraphEmpty');
  const zoomValEl = document.getElementById('mmZoomVal');
  const wtCountEl = document.getElementById('mmWtCount');
  const worktreesEl = document.getElementById('mmWorktrees');
  const detailEl = document.getElementById('mmDetail');
  const verifyPop = document.getElementById('mmVerifyPop');
  const verifyInput = document.getElementById('mmVerifyInput');
  const mergeWorkPop = document.getElementById('mmMergeWorkPop');
  const mergeWorkTarget = document.getElementById('mmMergeWorkTarget');
  const mergeWorkSources = document.getElementById('mmMergeWorkSources');

  const WT_STYLE = [
    { line: '#e684a0', bg: '#fdeff3', border: '#f6d3dd', fg: '#a84d68' },
    { line: '#7fb2e5', bg: '#eef6fd', border: '#d5e6f6', fg: '#3d6f9e' },
    { line: '#8fc46c', bg: '#f3faee', border: '#dceccf', fg: '#4d7a3b' },
    { line: '#b3a4e6', bg: '#f4f1fd', border: '#e2dbf7', fg: '#5f4fa0' },
    { line: '#f1b95f', bg: '#fdf6e9', border: '#f3e2c2', fg: '#95641f' },
    { line: '#6fcaca', bg: '#ecf9f9', border: '#cdeeee', fg: '#2e7a7a' },
  ];
  const LANE_COLORS = ['#c58b62', '#8fc46c', '#e684a0', '#7fb2e5', '#b3a4e6', '#f1b95f', '#6fcaca', '#eb9fc4'];

  let snapshot = null;
  let cy = null;
  let selectedBranch = '';
  let selectedCommit = null;
  let refreshTimer = 0;
  let refreshing = false;
  let refreshQueued = false;
  let verifyOpen = false;
  let lastGraphKey = '';
  const SNAPSHOT_CACHE_KEY = projectId ? `yah.mergeManager.snapshot.${projectId}` : '';

  function readSnapshotCache() {
    if (!SNAPSHOT_CACHE_KEY) return null;
    try {
      const raw = localStorage.getItem(SNAPSHOT_CACHE_KEY);
      if (!raw) return null;
      const data = JSON.parse(raw);
      return data && data.project ? data : null;
    } catch (_) { return null; }
  }

  function saveSnapshotCache(data) {
    if (!SNAPSHOT_CACHE_KEY || !data) return;
    try { localStorage.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify(data)); } catch (_) {}
  }

  async function fontsReady() {
    if (!document.fonts) return;
    const timeout = ms => new Promise(resolve => setTimeout(resolve, ms));
    try {
      const faces = ['400', '500', '600', '700'].map(weight => document.fonts.load(`${weight} 14px "Alibaba PuHuiTi 3"`));
      await Promise.race([Promise.all(faces), timeout(900)]);
      await Promise.race([document.fonts.ready, timeout(900)]);
    } catch (_) {}
  }

  function setupChrome() {
    if (window.yah) document.body.classList.add('electron');
    const syncMax = () => {
      Promise.resolve(window.yah?.isMaximized?.()).then(max => {
        const next = !!max;
        if (document.body.classList.contains('window-maximized') === next) return;
        document.body.classList.toggle('window-maximized', next);
        if (cy) setTimeout(() => { try { cy.resize(); } catch (_) {} }, 60);
      }).catch(() => {});
    };
    syncMax();
    window.yah?.onWindowActivity?.(syncMax);
    document.getElementById('win-min')?.addEventListener('click', () => window.yah?.minimize?.());
    document.getElementById('win-max')?.addEventListener('click', () => window.yah?.maximize?.());
    document.getElementById('win-close')?.addEventListener('click', () => {
      if (window.yah?.close) window.yah.close(); else window.close();
    });
    document.addEventListener('contextmenu', ev => ev.preventDefault());
    window.addEventListener('resize', () => { try { cy?.resize(); } catch (_) {} });
  }

  function wtStyle(wt) {
    if (!wt || wt.isMain) return { line: '#b96f3d', bg: '#fdf5ef', border: '#ecd7c7', fg: '#94522a' };
    const ids = (snapshot?.worktrees || []).filter(item => !item.isMain).map(item => item.worktreeId);
    const idx = Math.max(0, ids.indexOf(wt.worktreeId));
    return WT_STYLE[idx % WT_STYLE.length];
  }
  function stateLabel(wt) {
    if (wt.isMain) return '主分支';
    if (wt.state === 'conflict') return '冲突 · 待解决';
    if (wt.state === 'merging') return '合回中…';
    if (wt.state === 'queued') return '排队中…';
    if (wt.state === 'working') return '工作中…';
    if (wt.state === 'merged') return '已合回 / 一致';
    return '空闲';
  }
  function stateClass(wt) {
    return wt.state === 'conflict' ? 'err' : (['merging', 'queued', 'working'].includes(wt.state) ? 'busy' : '');
  }
  function jobTitle(job) {
    if (job.action === 'merge-work') return '汇总合并';
    return '合回主分支';
  }
  function jobSubtitle(job) {
    const s = snapshot || {};
    if (job.action === 'merge-work') {
      const target = job.options?.targetBranch || job.branch || '';
      const sources = Array.isArray(job.options?.sources) ? job.options.sources.length : 0;
      return `${sources} 条分支 → ${target}`;
    }
    return `${job.branch || ''} → ${s.project?.mainBranch || 'main'}`;
  }
  function fmtTime(ts) {
    const d = new Date(Number(ts) || Date.now());
    if (Number.isNaN(d.getTime())) return '';
    const pad = n => String(n).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }
  function relTime(ts) {
    const diff = Math.max(0, Date.now() - (Number(ts) || Date.now()));
    if (diff < 60000) return '刚刚';
    if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`;
    if (diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`;
    return fmtTime(ts).slice(0, 5);
  }
  function shortOid(oid) { return String(oid || '').slice(0, 7); }

  function stepsForJob(job) {
    if (job.action === 'merge-work') {
      const sources = Array.isArray(job.options?.sources) ? job.options.sources : [];
      const idx = Math.max(0, Number(job.options?.index) || 0);
      const steps = sources.map((source, i) => ({
        text: source.branch,
        state: job.status === 'done' || i < idx ? 'done' : (i === idx ? (job.status === 'conflict' ? 'err' : 'now') : 'todo'),
      }));
      if (!steps.length) steps.push({ text: '汇总来源分支', state: job.status === 'done' ? 'done' : 'now' });
      steps.push({ text: '验证并完成', state: job.status === 'done' ? 'done' : (job.status === 'error' ? 'err' : 'todo') });
      return steps;
    }
    const logText = (job.log || []).map(item => item.text).join('\n');
    const phase = job.phase || 'queued';
    const mergedMain = /已并入最新主分支|已是最新主分支/.test(logText);
    const verified = /测试通过|跳过测试/.test(logText);
    if (job.status === 'done') {
      return [{ text: '并入最新主分支', state: 'done' }, { text: '验证', state: 'done' }, { text: '写入主分支', state: 'done' }];
    }
    if (job.status === 'conflict') {
      return [{ text: '并入最新主分支 · 冲突', state: 'err' }, { text: '验证', state: 'todo' }, { text: '写入主分支', state: 'todo' }];
    }
    if (job.status === 'error' && phase === 'verify-returned') {
      return [{ text: '并入最新主分支', state: 'done' }, { text: '验证未通过 · 已退回节点', state: 'err' }, { text: '写入主分支', state: 'todo' }];
    }
    if (job.status === 'error' || job.status === 'cancelled') {
      return [{ text: '并入最新主分支', state: mergedMain ? 'done' : 'err' }, { text: '验证', state: verified ? 'done' : (job.status === 'error' ? 'err' : 'todo') }, { text: '写入主分支', state: 'todo' }];
    }
    if (phase === 'verifying') {
      return [{ text: '并入最新主分支', state: 'done' }, { text: '验证中…', state: 'now' }, { text: '写入主分支', state: 'todo' }];
    }
    if (phase === 'publishing') {
      return [{ text: '并入最新主分支', state: 'done' }, { text: '验证', state: 'done' }, { text: '写入主分支', state: 'now' }];
    }
    return [{ text: '并入最新主分支', state: 'now' }, { text: '验证', state: 'todo' }, { text: '写入主分支', state: 'todo' }];
  }

  function renderHeader() {
    const p = snapshot.project || {};
    const q = snapshot.queue || {};
    document.title = `MergeManager · ${p.name || ''}`;
    projectNameEl.textContent = p.name || '';
    mainChipEl.innerHTML = `<i></i>${esc(p.mainBranch || '无主分支')}${p.mainHead ? ` @ ${esc(shortOid(p.mainHead))}` : ''}`;
    verifyBtnEl.textContent = `验证命令：${p.verifyCommand ? p.verifyCommand : '未配置'}`;
    const running = q.running;
    const activeCount = (running ? 1 : 0) + (q.queued || []).length;
    statusChipEl.className = `mm-chip mm-chip-status ${running ? (running.status === 'conflict' ? 'conflict' : 'working') : 'idle'}`;
    statusChipEl.innerHTML = running
      ? `<i></i>${running.status === 'conflict' ? '冲突待处理' : '处理中'}${(q.queued || []).length ? ` · ${q.queued.length} 排队` : ''}`
      : '<i></i>空闲';
    if (!projectId) return;
    const total = activeCount;
    queueCountEl.textContent = String(total);
  }

  function renderQueue() {
    const q = snapshot.queue || {};
    const running = q.running;
    const queued = q.queued || [];
    const recent = q.recent || [];
    const parts = [];
    parts.push(`<div class="mm-q-sect"><span>正在处理</span><span>${running ? 1 : 0}</span></div>`);
    if (running) {
      const steps = stepsForJob(running);
      const conflict = running.status === 'conflict';
      const currentWt = (snapshot.worktrees || []).find(wt => !wt.isMain && (wt.worktreeId === running.worktreeId || wt.worktreeId === running.options?.targetWorktreeId));
      const actions = [];
      if (conflict) {
        actions.push(`<button class="primary" type="button" data-job-act="resolve" data-job-id="${esc(running.id)}">已解决，继续</button>`);
        if (currentWt?.path) actions.push(`<button type="button" data-open-path="${esc(currentWt.path)}">打开文件夹</button>`);
        actions.push(`<button class="danger" type="button" data-job-act="abort" data-job-id="${esc(running.id)}">取消</button>`);
      } else if (running.action === 'merge-back') {
        actions.push(`<button class="danger" type="button" data-job-act="cancel" data-job-id="${esc(running.id)}">请求取消</button>`);
      }
      parts.push(`<div class="mm-job current${conflict ? ' conflict' : ''}">
        <div class="mm-job-top"><i></i>${esc(jobTitle(running))}<em>第 ${running.attempt || 1} 次</em></div>
        <div class="mm-job-branch">${esc(jobSubtitle(running))}</div>
        ${running.title ? `<div class="mm-job-title" title="${esc(running.title)}">节点：${esc(running.title)}</div>` : ''}
        <div class="mm-steps">${steps.map(step => `<div class="mm-step ${step.state}"><b>${step.state === 'done' ? '✓' : step.state === 'now' ? '●' : step.state === 'err' ? '!' : ''}</b><span>${esc(step.text)}</span></div>`).join('')}</div>
        ${running.error ? `<div class="mm-job-error">${esc(running.error)}</div>` : ''}
        ${actions.length ? `<div class="mm-job-actions">${actions.join('')}</div>` : ''}
      </div>`);
    } else {
      parts.push('<div class="mm-q-empty">空闲 · 没有正在处理的合并任务</div>');
    }
    parts.push(`<button class="mm-ghost-btn" type="button" id="mmMergeWorkBtn">＋ 合并工作…</button>`);
    parts.push(`<div class="mm-q-sect"><span>等待队列</span><span>${queued.length}</span></div>`);
    if (queued.length) {
      queued.forEach((job, index) => {
        parts.push(`<div class="mm-wait-row"><em>${index + 1}</em><div><b>${esc(jobTitle(job))} · ${esc(job.action === 'merge-work' ? (job.options?.targetBranch || job.branch) : job.branch)}</b><small>${esc(jobSubtitle(job))}${job.title ? ` · ${esc(job.title)}` : ''}</small></div><button type="button" data-job-act="cancel" data-job-id="${esc(job.id)}" title="取消排队">取消</button></div>`);
      });
    } else {
      parts.push('<div class="mm-q-empty">队列为空</div>');
    }
    parts.push('<div class="mm-q-sect"><span>最近完成</span></div>');
    if (recent.length) {
      for (const job of recent.slice(0, 8)) {
        const ok = job.status === 'done';
        parts.push(`<div class="mm-hist-row${ok ? '' : ' fail'}"><i></i><div><b>${esc(jobTitle(job))} · ${esc(job.action === 'merge-work' ? (job.options?.targetBranch || job.branch) : job.branch)}</b><small>${esc(ok ? (job.result || '完成') : (job.error || job.status))} · ${esc(relTime(job.endedAt || job.updatedAt))}</small></div></div>`);
      }
    } else {
      parts.push('<div class="mm-q-empty">暂无历史</div>');
    }
    queueEl.innerHTML = parts.join('');
  }

  function renderWorktrees() {
    const list = snapshot.worktrees || [];
    wtCountEl.textContent = String(list.filter(wt => !wt.isMain).length);
    worktreesEl.innerHTML = list.map(wt => {
      const st = wtStyle(wt);
      const active = selectedBranch === wt.branch;
      const chips = [];
      if (wt.dirty) chips.push('<span class="dirty">有未提交改动</span>');
      if (!wt.isMain && wt.state !== 'merged' && wt.ahead > 0) chips.push(`<span class="ahead">领先 ${wt.ahead}</span>`);
      if (!wt.isMain && wt.behind > 0) chips.push(`<span class="behind">落后 ${wt.behind}</span>`);
      const stateCls = stateClass(wt);
      if (wt.isMain) chips.unshift('<span>项目主分支</span>');
      else chips.unshift(`<span class="${stateCls}">${esc(stateLabel(wt))}</span>`);
      const sub = wt.isMain
        ? `项目目录 · ${wt.path || ''}`
        : `${wt.nodes?.length ? `${wt.nodes.length} 个绑定节点` : '无绑定节点'}${wt.exists === false ? ' · 目录缺失' : ''}`;
      return `<button class="mm-wt-row${active ? ' active' : ''}" type="button" data-wt-branch="${esc(wt.branch)}">
        <div class="mm-wt-top"><i style="background:${st.line}"></i>${esc(wt.isMain ? wt.branch : wt.branch)}<span class="mm-wt-id">${esc(wt.isMain ? 'main' : wt.worktreeId)}</span></div>
        <div class="mm-wt-sub" title="${esc(wt.isMain ? (wt.path || '') : (wt.path || ''))}">${esc(sub)}</div>
        <div class="mm-wt-chips">${chips.join('')}</div>
      </button>`;
    }).join('') || '<div class="mm-q-empty">暂无 worktree</div>';
  }

  function renderDetail() {
    const list = snapshot?.worktrees || [];
    if (selectedCommit) {
      const commit = snapshot?.graph?.commits?.find(item => item.hash === selectedCommit.hash) || selectedCommit;
      detailEl.innerHTML = `
        <div class="mm-detail-h">选中提交</div>
        <div class="mm-detail-t">${esc(commit.subject || '')}</div>
        <div class="mm-detail-s">${esc(commit.short || shortOid(commit.hash))} · ${esc(commit.author || '')} · ${esc(commit.time ? new Date(commit.time * 1000).toLocaleString() : '')}</div>
        <div class="mm-detail-commit"><small>${commit.isMerge ? '合并提交' : '普通提交'} · 父提交 ${esc((commit.parents || []).map(shortOid).join(', ') || '无')}</small></div>`;
      return;
    }
    const wt = list.find(item => item.branch === selectedBranch);
    if (!wt) {
      detailEl.innerHTML = '<div class="mm-detail-h">选中分支</div><div class="mm-detail-t">点击右侧 worktree 或 Git 树分支</div><div class="mm-detail-s">这里会显示该分支的状态、绑定节点和提交详情。</div>';
      return;
    }
    const st = wtStyle(wt);
    const nodesLine = wt.isMain
      ? `主分支固定为项目目录当前绑定的 ${wt.branch}，只接受 fast-forward 更新。`
      : (wt.nodes?.length ? wt.nodes.map(node => node.title).filter(Boolean).slice(0, 4).join('、') : '暂无绑定节点');
    const stats = wt.isMain ? '主分支' : `领先 ${wt.ahead} 个提交 · 落后 ${wt.behind} 个提交${wt.dirty ? ' · 工作区有未提交改动' : ''}`;
    detailEl.innerHTML = `
      <div class="mm-detail-h">选中分支</div>
      <div class="mm-detail-t" style="color:${st.fg}">${esc(wt.branch)} · ${esc(stateLabel(wt))}</div>
      <div class="mm-detail-s">${esc(stats)}</div>
      <div class="mm-detail-s">${esc(nodesLine)}</div>
      <div class="mm-detail-btns">
        <button type="button" data-open-path="${esc(wt.path || '')}" ${wt.exists === false ? 'disabled' : ''}>打开文件夹</button>
      </div>`;
  }

  /* ---------------- Cytoscape graph ---------------- */
  function graphElements(graph) {
    const commits = Array.isArray(graph?.commits) ? graph.commits : [];
    const branches = Array.isArray(graph?.branches) ? graph.branches : [];
    const byHash = new Map(commits.map(commit => [commit.hash, commit]));
    const pos = new Map();
    // Standard Git tree orientation: time flows downward (newest at top),
    // branch lanes run vertically side-by-side from left to right.
    const laneGap = 72;
    const rowGap = 46;
    commits.forEach((commit, index) => {
      const x = (Number(commit.lane) || 0) * laneGap + 84;
      const y = index * rowGap + 54;
      pos.set(commit.hash, { x, y });
    });
    const elements = [];
    commits.forEach(commit => {
      const style = LANE_COLORS[(Number(commit.lane) || 0) % LANE_COLORS.length];
      elements.push({
        data: {
          id: commit.hash, label: '', color: style, short: commit.short || shortOid(commit.hash),
          subject: commit.subject || '', author: commit.author || '', time: commit.time || 0,
          isMerge: commit.isMerge, parents: commit.parents || [],
        },
        position: pos.get(commit.hash),
        classes: `commit${commit.isMerge ? ' merge' : ''}`,
      });
      for (const parent of commit.parents || []) {
        if (!byHash.has(parent)) continue;
        elements.push({ data: { id: `e:${commit.hash}:${parent}`, source: commit.hash, target: parent }, classes: 'edge' });
      }
    });
    // Ref labels live in a clean column to the right of all lanes, aligned to
    // their tip's row and stacked downward when several branches share a tip.
    const LABEL_H = 22;
    const LABEL_GAP = 6;
    const ROW_STEP = LABEL_H + LABEL_GAP;
    const labelWidth = name => Math.max(54, Math.ceil(String(name || '').length * 6.1 + 24));
    const occupied = commits.map(commit => {
      const p = pos.get(commit.hash);
      return { x1: p.x - 14, y1: p.y - 14, x2: p.x + 14, y2: p.y + 16 };
    });
    const collides = rect => occupied.some(o => rect.x1 < o.x2 && rect.x2 > o.x1 && rect.y1 < o.y2 && rect.y2 > o.y1);
    const maxCommitX = commits.reduce((max, commit) => Math.max(max, pos.get(commit.hash)?.x || 0), 0);
    const labelStartX = maxCommitX + 46;
    const byTip = new Map();
    for (const branch of branches) {
      const tip = pos.get(branch.tip);
      if (!tip) continue;
      if (!byTip.has(branch.tip)) byTip.set(branch.tip, { tip, list: [] });
      byTip.get(branch.tip).list.push(branch);
    }
    const groups = [...byTip.values()].sort((a, b) => a.tip.y - b.tip.y || a.tip.x - b.tip.x);
    for (const { tip, list } of groups) {
      // Main branch label goes first in its group.
      list.sort((a, b) => (a.kind === 'main' ? -1 : 0) - (b.kind === 'main' ? -1 : 0));
      let nextY = tip.y - LABEL_H / 2;
      for (const branch of list) {
        const w = labelWidth(branch.name);
        const x = labelStartX;
        let y = nextY;
        let rect = { x1: x - 2, y1: y - 2, x2: x + w + 2, y2: y + LABEL_H + 2 };
        let guard = 0;
        while (collides(rect) && guard < 120) {
          y += ROW_STEP;
          guard += 1;
          rect = { x1: x - 2, y1: y - 2, x2: x + w + 2, y2: y + LABEL_H + 2 };
        }
        occupied.push(rect);
        const st = branch.kind === 'main'
          ? { bg: '#fdf5ef', border: '#ecd7c7', fg: '#94522a' }
          : wtStyle({ worktreeId: branch.worktreeId, isMain: false });
        elements.push({
          data: {
            id: `ref:${branch.branch}`, label: branch.name, branch: branch.branch, kind: branch.kind,
            w, bg: st.bg, border: st.border, fg: st.fg,
          },
          position: { x: x + w / 2, y: y + LABEL_H / 2 },
          classes: `ref-label ${branch.kind === 'main' ? 'ref-main' : 'ref-wt'}`,
        });
        nextY = y + ROW_STEP;
      }
    }
    return elements;
  }

  function graphStyle() {
    return [
      { selector: 'node.commit', style: { width: 12, height: 12, 'background-color': 'data(color)', 'border-width': 2.4, 'border-color': 'data(color)', 'background-opacity': 1, label: '' } },
      { selector: 'node.commit.merge', style: { shape: 'diamond', width: 17, height: 17, 'background-color': '#ffffff', 'background-opacity': 1, 'border-width': 2.4, 'border-color': 'data(color)' } },
      { selector: 'node.commit.dim', style: { opacity: 0.26 } },
      { selector: 'node.commit.hl', style: { width: 15, height: 15, 'border-width': 3, 'underlay-color': 'data(color)', 'underlay-opacity': 0.2, 'underlay-padding': 5 } },
      { selector: 'node.commit.merge.hl', style: { width: 20, height: 20 } },
      { selector: 'node.commit.selected-commit', style: { 'underlay-color': 'data(color)', 'underlay-opacity': 0.28, 'underlay-padding': 6, 'border-width': 3.2 } },
      { selector: 'node.ref-label', style: { shape: 'round-rectangle', width: 'data(w)', height: 22, label: 'data(label)', 'font-size': 10.5, 'font-weight': 600, 'text-valign': 'center', 'text-halign': 'center', 'background-color': 'data(bg)', 'border-width': 1, 'border-color': 'data(border)', color: 'data(fg)', 'text-max-width': 180, 'text-wrap': 'none', 'overlay-opacity': 0 } },
      { selector: 'node.ref-label.dim', style: { opacity: 0.4 } },
      { selector: 'node.ref-label.active-ref', style: { 'border-width': 2, 'border-color': 'data(fg)', 'underlay-color': 'data(fg)', 'underlay-opacity': 0.1, 'underlay-padding': 4 } },
      { selector: 'edge', style: { width: 2, 'line-color': '#cfd5dd', 'curve-style': 'bezier', 'target-arrow-shape': 'none', opacity: 0.95, 'overlay-opacity': 0 } },
    ];
  }

  function applyBranchHighlight() {
    if (!cy) return;
    cy.elements().removeClass('hl dim active-ref selected-commit');
    if (selectedCommit?.hash) {
      const node = cy.getElementById(selectedCommit.hash);
      if (node && node.length) node.addClass('selected-commit');
    }
    if (!selectedBranch) return;
    const branch = (snapshot?.graph?.branches || []).find(item => item.branch === selectedBranch);
    if (!branch) return;
    const refNode = cy.getElementById(`ref:${branch.branch}`);
    if (refNode && refNode.length) refNode.addClass('active-ref');
    const unique = new Set(Array.isArray(branch.uniqueCommits) ? branch.uniqueCommits : []);
    if (branch.kind === 'worktree' && unique.size) {
      cy.nodes('.commit').forEach(node => {
        if (unique.has(node.id())) node.addClass('hl');
        else node.addClass('dim');
      });
    }
  }

  function fitGraph() {
    if (!cy) return;
    const rect = graphEl.getBoundingClientRect();
    cy.fit(undefined, 54);
    // Do not blow a tiny history up to 260%: keep labels comfortable to read.
    if (cy.zoom() > 1.12) cy.zoom({ level: 1.12, renderedPosition: { x: rect.width / 2, y: rect.height / 2 } });
    zoomValEl.textContent = `${Math.round(cy.zoom() * 100)}%`;
  }

  // Left button is reserved for selecting commits/refs. Panning the graph is
  // done by dragging with the middle mouse button.
  let middlePanning = false;
  let middlePanStart = null;
  function bindGraphPan() {
    if (!graphEl) return;
    graphEl.addEventListener('mousedown', ev => {
      if (ev.button !== 1 || !cy) return;
      ev.preventDefault();
      ev.stopPropagation();
      middlePanning = true;
      middlePanStart = { x: ev.clientX, y: ev.clientY, pan: { ...cy.pan() } };
      graphEl.classList.add('mm-panning');
    }, true);
    const endPan = () => {
      if (!middlePanning) return;
      middlePanning = false;
      middlePanStart = null;
      graphEl.classList.remove('mm-panning');
    };
    window.addEventListener('mousemove', ev => {
      if (!middlePanning || !middlePanStart || !cy) return;
      ev.preventDefault();
      const dx = ev.clientX - middlePanStart.x;
      const dy = ev.clientY - middlePanStart.y;
      cy.pan({ x: middlePanStart.pan.x + dx, y: middlePanStart.pan.y + dy });
    }, true);
    window.addEventListener('mouseup', ev => {
      if (middlePanning && ev.button !== 1) return;
      endPan();
    }, true);
    window.addEventListener('blur', endPan);
    graphEl.addEventListener('auxclick', ev => {
      if (ev.button === 1) { ev.preventDefault(); ev.stopPropagation(); }
    }, true);
  }

  let cyLoading = null;
  function ensureCytoscape() {
    if (window.cytoscape) return Promise.resolve(true);
    if (!cyLoading) {
      cyLoading = new Promise(resolve => {
        const script = document.createElement('script');
        script.src = '/vendor/cytoscape/cytoscape.min.js';
        script.onload = () => resolve(!!window.cytoscape);
        script.onerror = () => resolve(false);
        document.head.appendChild(script);
      });
    }
    return cyLoading;
  }

  function graphSignature(graph) {
    const commits = Array.isArray(graph?.commits) ? graph.commits : [];
    const branches = Array.isArray(graph?.branches) ? graph.branches : [];
    return JSON.stringify({
      c: commits.map(c => [c.hash, c.short, c.lane, c.isMerge, c.subject, c.author, c.time, c.parents, c.refs]),
      b: branches.map(b => [b.branch, b.kind, b.tip, b.worktreeId, b.uniqueCommits]),
    });
  }

  async function renderGraph() {
    const graph = snapshot?.graph || { commits: [], branches: [] };
    const commits = Array.isArray(graph.commits) ? graph.commits : [];
    graphEmptyEl.classList.toggle('show', !commits.length);
    if (!commits.length) {
      lastGraphKey = '';
      if (!cy) graphEl.innerHTML = '';
      if (cy) { cy.elements().remove(); applyBranchHighlight(); }
      return;
    }
    const nextGraphKey = graphSignature(graph);
    if (window.cytoscape && cy && nextGraphKey === lastGraphKey) {
      applyBranchHighlight();
      return;
    }
    if (!window.cytoscape) {
      const loaded = await ensureCytoscape();
      if (!loaded) {
        graphEmptyEl.textContent = 'Cytoscape.js 未加载';
        graphEmptyEl.classList.add('show');
        return;
      }
      if (!snapshot) return;
      return renderGraph();
    }
    const elements = graphElements(graph);
    lastGraphKey = nextGraphKey;
    if (!cy) {
      graphEl.innerHTML = '';
      cy = window.cytoscape({
        container: graphEl,
        elements,
        style: graphStyle(),
        layout: { name: 'preset', fit: false },
        minZoom: 0.35,
        maxZoom: 2.6,
        userPanningEnabled: false,
        panningEnabled: true,
        wheelSensitivity: 1.5,
        boxSelectionEnabled: false,
        autoungrabify: true,
        autounselectify: true,
      });
      cy.on('zoom pan', () => { zoomValEl.textContent = `${Math.round(cy.zoom() * 100)}%`; });
      cy.on('tap', 'node.commit', evt => {
        const node = evt.target;
        selectedCommit = { hash: node.id(), ...node.data() };
        applyBranchHighlight();
        renderDetail();
      });
      cy.on('tap', 'node.ref-label', evt => {
        const branch = evt.target.data('branch') || '';
        selectedCommit = null;
        selectedBranch = branch;
        applyBranchHighlight();
        renderWorktrees();
        renderDetail();
      });
      cy.on('tap', evt => {
        if (evt.target !== cy) return;
        selectedCommit = null;
        applyBranchHighlight();
        renderDetail();
      });
      fitGraph();
    } else {
      const prevZoom = cy.zoom();
      const prevPan = { ...cy.pan() };
      const hadElements = cy.elements().length > 0;
      cy.batch(() => {
        cy.elements().remove();
        cy.add(elements);
      });
      cy.layout({ name: 'preset', fit: false }).run();
      if (hadElements) {
        cy.viewport({ zoom: prevZoom, pan: prevPan });
        zoomValEl.textContent = `${Math.round(cy.zoom() * 100)}%`;
      } else {
        fitGraph();
      }
    }
    if (!selectedBranch && snapshot?.queue?.running) {
      const wt = (snapshot.worktrees || []).find(item => !item.isMain && item.worktreeId === (snapshot.queue.running.worktreeId || snapshot.queue.running.options?.targetWorktreeId));
      if (wt) selectedBranch = wt.branch;
    }
    applyBranchHighlight();
  }

  function renderAll(next) {
    snapshot = next;
    renderHeader();
    renderQueue();
    if (!selectedBranch) {
      const firstWt = (snapshot.worktrees || []).find(wt => !wt.isMain && wt.state !== 'merged') || (snapshot.worktrees || []).find(wt => !wt.isMain);
      if (firstWt) selectedBranch = firstWt.branch;
    }
    if (selectedBranch && !(snapshot.worktrees || []).some(wt => wt.branch === selectedBranch)) selectedBranch = '';
    renderWorktrees();
    renderGraph();
    renderDetail();
  }

  async function refresh(showError = false) {
    if (!projectId) return;
    if (refreshing) { refreshQueued = true; return; }
    refreshing = true;
    try {
      const data = await api.getMergeManager(projectId);
      saveSnapshotCache(data);
      if (!mergeWorkPop.classList.contains('hidden')) buildMergeWorkPopover(data.mergeWork);
      renderAll(data);
    } catch (error) {
      if (showError && !snapshot) {
        graphEmptyEl.textContent = error?.message || '加载失败';
        graphEmptyEl.classList.add('show');
      }
    } finally {
      refreshing = false;
      if (refreshQueued) {
        refreshQueued = false;
        setTimeout(() => refresh(), 0);
      }
    }
  }
  function scheduleRefresh() {
    if (refreshTimer) return;
    refreshTimer = setTimeout(() => { refreshTimer = 0; refresh(); }, 220);
  }

  /* ---------------- popovers & actions ---------------- */
  function closePopovers() {
    verifyPop.classList.add('hidden');
    mergeWorkPop.classList.add('hidden');
    verifyOpen = false;
  }
  function openVerifyPopover() {
    if (!snapshot) return;
    closePopovers();
    verifyInput.value = snapshot.project?.verifyCommand || '';
    verifyPop.classList.remove('hidden');
    verifyOpen = true;
    requestAnimationFrame(() => verifyInput.focus());
  }
  function buildMergeWorkPopover(mergeWork) {
    if (!mergeWork) {
      mergeWorkTarget.textContent = '当前没有可用的最左 worktree。';
      mergeWorkSources.innerHTML = '';
      return;
    }
    mergeWorkTarget.textContent = `目标：最左 worktree ${mergeWork.targetBranch}（${mergeWork.targetWorktreeId}，只读）`;
    const sources = mergeWork.sources || [];
    mergeWorkSources.innerHTML = sources.length ? sources.map(source => `
      <label class="mm-mw-row${source.busy ? ' disabled' : ''}">
        <input type="checkbox" value="${esc(source.worktreeId)}" ${source.busy ? 'disabled' : 'checked'} />
        <span>${esc(source.branch)}</span>
        <small>${esc(source.busy ? '正忙' : `领先 ${source.ahead} · 落后 ${source.behind}`)}</small>
      </label>`).join('') : '<div class="mm-q-empty">没有其它 worktree 分支可汇总</div>';
  }
  function openMergeWorkPopover() {
    if (!snapshot) return;
    closePopovers();
    buildMergeWorkPopover(snapshot.mergeWork);
    mergeWorkPop.classList.remove('hidden');
  }
  function flash(message, error = false) {
    if (!message) return;
    const el = document.createElement('div');
    el.className = `mm-flash${error ? ' error' : ''}`;
    el.textContent = message;
    appEl.appendChild(el);
    setTimeout(() => el.remove(), 2600);
  }

  queueEl.addEventListener('click', async ev => {
    if (ev.target.closest('#mmMergeWorkBtn')) { openMergeWorkPopover(); return; }
    const actionBtn = ev.target.closest('[data-job-act]');
    if (actionBtn) {
      const jobId = actionBtn.dataset.jobId;
      const act = actionBtn.dataset.jobAct;
      actionBtn.disabled = true;
      try {
        if (act === 'cancel') await api.cancelMergeJob(jobId);
        else if (act === 'resolve') await api.resolveMergeJob(jobId, {});
        else if (act === 'abort') await api.abortMergeJob(jobId);
        await refresh();
      } catch (error) { flash(error?.message || '操作失败', true); }
      return;
    }
    const openPath = ev.target.closest('[data-open-path]');
    if (openPath) {
      const target = openPath.dataset.openPath;
      if (!target) return;
      if (window.yah?.openWorktreePath) {
        const res = await window.yah.openWorktreePath({ path: target }).catch(error => ({ ok: false, error: error?.message || String(error) }));
        if (res?.ok === false) flash(res.error || '打开文件夹失败', true);
      }
    }
  });

  worktreesEl.addEventListener('click', ev => {
    const row = ev.target.closest('[data-wt-branch]');
    if (!row) return;
    selectedCommit = null;
    selectedBranch = selectedBranch === row.dataset.wtBranch ? '' : row.dataset.wtBranch;
    applyBranchHighlight();
    renderWorktrees();
    renderDetail();
  });
  detailEl.addEventListener('click', async ev => {
    const btn = ev.target.closest('[data-open-path]');
    if (!btn || btn.disabled) return;
    const target = btn.dataset.openPath;
    if (!target || !window.yah?.openWorktreePath) return;
    const res = await window.yah.openWorktreePath({ path: target }).catch(error => ({ ok: false, error: error?.message || String(error) }));
    if (res?.ok === false) flash(res.error || '打开文件夹失败', true);
  });

  document.querySelectorAll('.mm-graph-tools [data-graph-act]').forEach(btn => {
    btn.addEventListener('click', () => {
      if (!cy) return;
      const rect = graphEl.getBoundingClientRect();
      const center = { x: rect.width / 2, y: rect.height / 2 };
      if (btn.dataset.graphAct === 'fit') cy.fit(undefined, 54);
      else {
        const factor = btn.dataset.graphAct === 'in' ? 1.22 : 1 / 1.22;
        cy.zoom({ level: Math.max(cy.minZoom(), Math.min(cy.maxZoom(), cy.zoom() * factor)), renderedPosition: center });
        cy.panBy({ x: 0, y: 0 });
      }
      zoomValEl.textContent = `${Math.round(cy.zoom() * 100)}%`;
    });
  });

  verifyBtnEl.addEventListener('click', ev => {
    ev.stopPropagation();
    if (verifyOpen) { closePopovers(); return; }
    openVerifyPopover();
  });
  document.getElementById('mmVerifyCancel').addEventListener('click', closePopovers);
  document.getElementById('mmVerifySave').addEventListener('click', async () => {
    try {
      await api.updateProject(projectId, { verifyCommand: verifyInput.value.trim() });
      closePopovers();
      await refresh();
      flash('验证命令已保存');
    } catch (error) { flash(error?.message || '保存失败', true); }
  });
  verifyInput.addEventListener('keydown', ev => {
    if (ev.key === 'Enter' && !ev.isComposing) { ev.preventDefault(); document.getElementById('mmVerifySave').click(); }
    if (ev.key === 'Escape') closePopovers();
  });
  document.getElementById('mmMergeWorkCancel').addEventListener('click', closePopovers);
  document.getElementById('mmMergeWorkAdd').addEventListener('click', async () => {
    if (!snapshot?.mergeWork) return;
    const sourceWorktreeIds = [...mergeWorkSources.querySelectorAll('input[type="checkbox"]:checked')].map(input => input.value);
    if (!sourceWorktreeIds.length) { flash('请至少选择一条来源分支', true); return; }
    try {
      const res = await api.createMergeWork(projectId, {
        targetWorktreeId: snapshot.mergeWork.targetWorktreeId,
        sourceWorktreeIds,
        conversationId: snapshot.mergeWork.conversationId,
      });
      closePopovers();
      if (res?.snapshot) renderAll(res.snapshot); else await refresh();
      flash('已加入合并队列');
    } catch (error) { flash(error?.message || '加入队列失败', true); }
  });
  document.addEventListener('pointerdown', ev => {
    if (verifyPop.classList.contains('hidden') && mergeWorkPop.classList.contains('hidden')) return;
    if (ev.target.closest('#mmVerifyPop, #mmMergeWorkPop, #mmVerifyBtn, #mmMergeWorkBtn')) return;
    closePopovers();
  }, true);
  document.addEventListener('keydown', ev => { if (ev.key === 'Escape') closePopovers(); });

  function renderSkeleton() {
    const line = (w, cls = '') => `<div class="sk-line${cls ? ` ${cls}` : ''}" style="width:${w}"></div>`;
    const card = () => `<div class="sk-card">${line('72%', 'lg')}${line('48%')}${line('92%', 'sm')}${line('64%', 'sm')}</div>`;
    queueEl.innerHTML = `<div class="sk-stack" style="padding:10px">${card()}${card()}</div>`;
    worktreesEl.innerHTML = `<div class="sk-stack" style="padding:10px">${card()}${card()}${card()}</div>`;
    detailEl.innerHTML = `<div class="sk-stack" style="padding:10px">${card()}</div>`;
    graphEl.innerHTML = `<div class="mm-sk-graph">${line('42%', 'lg')}${line('68%', 'lg')}${line('54%', 'lg')}${line('76%', 'lg')}${line('38%', 'lg')}</div>`;
  }

  async function boot() {
    setupChrome();
    bindGraphPan();
    if (!projectId) {
      graphEmptyEl.textContent = '缺少项目 ID';
      graphEmptyEl.classList.add('show');
      window.yah?.contentReady?.();
      return;
    }
    const cached = readSnapshotCache();
    if (cached) {
      renderAll(cached);
      window.yah?.contentReady?.();
    } else {
      renderSkeleton();
    }
    await refresh(true);
    if (!cached) window.yah?.contentReady?.();
    api.subscribeEvents(event => {
      if (!event) return;
      if (['merge-queue', 'merge-snapshot', 'block', 'blocks.deleted', 'blocks.archived', 'projects', 'blocks.cancelled'].includes(event.type)) scheduleRefresh();
    });
    setInterval(scheduleRefresh, 15000);
  }

  boot();
})();
