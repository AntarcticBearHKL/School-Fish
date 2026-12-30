'use strict';

(function () {
  const YAH = (window.YAH = window.YAH || {});
  const dom = YAH.dom;
  const api = YAH.api;
  const esc = dom.esc;
  const params = new URLSearchParams(location.search);
  const mode = params.get('window');
  YAH.perf?.mark?.('window-js-start');

  const subrail = document.getElementById('subrail');
  const subcontent = document.getElementById('subcontent');

  const CHECK_SVG = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7"/></svg>';
  const FOLDER_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2Z"/></svg>';
  const FILE_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 3.5h8l4 4v13H6z"/><path d="M14 3.5v4h4"/></svg>';
  const CARET_SVG = '<svg class="tree-caret" viewBox="0 0 12 12" aria-hidden="true"><path d="M4.2 2.5L7.7 6 4.2 9.5"/></svg>';
  const REFRESH_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.3 6.3"/><path d="M20 4v7h-7"/></svg>';

  // Wait for every Alibaba PuHuiTi weight used by the UI before painting or
  // revealing a freshly opened child window, so text never swaps from a
  // fallback font after the window appears.
  async function fontsReady() {
    if (!document.fonts) return;
    const timeout = ms => new Promise(resolve => setTimeout(resolve, ms));
    try {
      const faces = ['400', '500', '600', '700'].map(weight => document.fonts.load(`${weight} 14px "Alibaba PuHuiTi 3"`));
      await Promise.race([Promise.all(faces), timeout(900)]);
      await Promise.race([document.fonts.ready, timeout(900)]);
    } catch (_) {}
  }

  function signalWindowReady(extra = {}) {
    try {
      if (YAH.perf?.contentReady) { YAH.perf.contentReady(extra); return; }
      window.yah?.contentReady?.({ page: mode || 'window', extra });
    } catch (_) {}
  }

  function iconSvg(section) {
    if (section === 'done') return `<span class="ico done">${CHECK_SVG}</span>`;
    if (section === 'doing') return '<span class="ico doing"></span>';
    if (section === 'blocked') return '<span class="ico blocked">!</span>';
    return '<span class="ico todo"></span>';
  }

  /* ---------------- shared window chrome ---------------- */
  function setupChrome() {
    if (window.yah || params.get('shell') === 'electron') document.body.classList.add('electron');
    if (mode === 'tools' || mode === 'provider' || mode === 'env' || mode === 'settings' || mode === 'report' || mode === 'agent-config' || mode === 'sandbox') {
      document.getElementById('app')?.classList.add('solo');
    }
    if (mode === 'tools' || mode === 'agent-config') {
      document.getElementById('app')?.classList.add('catalog');
    }
    if (mode === 'agent-config') {
      document.getElementById('app')?.classList.add('agentconfig');
    }
    if (mode === 'block') {
      document.getElementById('app')?.classList.add('blockwin');
    }
    if (mode === 'report') {
      document.getElementById('app')?.classList.add('reportwin');
    }
    const syncMaximized = () => {
      Promise.resolve(window.yah?.isMaximized?.()).then(maximized => {
        const next = !!maximized;
        if (document.body.classList.contains('window-maximized') === next) return;
        document.body.classList.toggle('window-maximized', next);
        requestAnimationFrame(() => window.dispatchEvent(new Event('resize')));
      }).catch(() => {});
    };
    syncMaximized();
    window.yah?.onWindowActivity?.(syncMaximized);
    const closeBtn = document.getElementById('win-close');
    document.getElementById('win-min')?.addEventListener('click', () => window.yah?.minimize?.());
    document.getElementById('win-max')?.addEventListener('click', () => window.yah?.maximize?.());
    closeBtn?.addEventListener('click', () => {
      if (window.yah?.close) window.yah.close();
      else window.close();
    });
    document.addEventListener('contextmenu', ev => ev.preventDefault());
    window.addEventListener('contextmenu', ev => ev.preventDefault());
  }

  function openBlockWindow(blockId, conversationId, projectId) {
    if (!blockId) return;
    if (window.yah?.openBlockWindow) {
      window.yah.openBlockWindow({ blockId, conversationId: conversationId || '', projectId: projectId || '' }).catch(() => {});
      return;
    }
    const q = `window=block&blockId=${encodeURIComponent(blockId)}&conversationId=${encodeURIComponent(conversationId || '')}&projectId=${encodeURIComponent(projectId || '')}`;
    window.open(`/window.html?${q}`, '_blank', 'popup=yes,width=940,height=660');
  }

  function renderEmpty(message) {
    subrail.innerHTML = '';
    subcontent.innerHTML = `<div class="pane pane-empty">${esc(message || '—')}</div>`;
  }

  function renderSkeleton() {
    const line = (width, extra = '') => `<div class="sk-line${extra ? ` ${extra}` : ''}" style="width:${width}"></div>`;
    const card = (lines = [['72%', 'lg'], ['48%', ''], ['92%', 'sm'], ['64%', 'sm']]) => `<div class="sk-card">${lines.map(([w, cls]) => line(w, cls)).join('')}</div>`;
    subrail.innerHTML = `<div class="sk-stack sk-pad">
      ${line('42%', 'lg')}
      ${card([['78%', ''], ['64%', ''], ['86%', ''], ['58%', '']])}
      ${card([['68%', ''], ['82%', ''], ['54%', '']])}
    </div>`;
    subcontent.innerHTML = `<div class="sk-stack sk-pad">
      <div class="sk-row"><span class="sk-dot"></span><div class="sk-grow">${line('34%', 'lg')}</div></div>
      ${card([['72%', 'lg'], ['48%', ''], ['96%', 'sm'], ['88%', 'sm'], ['64%', 'sm']])}
      ${card([['46%', 'lg'], ['34%', ''], ['92%', 'sm'], ['78%', 'sm']])}
    </div>`;
  }

  /* ================= Block window ================= */
  function initBlockWindow() {
    const blockId = params.get('blockId') || '';
    let conversationId = params.get('conversationId') || '';
    let projectId = params.get('projectId') || '';
    let block = null;
    let conv = null;
    let calls = [];
    let chainStats = null;
    let promptPreview = null;
    let tabs = [];
    let activeKey = '';
    let railSignature = '';
    let renderedKey = '';
    let renderedInfo = '';
    let renderedPane = '';
    let pendingSubmitted = false;
    let lastPendingId = '';
    let detailTimer = 0;

    function resolveSkill(ref) {
      const key = `${ref.id}@${ref.version}`;
      return conv?.skillVersions?.[key] || { id: ref.id, version: ref.version, content: [] };
    }

    function plain(text, extraClass = '') {
      const safe = String(text ?? '');
      return `<div class="tool-content${extraClass ? ` ${extraClass}` : ''}">${esc(safe)}</div>`;
    }

    function formatNumber(value) {
      return Math.round(Number(value) || 0).toLocaleString('en-US');
    }

    function formatSpeed(speed) {
      if (speed == null || !Number.isFinite(speed) || speed <= 0) return '—';
      return `${speed >= 100 ? Math.round(speed) : speed.toFixed(1)} tok/s`;
    }

    function formatPercent(part, total) {
      const ratio = total > 0 ? Math.max(0, Math.min(1, (Number(part) || 0) / total)) : 0;
      const percent = Math.round(ratio * 1000) / 10;
      return `${Number.isInteger(percent) ? percent : percent.toFixed(1)}%`;
    }

    function formatSeconds(ms) {
      const value = Math.max(0, Number(ms) || 0);
      if (!value) return '0s';
      const seconds = value / 1000;
      if (seconds < 10) return `${Number(seconds.toFixed(2))}s`;
      return `${Number(seconds.toFixed(1))}s`;
    }

    function formatTiming(ms, totalMs) {
      const value = Math.max(0, Number(ms) || 0);
      const seconds = formatSeconds(value);
      const amount = value >= 60000 ? `${dom.formatDuration(value)}（${seconds}）` : seconds;
      return `${amount}，${formatPercent(value, totalMs)}`;
    }

    function formatDateTime(ts) {
      const value = Number(ts);
      if (!value) return '—';
      const d = new Date(value);
      if (Number.isNaN(d.getTime())) return '—';
      const pad = n => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    }

    function infoFromMetrics({ inputTokens = 0, cacheHitTokens = 0, outputTokens = 0, firstTokenMs = null, genMs = 0 }) {
      const input = Number(inputTokens) || 0;
      const hit = Number(cacheHitTokens) || 0;
      const output = Number(outputTokens) || 0;
      return {
        inputTokens: input,
        outputTokens: output,
        cacheHitTokens: hit,
        hitRate: input > 0 ? Math.round((hit / input) * 100) : null,
        firstTokenMs,
        speed: output > 0 && genMs > 0 ? output / (genMs / 1000) : null,
      };
    }

    function nodeInfo(target = block) {
      const stats = target?.stats || {};
      const inputHit = Number(stats.inputHit) || 0;
      const inputMiss = Number(stats.inputMiss) || 0;
      const firstSum = Math.max(0, Number(stats.firstTokenMsSum) || 0);
      const firstRounds = Number(stats.firstTokenRounds) || 0;
      const modelMs = Math.max(0, Number(stats.modelDurationMs) || 0);
      const outputMs = stats.outputDurationMs != null
        ? Math.max(0, Number(stats.outputDurationMs) || 0)
        : Math.max(0, modelMs - firstSum);
      const toolMs = Math.max(0, Number(stats.toolDurationMs) || 0);
      const componentsTotal = firstSum + outputMs + toolMs;
      const durationMs = componentsTotal > 0 ? componentsTotal : Math.max(0, Number(stats.durationMs) || 0);
      const genMs = outputMs || Math.max(0, modelMs - firstSum) || modelMs;
      return {
        ...infoFromMetrics({
          inputTokens: inputHit + inputMiss,
          cacheHitTokens: inputHit,
          outputTokens: Number(stats.outputTokens) || 0,
          firstTokenMs: firstRounds > 0 ? firstSum / firstRounds : null,
          genMs,
        }),
        inputHit,
        inputMiss,
        reasoningTokens: Number(stats.reasoningTokens) || 0,
        rounds: Number(stats.rounds) || 0,
        toolCalls: Number(stats.toolCalls) || 0,
        toolFailures: Number(stats.toolFailures) || 0,
        durationMs,
        modelDurationMs: modelMs,
        firstTokenTotalMs: firstSum,
        outputDurationMs: outputMs,
        toolDurationMs: toolMs,
      };
    }

    function callInfo(round) {
      const call = calls.find(item => Number(item.seq) === Number(round));
      if (!call) return null;
      const durationMs = Number(call.durationMs) || 0;
      const firstTokenMs = call.firstTokenMs == null ? null : Number(call.firstTokenMs);
      const genMs = Math.max(0, durationMs - (firstTokenMs || 0)) || durationMs;
      return infoFromMetrics({
        inputTokens: call.inputTokens,
        cacheHitTokens: call.cacheHitTokens,
        outputTokens: call.outputTokens,
        firstTokenMs,
        genMs,
      });
    }

    function infoForRound(round, target = block) {
      return callInfo(round) || nodeInfo(target);
    }

    function rowMetaHtml(info) {
      const data = info || {};
      const cells = [
        ['输入 token', data.inputTokens == null ? '—' : formatNumber(data.inputTokens)],
        ['输出 token', data.outputTokens == null ? '—' : formatNumber(data.outputTokens)],
        ['命中 token', data.cacheHitTokens == null ? '—' : formatNumber(data.cacheHitTokens)],
        ['命中率', data.hitRate == null ? '—' : `${data.hitRate}%`],
        ['首字延迟', data.firstTokenMs == null ? '—' : dom.formatDuration(data.firstTokenMs)],
        ['速度', formatSpeed(data.speed)],
      ];
      return `<div class="row-meta"><div class="row-meta-head"><span>本行信息</span></div><div class="row-meta-grid">${cells.map(([label, value]) => `<div class="row-meta-cell"><span class="row-meta-label">${esc(label)}</span><span class="row-meta-value">${esc(value)}</span></div>`).join('')}</div></div>`;
    }

    function nodeTabHtml(target) {
      const stats = target.stats || {};
      const info = nodeInfo(target);
      const allCalls = Array.isArray(calls) ? calls : [];
      const phaseCalls = phase => allCalls.filter(call => (call.phase || 'work') === phase).length;
      const rows = [
        ['节点 ID', target.id],
        ['父节点', target.parentBlockId || '—'],
        ['对话 ID', target.conversationId || '—'],
        ['类型 / 状态', `${target.kind || 'task'} · ${dom.statusLabel(target.status, target)}`],
        ['循环调用（工作）', `${Number(stats.rounds) || phaseCalls('work')} 轮`],
        ['创建时间', formatDateTime(target.createdAt)],
        ['开始时间', formatDateTime(target.startedAt)],
        ['结束时间', formatDateTime(target.endedAt)],
        ['耗时', formatTiming(info.durationMs, info.durationMs)],
        ['模型耗时', formatTiming(info.modelDurationMs, info.durationMs)],
        ['首字延迟合计', formatTiming(info.firstTokenTotalMs, info.durationMs)],
        ['模型输出文字耗时', formatTiming(info.outputDurationMs, info.durationMs)],
        ['Tool call time', formatTiming(info.toolDurationMs, info.durationMs)],
        ['模型轮次', String(info.rounds)],
        ['Tool calls', `${info.toolCalls} 次（失败 ${info.toolFailures}）`],
        ['输入 token', `${formatNumber(info.inputTokens)}（命中 ${formatNumber(info.inputHit)} / 未命中 ${formatNumber(info.inputMiss)}）`],
        ['输出 token', `${formatNumber(info.outputTokens)}（推理 ${formatNumber(info.reasoningTokens)}）`],
        ['命中 token', formatNumber(info.cacheHitTokens)],
        ['命中率', info.hitRate == null ? '—' : `${info.hitRate}%`],
        ['平均首字延迟', info.firstTokenMs == null ? '—' : dom.formatDuration(info.firstTokenMs)],
        ['平均速度', formatSpeed(info.speed)],
      ];
      const contextTokens = Number(stats.contextTokens) || 0;
      const contextPct = (contextTokens / 1000000) * 100;
      rows.push(['当前上下文 / 1M', `${formatNumber(contextTokens)}（${contextPct > 0 && contextPct < 10 ? contextPct.toFixed(1) : Math.round(contextPct)}%）`]);
      const meta = target.inputMeta || {};
      if (meta.title) rows.push(['节点标题', meta.title]);
      if (meta.worktreeId) rows.push(['Worktree', `${meta.worktreeId}${meta.worktreeBranch ? ` · ${meta.worktreeBranch}` : ''}`]);
      if (target.kind === 'task') {
        const state = target.summaryStatus === 'ready' ? 'ready' : target.summaryStatus === 'pending' ? 'generating' : target.summaryStatus === 'failed' ? 'failed' : '—';
        const tokenText = Number(target.summaryTokens) > 0 ? ` · ${formatNumber(target.summaryTokens)} tokens${target.summaryTokensEstimated ? ' (estimated)' : ''}` : '';
        rows.push(['Summary', `${state}${tokenText}${target.summaryModel ? ` · ${target.summaryModel}` : ''}`]);
        if (target.archivedAt) rows.push(['归档', `${formatDateTime(target.archivedAt)}${target.archiveGroupId ? ` · ${target.archiveGroupId}` : ''}`]);
      }
      return `<div class="node-info">${rows.map(([label, value]) => `<div class="node-info-row"><span class="node-info-label">${esc(label)}</span><span class="node-info-value">${esc(value)}</span></div>`).join('')}</div>`;
    }

    function skillDocHtml(skill, fallbackId) {
      const title = String(skill.name || skill.id || fallbackId || 'Skill');
      const content = Array.isArray(skill.content) ? skill.content.join('\n') : String(skill.content || '');
      return `<article class="skill-doc"><h2 class="skill-doc-title">${esc(title)}</h2><div class="skill-doc-body">${esc(content)}</div></article>`;
    }

    // Building markdown for every tab up front made opening large blocks slow.
    // Tab HTML is now created lazily the first time that tab is shown.
    function lazyTabHtml(tab, build) {
      let cached = '';
      let ready = false;
      Object.defineProperty(tab, 'html', {
        enumerable: true,
        configurable: true,
        get() {
          if (!ready) {
            cached = build();
            ready = true;
          }
          return cached;
        },
      });
      return tab;
    }

    function buildTabs(block, conv) {
      const out = [];
      const process = dom.processItemsForDisplay ? dom.processItemsForDisplay(block.process) : (Array.isArray(block.process) ? block.process : []);
      const overviewInfo = nodeInfo(block);
      out.push(lazyTabHtml({ key: 'node', label: 'NODE', info: overviewInfo }, () => nodeTabHtml(block)));

      // Own work summary of this Block (never inherited ancestor context).
      if (block.kind === 'task') {
        const summaryText = String(block.summary || '').trim();
        const summaryState = block.summaryStatus || (summaryText ? 'ready' : '');
        const tokens = Number(block.summaryTokens) || 0;
        const tokenNote = tokens ? ` (${formatNumber(tokens)}${block.summaryTokensEstimated ? '≈' : ''})` : '';
        const meta = [`Summary tokens: ${formatNumber(tokens)} (${block.summaryTokensEstimated ? 'estimated' : 'actual'})`];
        if (block.summaryModel) meta.push(`Model: ${block.summaryModel}`);
        if (block.summaryAgentId) meta.push(`Agent: ${block.summaryAgentId}`);
        if (block.summarySkillId) meta.push(`Skill: ${block.summarySkillId}${block.summarySkillVersion ? ` v${block.summarySkillVersion}` : ''}`);
        if (block.summaryGeneratedAt) meta.push(`Generated: ${formatDateTime(block.summaryGeneratedAt)}`);
        const buildSummary = () => {
          if (summaryText) {
            return `<div class="work-detail-meta">${esc(meta.join(' · '))}</div><div class="work-summary" style="margin-top:10px">${dom.rich(summaryText)}</div>`;
          }
          if (summaryState === 'pending') return '<div class="pane-empty">Generating summary…</div>';
          if (summaryState === 'failed') return `<div class="pane-text tool-error">Summary generation failed: ${esc(block.summaryError || 'unknown error')}</div><div class="pending-actions"><button class="subbtn primary" type="button" data-summary-retry>Retry summary</button></div>`;
          return '<div class="pane-empty">No summary</div>';
        };
        out.push(lazyTabHtml({ key: 'summary', label: `Summary${tokenNote}`, info: overviewInfo }, () => `<div class="pane-rich">${buildSummary()}</div>`));
      }

      // One prompt document = one row in the left rail: NODE first, then every
      // prompt part of this Block's system prompt (Agent prompts / Skills plus
      // chain compact Skills) rendered with this Block's actual runtime vars,
      // and only then input / work loop / result.
      const promptDocs = Array.isArray(promptPreview?.docs) ? promptPreview.docs : null;
      if (promptDocs && promptDocs.length) {
        promptDocs.forEach((doc, index) => {
          const name = String(doc.name || doc.id || '提示词');
          out.push(lazyTabHtml({
            key: `prompt:${doc.id || index}:${index}`,
            label: name,
            skill: true,
            info: overviewInfo,
          }, () => skillDocHtml({ name, content: doc.content || '' }, doc.id)));
        });
      } else {
        const workRefs = Array.isArray(block.skills) ? block.skills : [];
        workRefs.forEach((ref, index) => {
          const skill = resolveSkill(ref);
          const name = String(skill?.name || ref.id || 'Skill');
          out.push(lazyTabHtml({
            key: `skill:${ref.id}:${index}`,
            label: name,
            skill: true,
            info: overviewInfo,
          }, () => skillDocHtml(resolveSkill(ref), ref.id)));
        });
        if (block.kind === 'compact') {
          (Array.isArray(block.compactSkills) ? block.compactSkills : []).forEach((row, index) => {
            const name = String(row?.name || '压缩 Skill');
            out.push(lazyTabHtml({
              key: `compact-skill:${block.id}:${index}`,
              label: name,
              skill: true,
              info: overviewInfo,
            }, () => skillDocHtml({ name, content: row?.content || '' })));
          });
        }
      }
      const groupInputs = Array.isArray(block.inputMeta?.groupInputs)
        ? block.inputMeta.groupInputs.filter(item => item && String(item.text || '').trim())
        : [];
      if (groupInputs.length) {
        // One parallel result = one independent 输入 tab in the rail, in order.
        groupInputs.forEach((item, index) => {
          const number = String(item.index || index + 1);
          const title = String(item.title || item.blockId || '');
          out.push(lazyTabHtml({ key: `input:${index}`, label: `输入 ${number}`, info: overviewInfo }, () =>
            `<div class="pane-rich group-input-lines"><div class="group-input-line"><div class="group-input-line-head">输入 ${esc(number)}${title ? ` · ${esc(title)}` : ''}</div><div class="group-input-line-body">${dom.rich(String(item.text || ''))}</div></div></div>`));
        });
      } else if (String(block.input || '').trim()) {
        out.push(lazyTabHtml({ key: 'input', label: '输入', info: overviewInfo }, () => `<div class="pane-rich">${dom.rich(block.input)}</div>`));
      }

      const pendingBlock = block.status === 'waiting' && block.pending ? block : null;
      let pendingRendered = false;
      const resultPlain = block.status === 'done' ? String(block.result || '').trim() : '';

      function appendProcessTabs(items, options = {}) {
        const { keyPrefix = '', skipText = '' } = options;
        const list = Array.isArray(items) ? items : [];
        if (!list.length) return;
        const resultByCallId = new Map();
        for (const item of list) {
          if (item && item.kind === 'tool_result' && item.callId) resultByCallId.set(item.callId, item);
        }
        const renderedResults = new Set();
        for (let pi = 0; pi < list.length; pi += 1) {
          const item = list[pi];
          if (!item) continue;
          if (item.kind === 'thinking') {
            out.push(lazyTabHtml({ key: `${keyPrefix}thinking:${pi}`, label: '思考', streaming: !!item.streaming, info: infoForRound(item.round, block) }, () => (
              item.streaming
                ? `<div class="pane-text">${esc(item.text || '')}<span class="caret" aria-hidden="true"></span></div>`
                : `<div class="pane-text">${esc(item.text || '')}</div>`
            )));
          } else if (item.kind === 'feedback') {
            const text = String(item.text || '').trim();
            if (!text) continue;
            out.push(lazyTabHtml({ key: `${keyPrefix}feedback:${pi}`, label: '系统反馈', info: infoForRound(item.round, block) }, () => `<div class="pane-rich">${dom.rich(text)}</div>`));
          } else if (item.kind === 'text') {
            const text = String(item.text || '').trim();
            if (!text) continue;
            if (!keyPrefix && block.status === 'done' && text === resultPlain) continue;
            if (skipText && text === String(skipText).trim()) continue;
            out.push(lazyTabHtml({ key: `${keyPrefix}text:${pi}`, label: '自言自语', streaming: !!item.streaming, info: infoForRound(item.round, block) }, () => (
              item.streaming
                ? `<div class="pane-text">${esc(item.text || '')}<span class="caret" aria-hidden="true"></span></div>`
                : `<div class="pane-rich">${dom.rich(item.text || '')}</div>`
            )));
          } else if (item.kind === 'tool_call') {
            const name = String(item.name || 'tool');
            const args = item.arguments;
            const paired = item.callId ? resultByCallId.get(item.callId) : null;
            const duration = paired ? dom.formatDuration(Number(paired.durationMs) || 0) : '';
            if (paired && item.callId) renderedResults.add(item.callId);
            const pendingCallId = item.pendingCallId || item.callId;
            const pendingMatch = !!(pendingBlock && pendingBlock.pending?.toolCallId === pendingCallId);
            const primaryPending = item.virtualShellIndex === undefined || item.virtualShellIndex === 0;
            if (pendingMatch && primaryPending) pendingRendered = true;
            const pendingApproval = !!(pendingMatch && primaryPending && pendingBlock.pending.type === 'approval');
            out.push(lazyTabHtml({ key: `${keyPrefix}call:${item.callId || pi}`, label: name, duration, pendingApproval, info: infoForRound(item.round, block) }, () => {
              const argsText = typeof args === 'string' ? args : JSON.stringify(args ?? {}, null, 2);
              let resultHtml;
              if (paired) {
                if (paired.ok === false) resultHtml = plain(paired.error || paired.output || 'Failed', 'tool-error');
                else resultHtml = plain(paired.output || '—');
              } else if (pendingMatch) {
                if (pendingBlock.pending.type === 'approval') {
                  const timedOut = !!pendingBlock.pending.payload?.timeout;
                  resultHtml = primaryPending
                    ? `<div class="pending-actions"><button class="subbtn primary" type="button" data-pending-action="allow">${timedOut ? 'Keep waiting' : 'Allow'}</button><button class="subbtn danger" type="button" data-pending-action="deny">${timedOut ? 'Stop tool' : 'Deny'}</button></div>`
                    : plain('Waiting for approval');
                } else {
                  resultHtml = '<div class="pane-empty">Waiting for answer</div>';
                }
              } else {
                const waitingText = block.status === 'running' || block.status === 'queued' ? 'Running' : '—';
                resultHtml = plain(waitingText);
              }
              return `<section class="tool-section"><h3 class="tool-title">Arguments</h3>${plain(argsText)}</section><section class="tool-section"><h3 class="tool-title">Result</h3>${resultHtml}</section>`;
            }));
          } else if (item.kind === 'tool_result') {
            if (item.callId && renderedResults.has(item.callId)) continue;
            if (item.callId) renderedResults.add(item.callId);
            const callItem = item.callId ? list.find(p => p && p.kind === 'tool_call' && p.callId === item.callId) : null;
            const duration = dom.formatDuration(Number(item.durationMs) || 0);
            const label = String(item.name || 'tool');
            out.push(lazyTabHtml({ key: `${keyPrefix}result:${item.callId || pi}`, label, duration, info: infoForRound(callItem?.round, block) }, () =>
              `<section class="tool-section"><h3 class="tool-title">Result</h3>${item.ok === false ? plain(item.error || item.output || 'Failed', 'tool-error') : plain(item.output || '—')}</section>`));
          }
        }
      }

      // Work loop.
      const workStartIndex = out.length;
      appendProcessTabs(process);

      if (pendingBlock && !pendingRendered) {
        const isApproval = pendingBlock.pending?.type === 'approval';
        const timedOut = !!pendingBlock.pending?.payload?.timeout;
        out.push(lazyTabHtml({ key: `pending:${pendingBlock.pending?.id || 'pending'}`, label: timedOut ? 'Timed out' : (isApproval ? 'Approval' : 'Answer'), pendingApproval: isApproval, info: overviewInfo }, () => (
          isApproval
            ? `<section class="tool-section"><h3 class="tool-title">${timedOut ? 'Timed out' : 'Approval'}</h3><div class="pending-actions"><button class="subbtn primary" type="button" data-pending-action="allow">${timedOut ? 'Keep waiting' : 'Allow'}</button><button class="subbtn danger" type="button" data-pending-action="deny">${timedOut ? 'Stop tool' : 'Deny'}</button></div></section>`
            : '<div class="pane-empty">Waiting for answer</div>'
        )));
      }
      if (out.length > workStartIndex) out[workStartIndex].groupTitle = '工作 loop';

      // Work result comes after the work loop tabs.
      if (block.status === 'done' && block.result) {
        out.push(lazyTabHtml({ key: 'result', label: '结果', info: overviewInfo }, () => `<div class="pane-rich">${dom.rich(block.result)}</div>`));
      } else if (block.status === 'done' && block.inputMeta?.terminated) {
        out.push({ key: 'result', label: '结果', html: '<div class="pane-empty">已终止，输出为空</div>', info: overviewInfo });
      } else if (block.status === 'error') {
        out.push({ key: 'result', label: '结果', html: `<div class="pane-text tool-error">失败原因：${esc(dom.errorText(block.error))}</div>`, info: overviewInfo });
      } else if (block.status === 'cancelled') {
        out.push({ key: 'result', label: '结果', html: '<div class="pane-empty">已取消</div>', info: overviewInfo });
      }

      if (!out.length) {
        const stateText = { queued: '排队中', running: '运行中', waiting: '等待中', error: '失败', cancelled: '已取消', done: '—' }[block.status] || '—';
        out.push({ key: 'state', label: '状态', html: `<div class="pane-empty">${esc(stateText)}</div>`, info: overviewInfo });
      }
      return out;
    }

    function defaultKey(block, tabs) {
      const pendingTab = tabs.find(tab => tab.pendingApproval);
      if (pendingTab) return pendingTab.key;
      if (tabs.some(tab => tab.key === 'result')) return 'result';
      const streaming = [...tabs].reverse().find(tab => tab.streaming);
      if (streaming) return streaming.key;
      const firstInput = tabs.find(tab => tab.key === 'input' || String(tab.key).startsWith('input:'));
      if (firstInput) return firstInput.key;
      return tabs[0]?.key || '';
    }

    function bindPendingActions() {
      const retrySummaryBtn = subcontent.querySelector('[data-summary-retry]');
      retrySummaryBtn?.addEventListener('click', async () => {
        if (!block?.id) return;
        retrySummaryBtn.disabled = true;
        try {
          await api.retrySummary(block.id);
        } catch (_) {
          retrySummaryBtn.disabled = false;
        }
      });
      const actions = subcontent.querySelectorAll('[data-pending-action]');
      for (const btn of actions) {
        btn.addEventListener('click', async () => {
          if (pendingSubmitted || !block?.pending) return;
          const type = btn.dataset.pendingAction;
          if (type !== 'allow' && type !== 'deny') return;
          pendingSubmitted = true;
          actions.forEach(item => { item.disabled = true; });
          try {
            await api.resolveBlock(block.id, { pendingId: block.pending.id, decision: type });
          } catch (_) {
            pendingSubmitted = false;
            actions.forEach(item => { item.disabled = false; });
          }
        });
      }
    }

    function selectTab(key) {
      if (!key || key === activeKey) return;
      if (!tabs.some(tab => tab.key === key)) return;
      activeKey = key;
      renderRail();
      renderContent(true);
    }

    function renderRail() {
      const railScrollTop = subrail.scrollTop;
      // Streaming updates arrive many times per second. Rebuilding the rail DOM
      // each time destroys the hovered/clicked button mid-click, so only rebuild
      // when tab labels/order/durations change; active state is class-synced.
      const signature = tabs.map(tab => [tab.key, tab.label, tab.groupTitle || '', tab.duration || ''].join('\u0001')).join('\u0002');
      if (signature !== railSignature) {
        railSignature = signature;
        const tabsHtml = tabs.map((tab, index) => {
          const prev = tabs[index - 1];
          // Summary sits directly under NODE, above the first divider.
          const divider = index > 0 && !tab.groupTitle && tab.key !== 'summary' && (prev.key === 'node' || prev.key === 'summary' || (prev.skill && !tab.skill) || String(tab.key).startsWith('thinking:') || tab.divider === true);
          const group = tab.groupTitle ? `<div class="subtab-group-title">${esc(tab.groupTitle)}</div>` : '';
          return `${group}${divider ? '<div class="subtab-divider" role="separator"></div>' : ''}<button class="subtab${tab.skill ? ' is-skill' : ''}" type="button" data-key="${esc(tab.key)}" title="${esc(tab.label)}"><span class="subtab-label">${esc(tab.label)}</span>${tab.duration ? `<span class="subtab-time">${esc(tab.duration)}</span>` : ''}</button>`;
        }).join('');
        subrail.innerHTML = `<div class="subrail-tabs">${tabsHtml}</div>`;
      }
      subrail.querySelectorAll('.subtab[data-key]').forEach(btn => {
        const isActive = btn.dataset.key === activeKey;
        btn.classList.toggle('active', isActive);
        if (isActive) btn.setAttribute('aria-current', 'true');
        else btn.removeAttribute('aria-current');
      });
      // New output must never move the rail: keep the user's scroll position.
      subrail.scrollTop = railScrollTop;
    }

    function renderContent(resetScroll = false) {
      const scrollTop = subcontent.scrollTop;
      const tab = tabs.find(item => item.key === activeKey) || tabs[0];
      const key = tab ? tab.key : '';
      const heading = document.getElementById('subwin-heading');
      if (heading) heading.textContent = tab ? tab.label : '';
      const infoHtml = tab ? rowMetaHtml(tab.info) : '';
      const paneHtml = tab ? tab.html : '<div class="pane-empty">—</div>';
      const paneEl = subcontent.querySelector('.pane');
      const metaEl = subcontent.querySelector('.row-meta');
      if (renderedKey !== key || !paneEl || (tab && !metaEl && infoHtml)) {
        renderedKey = key;
        renderedInfo = infoHtml;
        renderedPane = paneHtml;
        subcontent.innerHTML = tab ? `${infoHtml}<div class="pane">${paneHtml}</div>` : '<div class="pane pane-empty">—</div>';
        pendingSubmitted = false;
        bindPendingActions();
        subcontent.scrollTop = resetScroll ? 0 : scrollTop;
        return;
      }
      // Same tab: patch only the changed region so streaming text refreshes
      // live while static tabs keep their DOM and selection untouched.
      if (renderedInfo !== infoHtml) {
        renderedInfo = infoHtml;
        if (metaEl) metaEl.outerHTML = infoHtml;
      }
      if (renderedPane !== paneHtml) {
        renderedPane = paneHtml;
        paneEl.innerHTML = paneHtml;
        pendingSubmitted = false;
        bindPendingActions();
        subcontent.scrollTop = resetScroll ? 0 : scrollTop;
      } else if (resetScroll) {
        subcontent.scrollTop = 0;
      }
    }

    function rebuild({ keepScroll = true } = {}) {
      if (!block) return;
      const prevPendingId = block.status === 'waiting' && block.pending?.type === 'approval' ? block.pending.id : '';
      tabs = buildTabs(block, conv);
      if (prevPendingId && prevPendingId !== lastPendingId) activeKey = defaultKey(block, tabs);
      else if (!tabs.some(tab => tab.key === activeKey)) activeKey = defaultKey(block, tabs);
      lastPendingId = prevPendingId;
      if (!activeKey) activeKey = tabs[0]?.key || '';
      renderRail();
      renderContent(!keepScroll);
      document.title = 'Block';
    }

    async function load() {
      let seeded = false;
      // Fast first paint from the main window's in-memory snapshot (IPC seed).
      // The HTTP refresh below then fills calls/chainStats/conversation.
      try {
        const seed = window.yah?.getWindowSeed ? await window.yah.getWindowSeed(`block:${blockId}`) : null;
        if (seed?.block) {
          block = seed.block;
          conv = seed.conversation || null;
          conversationId = block.conversationId || conversationId;
          projectId = conv?.projectId || projectId;
          calls = [];
          chainStats = null;
          promptPreview = null;
          activeKey = defaultKey(block, buildTabs(block, conv));
          rebuild({ keepScroll: false });
          seeded = true;
          signalWindowReady();
        }
      } catch (_) { seeded = false; }
      try {
        const detail = await api.getBlock(blockId);
        if (!detail?.block) {
          if (!seeded) { renderEmpty('—'); signalWindowReady(); }
          return;
        }
        block = detail.block;
        calls = Array.isArray(detail.calls) ? detail.calls : [];
        chainStats = detail.chainStats || null;
        promptPreview = detail.prompt || null;
        conversationId = block.conversationId || conversationId;
        const nextTabs = buildTabs(block, conv);
        if (!nextTabs.some(tab => tab.key === activeKey)) activeKey = defaultKey(block, nextTabs);
        rebuild({ keepScroll: seeded });
        signalWindowReady();
        // Conversation skill versions are only needed when rendered prompt docs
        // are unavailable; fetch them in the background instead of blocking open.
        const needsConv = !conv || (!promptPreview?.docs?.length && ((Array.isArray(block.skills) && block.skills.length) || block.kind === 'compact'));
        if (needsConv && block.conversationId) {
          api.getConversation(block.conversationId).then(convRes => {
            if (!convRes?.conversation || !block) return;
            conv = convRes.conversation;
            projectId = conv.projectId || projectId;
            const refreshedTabs = buildTabs(block, conv);
            if (!refreshedTabs.some(tab => tab.key === activeKey)) activeKey = defaultKey(block, refreshedTabs);
            rebuild({ keepScroll: true });
          }).catch(() => {});
        }
      } catch (_) {
        if (!seeded) { renderEmpty('—'); signalWindowReady(); }
      }
    }

    function scheduleDetailRefresh() {
      if (detailTimer) return;
      detailTimer = setTimeout(async () => {
        detailTimer = 0;
        try {
          const detail = await api.getBlock(blockId);
          if (!detail?.block) return;
          block = detail.block;
          calls = Array.isArray(detail.calls) ? detail.calls : calls;
          chainStats = detail.chainStats || chainStats;
          promptPreview = detail.prompt || promptPreview;
          rebuild({ keepScroll: true });
        } catch (_) { /* keep current view */ }
      }, 300);
    }

    api.subscribeEvents(event => {
      if (!block) return;
      if (event.type === 'block' && event.block?.id === blockId) {
        block = event.block;
        rebuild({ keepScroll: true });
        scheduleDetailRefresh();
      } else if (event.type === 'blocks.cancelled' && (event.blockIds || []).includes(blockId)) {
        load();
      } else if (event.type === 'blocks.deleted' && (event.blockIds || []).includes(blockId)) {
        block = null;
        conv = null;
        renderEmpty('已删除');
        document.title = 'Block';
      }
    });

    // Delegated rail listeners are attached once and never rebound when tabs
    // stream in: tab switching stays responsive even under rapid SSE updates.
    subrail.addEventListener('pointerdown', ev => {
      if (ev.button !== 0) return;
      const btn = ev.target.closest?.('.subtab[data-key]');
      if (!btn || !subrail.contains(btn)) return;
      selectTab(btn.dataset.key);
    });
    subrail.addEventListener('click', ev => {
      const btn = ev.target.closest?.('.subtab[data-key]');
      if (!btn || !subrail.contains(btn)) return;
      selectTab(btn.dataset.key);
    });

    load();
  }

  /* ================= Memory window ================= */
  function initMemoryWindow() {
    const projectId = params.get('projectId') || '';
    let memory = null;
    let project = null;
    let activeTab = 'goal';
    let scanning = false;
    const expanded = new Set();

    function tabDefs() {
      const items = Array.isArray(memory?.items) ? memory.items : [];
      const count = section => items.filter(item => item.section === section).length;
      return [
        { key: 'goal', label: '目标' },
        { key: 'doing', label: '进行中', count: count('doing'), dot: 'doing' },
        { key: 'blocked', label: '阻塞', count: count('blocked'), dot: 'blocked' },
        { key: 'todo', label: '待办', count: count('todo') },
        { key: 'done', label: '已完成', count: count('done'), dot: 'done' },
        { key: 'decisions', label: '决策', count: Array.isArray(memory?.decisions) ? memory.decisions.length : 0 },
        { key: 'structure', label: '项目结构', count: Number(memory?.structure?.topCount) || 0 },
      ];
    }

    function itemRows(section) {
      const items = (memory?.items || []).filter(item => item.section === section);
      if (!items.length) return '<div class="pane-empty">—</div>';
      const rows = items.map(item => {
        const tone = item.tagTone === 'warn' ? 'warn' : item.tagTone === 'decision' ? 'decision' : '';
        const cls = `mrow ${section}${item.blockId ? ' clickable' : ''}`;
        const attrs = item.blockId ? ` data-open-block="${esc(item.blockId)}" data-open-conversation="${esc(item.conversationId || '')}"` : '';
        return `<div class="${cls}"${attrs}>
          ${iconSvg(section)}
          <span class="mtext">${esc(item.text)}</span>
          ${item.tag ? `<span class="mtag ${tone}">${esc(item.tag)}</span>` : ''}
        </div>`;
      }).join('');
      return `<div class="mlist">${rows}</div>`;
    }

    function decisionRows() {
      const decisions = Array.isArray(memory?.decisions) ? memory.decisions : [];
      if (!decisions.length) return '<div class="pane-empty">—</div>';
      return `<div class="mlist">${decisions.map(item => {
        const cls = `mrow${item.blockId ? ' clickable' : ''}`;
        const attrs = item.blockId ? ` data-open-block="${esc(item.blockId)}" data-open-conversation="${esc(item.conversationId || '')}"` : '';
        return `<div class="${cls}"${attrs}>
          <span class="mdot"></span>
          <span class="mtext">${esc(item.text)}</span>
          ${item.tag ? `<span class="mtag decision">${esc(item.tag)}</span>` : ''}
        </div>`;
      }).join('')}</div>`;
    }

    function treeRows(nodes, prefix = '') {
      return (nodes || []).map((node, index) => {
        const key = `${prefix}${index}`;
        const isDir = node.type === 'dir';
        const children = Array.isArray(node.children) ? node.children : [];
        const hasChildren = isDir && children.length > 0;
        const open = hasChildren && expanded.has(key);
        const name = `${node.name}${isDir ? '/' : ''}`;
        const note = isDir && node.count != null ? `${node.count} 文件` : '';
        const rowClass = `tree-row ${hasChildren ? 'folder' : 'leaf'} ${isDir ? '' : 'file'}${open ? ' open' : ''}`;
        const row = `<div class="${rowClass}"${hasChildren ? ` data-tree-key="${key}"` : ''}>
          ${CARET_SVG}
          <span class="tree-ico">${isDir ? FOLDER_SVG : FILE_SVG}</span>
          <span class="tree-name">${esc(name)}</span>
          <span class="tree-note">${esc(note)}</span>
        </div>`;
        if (!hasChildren) return row;
        return `${row}<div class="tree-children">${treeRows(children, `${key}.`)}</div>`;
      }).join('');
    }

    function structurePane() {
      const structure = memory?.structure || { root: project?.name || '', path: '', topCount: 0, nodes: [] };
      const keyInfo = Array.isArray(memory?.keyInfo) ? memory.keyInfo : [];
      const nodes = Array.isArray(structure.nodes) ? structure.nodes : [];
      const rootName = structure.root || project?.name || '';
      const tree = `<div class="tree">
        <div class="tree-row root leaf"><span class="tree-caret"></span><span class="tree-ico">${FOLDER_SVG}</span><span class="tree-name">${esc(rootName)}/</span><span class="tree-note">${esc(String(structure.topCount || nodes.length || 0))} 项</span></div>
        ${treeRows(nodes)}
      </div>`;
      return `<div class="pane">
        <div class="struct-bar"><button class="subbtn" id="scanBtn" type="button"${scanning ? ' disabled' : ''}>${REFRESH_SVG}<span>${scanning ? '扫描中' : '重新扫描'}</span></button></div>
        ${tree}
        ${keyInfo.length ? `<div class="struct-foot"><span class="struct-foot-label">关键信息</span>${keyInfo.map(value => `<span class="code" title="${esc(value)}">${esc(value)}</span>`).join('')}</div>` : ''}
      </div>`;
    }

    function contentFor(tabKey) {
      if (tabKey === 'goal') {
        if (!memory?.goal) return '<div class="pane pane-empty">—</div>';
        return `<div class="pane goal-pane">${memory.goalSource ? `<div><span class="goal-source">${esc(memory.goalSource)}</span></div>` : ''}<div class="goal-text">${esc(memory.goal)}</div></div>`;
      }
      if (tabKey === 'decisions') return `<div class="pane">${decisionRows()}</div>`;
      if (tabKey === 'structure') return structurePane();
      return `<div class="pane">${itemRows(tabKey)}</div>`;
    }

    function renderRail() {
      const railScrollTop = subrail.scrollTop;
      const title = `<div class="subrail-title"><span class="subrail-dot"></span><span>短期记忆</span><span class="subrail-ver">v${esc(String(memory?.version || 0))}</span></div>`;
      const tabs = tabDefs().map(tab => `<button class="subtab${tab.key === activeTab ? ' active' : ''}" type="button" data-key="${esc(tab.key)}" title="${esc(tab.label)}">${tab.dot ? `<span class="subtab-dot ${tab.dot}"></span>` : ''}<span class="subtab-label">${esc(tab.label)}</span>${tab.count !== undefined ? `<span class="subtab-count">${esc(String(tab.count))}</span>` : ''}</button>`).join('');
      subrail.innerHTML = `${title}<div class="subrail-tabs">${tabs}</div>`;
      subrail.querySelectorAll('.subtab').forEach(btn => {
        btn.addEventListener('click', () => {
          if (activeTab === btn.dataset.key) return;
          activeTab = btn.dataset.key;
          renderRail();
          renderContent(true);
        });
      });
      subrail.scrollTop = railScrollTop;
    }

    function bindTree() {
      subcontent.querySelectorAll('.tree-row.folder[data-tree-key]').forEach(row => {
        row.addEventListener('click', () => {
          const key = row.dataset.treeKey;
          if (expanded.has(key)) expanded.delete(key); else expanded.add(key);
          renderContent(false);
        });
      });
    }

    function bindScan() {
      const btn = subcontent.querySelector('#scanBtn');
      if (!btn) return;
      btn.addEventListener('click', async () => {
        if (scanning) return;
        scanning = true;
        renderContent(false);
        try {
          const res = await api.rescanMemory(projectId);
          memory = res.memory || memory;
        } catch (_) { /* keep current view */ }
        scanning = false;
        renderRail();
        renderContent(false);
      });
    }

    function bindRows() {
      subcontent.querySelectorAll('[data-open-block]').forEach(row => {
        row.addEventListener('click', () => {
          openBlockWindow(row.dataset.openBlock, row.dataset.openConversation || '', projectId);
        });
      });
    }

    function renderContent(resetScroll = false) {
      const scrollTop = subcontent.scrollTop;
      subcontent.innerHTML = contentFor(activeTab);
      bindTree();
      bindScan();
      bindRows();
      subcontent.scrollTop = resetScroll ? 0 : scrollTop;
    }

    function render(resetScroll = false) {
      const defs = tabDefs();
      if (!defs.some(tab => tab.key === activeTab)) activeTab = 'goal';
      renderRail();
      renderContent(resetScroll);
    }

    async function load() {
      try {
        const [memRes, projRes] = await Promise.all([api.getMemory(projectId), api.listProjects()]);
        memory = memRes.memory || null;
        project = (projRes.projects || []).find(item => item.id === projectId) || null;
        render(true);
        signalWindowReady();
      } catch (_) {
        renderEmpty('—');
        signalWindowReady();
      }
    }

    api.subscribeEvents(event => {
      if (event.type === 'memory' && event.projectId === projectId) {
        memory = event.memory || null;
        render(false);
      } else if (event.type === 'projects' && projectId) {
        const matched = (event.projects || []).find(item => item.id === projectId);
        if (matched) { project = matched; if (activeTab === 'structure') render(false); }
      }
    });

    load();
  }

  /* ================= Work memory / Block retrieval window ================= */
  // Replaces the old project long-term memory window. Lists work_index rows,
  // offers a manual query box that simulates the LLM work_search tool, and
  // shows work_get result / paginated process (+ archive / restore).
  function initWorkMemoryWindow() {
    const projectId = params.get('projectId') || '';
    if (!projectId) { renderEmpty('—'); signalWindowReady(); return; }
    let readySignaled = false;
    const markReady = () => { if (!readySignaled) { readySignaled = true; signalWindowReady(); } };
    let items = [];
    let searchResults = [];
    let searching = false;
    let query = '';
    let scope = 'project';
    let includeArchived = true;
    let activeId = '';
    let detail = null;
    let detailMode = 'summary';
    let detailLoading = false;
    let detailError = '';
    let notice = '';
    // LLM ask debug state (prompt -> questions -> input -> output).
    let askPromptDefault = '';
    let askPrompt = '';
    let askQuestions = '';
    let askTrace = null;
    let askRunning = false;

    subcontent.innerHTML = `<div class="work-window">
      <form class="work-search" id="work-search-form">
        <input class="work-search-input" id="work-search-input" type="text" placeholder="输入检索内容，模拟 LLM 的 work_search …" autocomplete="off" />
        <select class="work-search-select" id="work-search-scope" title="检索范围">
          <option value="project">当前项目</option>
          <option value="all">所有项目</option>
        </select>
        <label class="work-search-check"><input type="checkbox" id="work-search-archived" checked /> 包含归档</label>
        <button class="subbtn primary" type="submit" id="work-search-submit">检索</button>
        <button class="subbtn" type="button" id="work-search-clear">清空</button>
      </form>
      <div class="work-notice" id="work-notice"></div>
      <div class="work-content" id="work-content"></div>
    </div>`;
    const formEl = document.getElementById('work-search-form');
    const inputEl = document.getElementById('work-search-input');
    const scopeEl = document.getElementById('work-search-scope');
    const archivedEl = document.getElementById('work-search-archived');
    const noticeEl = document.getElementById('work-notice');
    const contentEl = document.getElementById('work-content');

    function fmtTime(ts) {
      const n = Number(ts);
      if (!n) return '—';
      const d = new Date(n);
      if (Number.isNaN(d.getTime())) return '—';
      const pad = v => String(v).padStart(2, '0');
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }

    function listItems() { return searching ? searchResults : items; }
    function activeItem() { return listItems().find(item => item.blockId === activeId) || null; }

    function setNotice(text) {
      notice = text || '';
      noticeEl.textContent = notice;
      noticeEl.style.display = notice ? 'block' : 'none';
    }

    function metaLine(item) {
      const parts = [];
      const status = item.status === 'done' ? '完成' : item.status === 'error' ? '失败' : item.status === 'cancelled' ? '取消' : (item.status || '—');
      parts.push(status);
      if (item.archived) parts.push('已归档');
      if (item.summaryTokens) parts.push(`摘要 ${item.summaryTokens}${item.summaryTokensEstimated ? '≈' : ''} tokens`);
      else if (item.summaryStatus === 'pending') parts.push('摘要生成中');
      else if (item.summaryStatus === 'failed') parts.push('摘要失败');
      else parts.push('无摘要');
      if (item.branch) parts.push(item.branch);
      if (item.score != null) parts.push(`分数 ${item.score}`);
      parts.push(`${item.refCount || 0} 次引用`);
      return parts.join(' · ');
    }

    function renderRail() {
      const railScrollTop = subrail.scrollTop;
      const list = listItems();
      const title = `<div class="subrail-title"><span class="subrail-dot"></span><span>${searching ? '检索候选' : '工作记忆'}</span><span class="subrail-ver">${esc(String(list.length))} 条</span></div>`;
      const tabs = list.map(item => {
        const label = item.title || item.blockId;
        return `<button class="subtab${item.blockId === activeId ? ' active' : ''}" type="button" data-work-select="${esc(item.blockId)}" title="${esc(label)}">
          <span class="subtab-dot ${item.status === 'done' ? 'done' : (item.status === 'error' ? 'blocked' : 'doing')}"></span>
          <span class="subtab-label">${esc(label)}</span>
          ${item.score != null ? `<span class="subtab-time">${esc(String(item.score))}</span>` : ''}
        </button>`;
      }).join('');
      subrail.innerHTML = `${title}${tabs ? `<div class="subrail-tabs">${tabs}</div>` : '<div class="work-rail-empty">暂无工作记录</div>'}`;
      subrail.querySelectorAll('[data-work-select]').forEach(btn => {
        btn.addEventListener('click', () => selectItem(btn.dataset.workSelect));
      });
      subrail.scrollTop = railScrollTop;
    }

    function askMeta(trace) {
      const parts = [];
      if (trace.model) parts.push(`模型：${trace.model}`);
      if (trace.usage) {
        parts.push(`输入 ${Number(trace.usage.inputTokens) || 0} tokens`);
        parts.push(`输出 ${Number(trace.usage.outputTokens) || 0} tokens`);
      }
      parts.push(`耗时 ${Number(trace.durationMs) || 0}ms`);
      if (trace.customPrompt) parts.push('自定义提示词');
      return parts.join(' · ');
    }

    function renderAskHtml() {
      const disabled = askRunning ? ' disabled' : '';
      const promptValue = askPrompt || askPromptDefault;
      const trace = askTrace;
      const traceHtml = trace ? `
        <section class="work-section">
          <h3 class="work-section-title">1 · 提示词（System Prompt）</h3>
          <pre class="pane-code work-code">${esc(trace.systemPrompt || '')}</pre>
        </section>
        <section class="work-section">
          <h3 class="work-section-title">2 · 问题（${(trace.questions || []).length} 个）</h3>
          <pre class="pane-code work-code">${esc((trace.questions || []).map((question, index) => `${index + 1}. ${question}`).join('\n'))}</pre>
        </section>
        <section class="work-section">
          <h3 class="work-section-title">3 · 输入（完整 user 内容）</h3>
          <pre class="pane-code work-code">${esc(trace.input || '')}</pre>
        </section>
        <section class="work-section">
          <h3 class="work-section-title">4 · 输出（LLM 回复，直接作为工具返回）</h3>
          ${trace.error ? `<div class="pane-text tool-error">${esc(trace.error)}</div>` : `<div class="work-summary">${dom.rich(trace.output || '（空）')}</div>`}
          <div class="work-detail-meta" style="margin-top:8px">${esc(askMeta(trace))}</div>
        </section>` : '';
      return `<section class="work-section">
        <h3 class="work-section-title">LLM 调试：可自行修改提示词与问题</h3>
        <label class="work-ask-label" for="work-ask-prompt">提示词（System Prompt）</label>
        <textarea class="work-ask-textarea" id="work-ask-prompt" rows="7" placeholder="输入自定义提示词…"${disabled}>${esc(promptValue)}</textarea>
        <div class="work-ask-row">
          <span class="work-ask-hint">默认使用内置的工作记忆总结提示词，可修改后重新运行。</span>
          <button class="subbtn" type="button" data-work-action="reset-prompt"${disabled}>恢复默认提示词</button>
        </div>
        <label class="work-ask-label" for="work-ask-questions">问题（一行一个，按顺序回答）</label>
        <textarea class="work-ask-textarea" id="work-ask-questions" rows="5" placeholder="例如：这个 Block 改了哪些文件？&#10;验证命令是什么，结果如何？"${disabled}>${esc(askQuestions)}</textarea>
        <div class="work-ask-row">
          <button class="subbtn primary" type="button" data-work-action="run-ask"${disabled}>${askRunning ? 'LLM 调用中…' : '运行 LLM 总结'}</button>
          <span class="work-ask-hint">会把这个 Block 的完整内容 + 上述问题 + 提示词发送给模型，输出直接作为 work_get(ask) 的返回。</span>
        </div>
      </section>${traceHtml}`;
    }

    function renderDetailHtml() {
      const item = activeItem();
      if (!item && !detail && detailMode !== 'ask') return '<div class="pane pane-empty">选择左侧的 Block，或在上方输入检索内容模拟 work_search。</div>';
      const info = detail?.info || item || {};
      const blockId = info.blockId || item?.blockId || activeId;
      const metaParts = metaLine(item || info);
      const tabs = `<div class="work-detail-tabs">
        <button class="subbtn${detailMode === 'summary' ? ' primary' : ''}" type="button" data-work-action="summary">摘要</button>
        <button class="subbtn${detailMode === 'result' ? ' primary' : ''}" type="button" data-work-action="result">完整回复</button>
        <button class="subbtn${detailMode === 'ask' ? ' primary' : ''}" type="button" data-work-action="ask">提问总结 (LLM)</button>
        <button class="subbtn${detailMode === 'process' ? ' primary' : ''}" type="button" data-work-action="process">过程</button>
        ${item && !item.archived ? '<button class="subbtn" type="button" data-work-action="archive">归档此 Block</button><button class="subbtn" type="button" data-work-action="archive-chain">归档祖先链</button>' : ''}
        ${item && item.archived ? '<button class="subbtn primary" type="button" data-work-action="restore">恢复归档</button>' : ''}
      </div>`;
      const body = (() => {
        if (detailMode === 'ask') return renderAskHtml();
        if (detailLoading) return '<div class="pane-empty">读取中…</div>';
        if (detailError) return `<div class="pane-text tool-error">${esc(detailError)}</div>`;
        if (!detail || detail.mode !== detailMode) return '';
        if (detailMode === 'process') {
          const pageInfo = `第 ${detail.cursor}–${detail.cursor + detail.content.length} / ${detail.totalChars} 字符`;
          return `<section class="work-section">
            <h3 class="work-section-title">完整本地过程（分页） <span class="work-page-info">${esc(pageInfo)}</span></h3>
            <pre class="pane-code work-code">${esc(detail.content || '（空）')}</pre>
            ${detail.nextCursor != null ? `<button class="subbtn" type="button" data-work-action="more">加载下一页（cursor=${detail.nextCursor}）</button>` : ''}
          </section>`;
        }
        const label = detailMode === 'summary' ? '一句话总结（work_get summary）' : '完整回复内容（work_get result）';
        return `<section class="work-section">
          <h3 class="work-section-title">${esc(label)} <span class="work-page-info">${esc((detail.content || '').length)} 字符</span></h3>
          <div class="work-summary">${dom.rich(detail.content || '（空）')}</div>
        </section>`;
      })();
      return `<div class="pane work-detail">
        <h2 class="work-detail-title">${esc(item?.title || info.title || blockId)}</h2>
        <div class="work-detail-meta">${esc(metaParts)} · ${esc(fmtTime(info.updatedAt || info.createdAt))}</div>
        <div class="work-detail-id">blockId: <code>${esc(blockId)}</code>${info.branch ? ` · 分支 ${esc(info.branch)}` : ''}${info.archived ? ' · 已归档' : ''}</div>
        ${tabs}
        ${body}
      </div>`;
    }

    function render() {
      if (activeId && !listItems().some(item => item.blockId === activeId)) activeId = '';
      if (!activeId && listItems().length) activeId = listItems()[0].blockId;
      renderRail();
      contentEl.innerHTML = renderDetailHtml();
    }

    function collectAskDraft() {
      const promptEl = contentEl.querySelector('#work-ask-prompt');
      if (promptEl) askPrompt = promptEl.value;
      const questionsEl = contentEl.querySelector('#work-ask-questions');
      if (questionsEl) askQuestions = questionsEl.value;
    }

    async function loadDetail(blockId, mode = 'summary', reset = true) {
      if (!blockId) return;
      detailMode = mode;
      if (mode === 'ask') {
        detail = null;
        detailLoading = false;
        detailError = '';
        if (!askPrompt) askPrompt = askPromptDefault;
        render();
        return;
      }
      if (reset) detail = null;
      detailLoading = true;
      detailError = '';
      render();
      try {
        const res = await api.getWork(blockId, mode, 0);
        if (activeId !== blockId) return;
        detail = {
          info: res,
          mode: res.mode,
          content: res.content || '',
          cursor: Number(res.cursor) || 0,
          nextCursor: res.nextCursor,
          totalChars: Number(res.totalChars) || 0,
        };
      } catch (error) {
        if (activeId === blockId) detailError = String(error?.message || error || '读取失败');
      } finally {
        if (activeId === blockId) {
          detailLoading = false;
          render();
        }
      }
    }

    async function runAsk() {
      if (askRunning || !activeId) return;
      collectAskDraft();
      if (!String(askQuestions || '').trim()) {
        setNotice('请先在「提问总结」里填写至少一个问题（一行一个）');
        return;
      }
      setNotice('');
      askRunning = true;
      askTrace = null;
      const blockId = activeId;
      const prompt = askPrompt || askPromptDefault;
      const questions = askQuestions;
      render();
      try {
        const trace = await api.askWork({ blockId, prompt, questions });
        if (activeId !== blockId || detailMode !== 'ask') return;
        askTrace = trace;
      } catch (error) {
        if (activeId !== blockId || detailMode !== 'ask') return;
        askTrace = {
          ok: false,
          blockId,
          systemPrompt: prompt,
          questions: String(questions || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean),
          input: '',
          output: '',
          error: String(error?.message || error || 'LLM 调用失败'),
          durationMs: 0,
        };
      } finally {
        askRunning = false;
        if (activeId === blockId && detailMode === 'ask') render();
      }
    }

    async function loadMore() {
      if (!detail || detail.nextCursor == null || detailLoading) return;
      const blockId = activeId;
      const info = detail.info || {};
      detailLoading = true;
      render();
      try {
        const res = await api.getWork(blockId, detail.mode, detail.nextCursor);
        if (activeId !== blockId || !detail) return;
        detail.content += res.content || '';
        detail.cursor = Number(res.cursor) || detail.cursor;
        detail.nextCursor = res.nextCursor;
        detail.totalChars = Number(res.totalChars) || detail.totalChars;
        detail.info = { ...info, ...res };
      } catch (error) {
        detailError = String(error?.message || error || '读取失败');
      } finally {
        detailLoading = false;
        render();
      }
    }

    function selectItem(blockId) {
      if (!blockId || blockId === activeId) return;
      activeId = blockId;
      detail = null;
      detailError = '';
      detailMode = 'summary';
      askTrace = null;
      askQuestions = '';
      render();
      loadDetail(blockId, 'summary');
    }

    async function loadList(keepDetail = true) {
      try {
        const res = await api.getWorkIndex(projectId, true);
        items = Array.isArray(res.items) ? res.items : [];
        if (searchResults.length) {
          const byId = new Map(items.map(item => [item.blockId, item]));
          searchResults = searchResults.map(item => byId.get(item.blockId) || item);
        }
        document.title = '工作检索与记忆';
        if (!keepDetail) { detail = null; detailError = ''; detailMode = 'summary'; }
        if (!activeId && listItems().length) activeId = listItems()[0].blockId;
        render();
        markReady();
        if (activeId && !detail && !detailLoading && detailMode !== 'ask') loadDetail(activeId, detailMode || 'summary');
      } catch (_) {
        if (!items.length) renderEmpty('—');
        markReady();
      }
    }

    contentEl.addEventListener('input', ev => {
      if (ev.target?.id === 'work-ask-prompt') askPrompt = ev.target.value;
      else if (ev.target?.id === 'work-ask-questions') askQuestions = ev.target.value;
    });

    contentEl.addEventListener('click', async ev => {
      const btn = ev.target.closest?.('[data-work-action]');
      if (!btn) return;
      const action = btn.dataset.workAction;
      if (action === 'summary' || action === 'result' || action === 'ask' || action === 'process') {
        if (activeId) loadDetail(activeId, action);
        return;
      }
      if (action === 'more') { loadMore(); return; }
      if (action === 'reset-prompt') {
        collectAskDraft();
        askPrompt = askPromptDefault;
        render();
        return;
      }
      if (action === 'run-ask') { runAsk(); return; }
      if (!activeId) return;
      btn.disabled = true;
      try {
        if (action === 'archive' || action === 'archive-chain') {
          const arcScope = action === 'archive-chain' ? 'chain' : 'block';
          await api.archiveBlock(activeId, { scope: arcScope });
          setNotice(arcScope === 'chain' ? '已归档该 Block 及其任务祖先链（画布隐藏，索引保留）' : '已归档该 Block（画布隐藏，索引保留）');
          await loadList(true);
        } else if (action === 'restore') {
          await api.restoreBlock(activeId, {});
          setNotice('已恢复归档，Block 重新显示在画布上');
          await loadList(true);
        }
      } catch (error) {
        setNotice(`操作失败：${error?.message || error}`);
      } finally {
        btn.disabled = false;
      }
    });

    formEl.addEventListener('submit', async ev => {
      ev.preventDefault();
      const nextQuery = String(inputEl.value || '').trim();
      scope = scopeEl.value === 'all' ? 'all' : 'project';
      includeArchived = !!archivedEl.checked;
      if (!nextQuery) {
        query = '';
        searching = false;
        searchResults = [];
        setNotice('');
        detail = null;
        detailMode = 'summary';
        askTrace = null;
        askQuestions = '';
        activeId = items[0]?.blockId || '';
        render();
        if (activeId) loadDetail(activeId, 'summary');
        return;
      }
      query = nextQuery;
      setNotice('work_search 检索中…');
      try {
        const res = await api.searchWork(projectId, { query, scope, limit: 10, includeArchived });
        searchResults = Array.isArray(res.results) ? res.results : [];
        searching = true;
        activeId = searchResults[0]?.blockId || '';
        detail = null;
        detailError = '';
        detailMode = 'summary';
        askTrace = null;
        askQuestions = '';
        setNotice(`work_search("${query}", scope=${scope}, include_archived=${includeArchived}) 返回 ${searchResults.length} 个候选`);
        render();
        if (activeId) loadDetail(activeId, 'summary');
      } catch (error) {
        searching = true;
        searchResults = [];
        activeId = '';
        setNotice(`检索失败：${error?.message || error}`);
        render();
      }
    });

    document.getElementById('work-search-clear')?.addEventListener('click', () => {
      inputEl.value = '';
      query = '';
      searching = false;
      searchResults = [];
      setNotice('');
      detail = null;
      detailError = '';
      detailMode = 'summary';
      askTrace = null;
      askQuestions = '';
      activeId = items[0]?.blockId || '';
      render();
      if (activeId) loadDetail(activeId, 'summary');
    });

    api.subscribeEvents(event => {
      if ((event.type === 'work-index' && event.projectId === projectId) || event.type === 'blocks.deleted' || event.type === 'blocks.archived') {
        loadList(true);
      } else if (event.type === 'block' && event.block && event.block.id === activeId) {
        const patch = list => list.map(item => item.blockId === event.block.id
          ? { ...item, status: event.block.status || item.status, archived: !!event.block.archivedAt, summary: event.block.summary || item.summary, summaryStatus: event.block.summaryStatus || item.summaryStatus, summaryTokens: event.block.summaryTokens || item.summaryTokens, summaryTokensEstimated: !!event.block.summaryTokensEstimated }
          : item);
        items = patch(items);
        searchResults = patch(searchResults);
        render();
      }
    });

    api.getWorkAskDefault().then(res => {
      askPromptDefault = String(res?.prompt || '');
      if (!askPrompt) askPrompt = askPromptDefault;
      if (detailMode === 'ask') render();
    }).catch(() => {});

    loadList(false);
  }

  /* ================= Agent memory window ================= */
  /* ================= Final report window ================= */
  function initReportWindow() {
    const blockId = String(params.get('blockId') || '').trim();
    document.title = '最终结果';
    if (!blockId) { renderEmpty('—'); signalWindowReady(); return; }
    let lastRendered = null;

    function paintReport(block) {
      const result = String(block?.result || '').trim();
      if (result === lastRendered && result !== '') return;
      lastRendered = result;
      subcontent.innerHTML = `<div class="report-pane">${result
        ? `<div class="pane-rich report-rich">${dom.rich(result)}</div>`
        : '<div class="pane-empty">暂无最终结果</div>'}</div>`;
    }

    (async () => {
      let seeded = false;
      try {
        const seed = window.yah?.getWindowSeed ? await window.yah.getWindowSeed(`report:${blockId}`) : null;
        const text = String(seed?.block?.result || '').trim();
        if (text) { paintReport(seed.block); seeded = true; }
      } catch (_) { seeded = false; }
      if (!seeded) {
        try {
          const res = await api.getBlock(blockId);
          paintReport(res?.block);
        } catch (_) { renderEmpty('—'); }
      }
      signalWindowReady();
    })();
    api.subscribeEvents(event => {
      if (event.type === 'block' && event.block?.id === blockId) paintReport(event.block);
    });
  }

  /* ================= Project env window ================= */
  function initEnvWindow() {
    const projectId = params.get('projectId') || '';
    if (!projectId) { renderEmpty('—'); signalWindowReady(); return; }
    const TRASH = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6M14 11v6"/></svg>';
    const PLUS = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';
    let project = null;
    let rows = [];
    let editing = null;
    let armedIndex = -1;
    let armedTimer = 0;
    let errorTimer = 0;
    let saving = false;
    let saveAgain = false;
    let listEl = null;
    let errorEl = null;

    function normalizeRows(env) {
      return (Array.isArray(env) ? env : []).map(item => ({
        key: String(item?.key || ''),
        value: String(item?.value ?? ''),
      }));
    }

    function setError(message = '') {
      clearTimeout(errorTimer);
      if (errorEl) errorEl.textContent = message;
      if (message) {
        errorTimer = setTimeout(() => {
          if (errorEl) errorEl.textContent = '';
        }, 3000);
      }
    }

    function cancelEdit() {
      if (!editing) return;
      if (editing.isNew) rows.splice(editing.index, 1);
      editing = null;
      setError('');
      renderRows();
    }

    function cellMarkup(index, field, value) {
      const isEditing = editing && editing.index === index && editing.field === field;
      if (isEditing) {
        return `<input class="env-input env-${field === 'key' ? 'key' : 'val'}" data-edit-field="${field}" type="text" placeholder="${field === 'key' ? 'KEY' : '值'}" spellcheck="false" autocomplete="off" value="${esc(value ?? '')}">`;
      }
      const text = field === 'key' ? esc(value || '') : (value ? esc(value) : '<span class="env-empty">—</span>');
      return `<div class="env-cell env-${field === 'key' ? 'key-cell' : 'val-cell'}" data-env-edit="${field}" title="双击编辑">${text}</div>`;
    }

    function renderRows() {
      if (!listEl) return;
      listEl.innerHTML = rows.length
        ? rows.map((item, index) => `<div class="env-row${armedIndex === index ? ' armed' : ''}" data-index="${index}">
            ${cellMarkup(index, 'key', item.key)}
            ${cellMarkup(index, 'value', item.value)}
            <button class="env-del${armedIndex === index ? ' armed' : ''}" type="button" data-env-del="${index}" title="${armedIndex === index ? '再点一次删除' : '删除'}" aria-label="删除">${TRASH}</button>
          </div>`).join('')
        : '<div class="pane-empty">—</div>';

      listEl.querySelectorAll('[data-env-edit]').forEach(cell => {
        const row = cell.closest('.env-row');
        if (!row) return;
        const index = Number(row.dataset.index);
        const field = cell.dataset.envEdit;
        cell.addEventListener('dblclick', () => {
          if (editing) return;
          armedIndex = -1;
          clearTimeout(armedTimer);
          editing = { index, field };
          renderRows();
        });
      });

      listEl.querySelectorAll('.env-input').forEach(input => {
        const row = input.closest('.env-row');
        if (!row) return;
        const index = Number(row.dataset.index);
        const field = input.dataset.editField;
        requestAnimationFrame(() => {
          input.focus();
          const end = input.value.length;
          try { input.setSelectionRange(end, end); } catch (_) {}
        });
        input.addEventListener('keydown', ev => {
          if (ev.isComposing) return;
          if (ev.key === 'Enter') {
            ev.preventDefault();
            commitEdit(index, field, input.value);
          } else if (ev.key === 'Escape') {
            ev.preventDefault();
            cancelEdit();
          }
        });
        input.addEventListener('blur', () => {
          if (editing && editing.index === index && editing.field === field) {
            commitEdit(index, field, input.value);
          }
        });
      });

      listEl.querySelectorAll('[data-env-del]').forEach(btn => {
        btn.addEventListener('click', () => {
          const index = Number(btn.dataset.envDel);
          if (armedIndex === index) {
            clearTimeout(armedTimer);
            armedIndex = -1;
            rows.splice(index, 1);
            editing = null;
            setError('');
            renderRows();
            persist();
            return;
          }
          armedIndex = index;
          clearTimeout(armedTimer);
          armedTimer = setTimeout(() => {
            armedIndex = -1;
            renderRows();
          }, 2500);
          renderRows();
        });
      });
    }

    function commitEdit(index, field, rawValue) {
      if (!editing || editing.index !== index || editing.field !== field) return;
      const isNew = editing.isNew === true;
      const value = String(rawValue ?? '').trim();
      if (field === 'key') {
        if (!value) {
          if (isNew) { rows.splice(index, 1); editing = null; renderRows(); return; }
          setError('变量名不能为空');
          editing = null;
          renderRows();
          return;
        }
        if (!/^[A-Za-z0-9_.-]{1,64}$/.test(value)) {
          setError('变量名仅限字母、数字、_ . -');
          editing = null;
          renderRows();
          return;
        }
        if (rows.some((item, i) => i !== index && String(item.key || '').trim() === value)) {
          setError('变量名重复');
          editing = null;
          renderRows();
          return;
        }
        rows[index] = { ...rows[index], key: value };
      } else {
        rows[index] = { ...rows[index], value };
      }
      editing = null;
      setError('');
      renderRows();
      persist();
    }

    async function persist() {
      if (saving) { saveAgain = true; return; }
      saving = true;
      try {
        const seen = new Set();
        const env = [];
        for (const item of rows) {
          const key = String(item?.key || '').trim();
          const value = String(item?.value ?? '').trim();
          if (!key && !value) continue;
          if (!key) { setError('变量名不能为空'); return; }
          if (!/^[A-Za-z0-9_.-]{1,64}$/.test(key)) { setError('变量名仅限字母、数字、_ . -'); return; }
          if (seen.has(key)) { setError('变量名重复'); return; }
          seen.add(key);
          env.push({ key, value });
        }
        const res = await api.saveProjectEnv(projectId, env);
        project = res.project || project;
        if (!editing) {
          rows = normalizeRows(project?.env);
          renderRows();
        }
      } catch (error) {
        setError(error.message || '保存失败');
      } finally {
        saving = false;
        if (saveAgain) {
          saveAgain = false;
          persist();
        }
      }
    }

    async function load() {
      try {
        const res = await api.listProjects();
        project = (res.projects || []).find(item => item.id === projectId) || null;
        if (!project) { renderEmpty('—'); signalWindowReady(); return; }
        rows = normalizeRows(project.env);
        subcontent.innerHTML = `
          <div class="env-pane" data-window-drag>
            <div class="env-list" id="env-list"></div>
            <div class="env-actions">
              <button class="env-add" id="env-add" type="button" title="添加" aria-label="添加">${PLUS}</button>
              <span class="env-error" id="env-error"></span>
            </div>
          </div>`;
        listEl = document.getElementById('env-list');
        errorEl = document.getElementById('env-error');
        renderRows();
        document.getElementById('env-add')?.addEventListener('click', () => {
          if (editing) cancelEdit();
          armedIndex = -1;
          clearTimeout(armedTimer);
          rows.push({ key: '', value: '' });
          editing = { index: rows.length - 1, field: 'key', isNew: true };
          setError('');
          renderRows();
        });
        signalWindowReady();
      } catch (_) {
        renderEmpty('—');
        signalWindowReady();
      }
    }

    api.subscribeEvents(event => {
      if (event.type !== 'projects' || !projectId) return;
      const matched = (event.projects || []).find(item => item.id === projectId);
      if (!matched) return;
      project = matched;
      if (!editing && !saving) {
        rows = normalizeRows(project.env);
        renderRows();
      }
    });

    load();
  }

  /* ================= Tools window ================= */
  function initToolsWindow() {
    const TYPE_LABEL = { string: 'string', number: 'number', integer: 'integer', boolean: 'boolean', object: 'object', array: 'array' };
    const CHEVRON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>';
    const agentId = String(params.get('agentId') || '').trim();
    const agentName = String(params.get('agentName') || agentId).trim();
    document.title = agentId ? `${agentName} · Tools` : 'Tools';
    api.getTools({ agentId: agentId || undefined }).then(res => {
      const tools = Array.isArray(res?.tools) ? res.tools : [];
      if (!tools.length) { renderEmpty('—'); signalWindowReady(); return; }
      const groups = Array.isArray(res?.groups) && res.groups.length
        ? res.groups
        : [{ id: 'all', label: 'All', count: tools.length }];
      let activeGroup = groups[0].id;
      subcontent.innerHTML = `<div class="catalog-split">
        <aside class="cat-side" data-window-drag><div class="cat-list" id="cat-list"></div></aside>
        <section class="cat-main" data-window-drag><div class="cat-items" id="cat-items"></div></section>
      </div>`;
      const catList = document.getElementById('cat-list');
      const itemsEl = document.getElementById('cat-items');

      function renderCategories() {
        catList.innerHTML = groups.map(group => `<button class="cat-item${group.id === activeGroup ? ' active' : ''}" type="button" data-group="${esc(group.id)}">
          <span class="cat-name">${esc(group.label)}</span><span class="cat-count">${group.count}</span>
        </button>`).join('');
      }

      function renderTools() {
        const list = tools.filter(tool => String(tool.group || 'all') === activeGroup);
        itemsEl.innerHTML = list.map(tool => {
          const props = tool.parameters?.properties || {};
          const required = new Set(Array.isArray(tool.parameters?.required) ? tool.parameters.required : []);
          const names = Object.keys(props);
          const metaParts = [names.length ? `${names.length} params` : 'no params'];
          if (required.size) metaParts.push(`${required.size} required`);
          if (tool.requiresApproval) metaParts.push('approval');
          const meta = metaParts.join(' · ');
          const paramsHtml = names.map(key => {
            const schema = props[key] || {};
            const type = TYPE_LABEL[schema.type] || '';
            const desc = schema.description || '';
            return `<div class="cat-param">
              <div class="cat-param-head"><span class="cat-param-name">${esc(key)}</span>${type ? `<span class="cat-param-type">${esc(type)}</span>` : ''}${required.has(key) ? '<span class="cat-param-req">required</span>' : ''}</div>
              ${desc ? `<div class="cat-param-desc">${esc(desc)}</div>` : ''}
            </div>`;
          }).join('');
          return `<div class="cat-tool" data-tool="${esc(tool.name)}">
            <button class="cat-tool-head" type="button" aria-expanded="false">
              <span class="cat-tool-name">${esc(tool.name)}</span>
              <span class="cat-tool-meta">${esc(meta)}</span>
              <span class="cat-tool-chev">${CHEVRON}</span>
            </button>
            <div class="cat-tool-body">
              <div class="cat-tool-desc">${esc(tool.description || '')}</div>
              ${paramsHtml ? `<div class="cat-params">${paramsHtml}</div>` : ''}
            </div>
          </div>`;
        }).join('') || '<div class="cat-empty">—</div>';
      }

      catList.addEventListener('click', ev => {
        const btn = ev.target.closest('.cat-item[data-group]');
        if (!btn || btn.dataset.group === activeGroup) return;
        activeGroup = btn.dataset.group;
        renderCategories();
        renderTools();
        document.querySelector('.cat-main')?.scrollTo(0, 0);
      });

      itemsEl.addEventListener('click', ev => {
        const head = ev.target.closest('.cat-tool-head');
        if (!head) return;
        const item = head.closest('.cat-tool');
        const wasOpen = item.classList.contains('open');
        itemsEl.querySelectorAll('.cat-tool.open').forEach(other => {
          other.classList.remove('open');
          other.querySelector('.cat-tool-head')?.setAttribute('aria-expanded', 'false');
        });
        if (wasOpen) return;
        item.classList.add('open');
        head.setAttribute('aria-expanded', 'true');
      });

      renderCategories();
      renderTools();
      signalWindowReady();
    }).catch(() => { renderEmpty('—'); signalWindowReady(); });
  }

  /* ================= Settings window ================= */
  async function initSettingsWindow() {
    document.title = 'Setting';
    let data = null;
    try {
      data = await api.getSettings();
    } catch (_) {
      renderEmpty('—');
      signalWindowReady();
      return;
    }
    let settings = data.settings || {};
    const gitBashStateText = gitBash => {
      if (!gitBash) return '未检测';
      if (!gitBash.ok) return gitBash.error || '内置 Git Bash 不可用';
      return `内置 Git Bash ${gitBash.version || ''} · ${gitBash.path || ''}`;
    };
    const formatReleaseTime = value => {
      const time = Date.parse(value || '');
      if (!Number.isFinite(time)) return '';
      return new Date(time).toLocaleDateString('zh-CN');
    };
    const tokenStateText = current => {
      if (current.hasGithubToken) {
        return current.githubTokenSource === 'env'
          ? '已配置（来自环境变量 GITHUB_TOKEN / GH_TOKEN）'
          : '已配置（保存在本机 Setting）';
      }
      return '未配置 — GitHub API 未认证限额：REST 60 次/小时/IP，搜索 10 次/分钟';
    };
    subcontent.innerHTML = `
      <div class="solo-head compact" data-window-drag>
        <span class="solo-title">Setting</span>
      </div>
      <div class="provider-form settings-form" data-window-drag>
        <section class="settings-section">
          <h2 class="settings-section-title">System Agent</h2>
          <p class="settings-hint">定义所有新项目初始 Worker / Orchestrator 的默认提示词、技能与工具模板。修改只影响之后新建的项目，已有项目各自独立、不受影响。</p>
          <div class="settings-inline">
            <button class="flat-btn" id="settings-agent-worker" type="button">Worker 模板</button>
            <button class="flat-btn" id="settings-agent-orch" type="button">Orchestrator 模板</button>
          </div>
        </section>
        <section class="settings-section">
          <h2 class="settings-section-title">GitHub</h2>
          <label class="field"><span class="field-label">GitHub Token</span><input class="text-input" id="settings-github-token" type="password" placeholder="${settings.hasGithubToken ? '已保存（留空保持不变）' : '粘贴 GitHub Token（ghp_… / github_pat_…）'}" autocomplete="new-password" spellcheck="false"></label>
          <div class="settings-inline">
            <span class="settings-state${settings.hasGithubToken ? ' ok' : ''}" id="settings-github-state">${esc(tokenStateText(settings))}</span>
            <button class="flat-btn" id="settings-clear-github" type="button"${settings.githubTokenSource === 'settings' ? '' : ' hidden'}>清除 Token</button>
          </div>
          <p class="settings-hint">仅保存在本机 settings.json，不会发送给模型。webfetch 访问 api.github.com / raw.githubusercontent.com 时自动携带，并注入 shell 的 GITHUB_TOKEN / GH_TOKEN；配置后 GitHub REST 限额从匿名 60 次/小时提升为 5,000 次/小时。</p>
          <p class="settings-hint">获取：GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens（或 Tokens (classic)）。公开数据只需只读：classic 可不勾选任何 scope；fine-grained 选择公开仓库只读，私有仓库再授予对应仓库 Contents / Metadata 读取权限。<button class="settings-link" id="settings-open-github-token" type="button">打开 GitHub Token 页面</button></p>
        </section>
        <section class="settings-section">
          <h2 class="settings-section-title">Git Bash</h2>
          <div class="settings-inline">
            <span class="settings-state${settings.gitBash?.ok ? ' ok' : ''}" id="settings-gitbash-state">${esc(gitBashStateText(settings.gitBash))}</span>
            <button class="flat-btn" id="settings-gitbash-check" type="button">检查更新</button>
          </div>
          <p class="settings-hint" id="settings-gitbash-latest">正在检查官方最新版本…</p>
          <p class="settings-hint">YAH 在 Windows 下固定使用随应用附带的官方 Git Bash（<code>vendor/git-bash</code>），不再读取或配置系统 Git / Shell。</p>
        </section>
        <div class="provider-actions">
          <span class="provider-status" id="settings-status"></span>
          <button class="flat-btn primary" id="settings-save" type="button">保存</button>
        </div>
      </div>`;
    const tokenEl = document.getElementById('settings-github-token');
    const stateEl = document.getElementById('settings-github-state');
    const clearBtn = document.getElementById('settings-clear-github');
    const openTokenBtn = document.getElementById('settings-open-github-token');
    const systemWorkerBtn = document.getElementById('settings-agent-worker');
    const systemOrchBtn = document.getElementById('settings-agent-orch');
    const openSystemAgentConfig = agentId => {
      const id = agentId === 'orch' ? 'orch' : 'worker';
      if (window.yah?.openAgentConfigWindow) {
        Promise.resolve(window.yah.openAgentConfigWindow({ scope: 'system', agentId: id })).catch(() => {});
        return;
      }
      window.open(`/window.html?window=agent-config&scope=system&agentId=${id}`, '_blank', 'popup=yes,width=1180,height=700');
    };
    systemWorkerBtn?.addEventListener('click', () => openSystemAgentConfig('worker'));
    systemOrchBtn?.addEventListener('click', () => openSystemAgentConfig('orch'));
    const gitBashStateEl = document.getElementById('settings-gitbash-state');
    const gitBashCheckBtn = document.getElementById('settings-gitbash-check');
    const gitBashLatestEl = document.getElementById('settings-gitbash-latest');
    let gitBashCheckSeq = 0;
    const saveBtn = document.getElementById('settings-save');
    const statusEl = document.getElementById('settings-status');
    let statusTimer = 0;
    const setStatus = (message, warn = false) => {
      clearTimeout(statusTimer);
      statusEl.textContent = message;
      statusEl.classList.toggle('warn', !!warn);
      statusEl.classList.toggle('show', !!message);
      if (message) {
        statusTimer = setTimeout(() => {
          statusEl.classList.remove('show', 'warn');
          statusEl.textContent = '';
        }, 2400);
      }
    };
    const applySettings = next => {
      settings = next || settings;
      tokenEl.value = '';
      tokenEl.placeholder = settings.hasGithubToken ? '已保存（留空保持不变）' : '粘贴 GitHub Token（ghp_… / github_pat_…）';
      stateEl.textContent = tokenStateText(settings);
      stateEl.classList.toggle('ok', !!settings.hasGithubToken);
      clearBtn.hidden = settings.githubTokenSource !== 'settings';
      gitBashStateEl.textContent = gitBashStateText(settings.gitBash);
      gitBashStateEl.classList.toggle('ok', !!settings.gitBash?.ok);
    };
    const setGitBashLatest = (message, tone = '') => {
      if (!gitBashLatestEl) return;
      gitBashLatestEl.textContent = message;
      gitBashLatestEl.classList.toggle('ok', tone === 'ok');
      gitBashLatestEl.classList.toggle('warn', tone === 'warn');
    };
    const checkGitBashLatest = async () => {
      if (gitBashCheckBtn?.disabled) return;
      const seq = ++gitBashCheckSeq;
      if (gitBashCheckBtn) gitBashCheckBtn.disabled = true;
      setGitBashLatest('正在检查官方最新版本…');
      try {
        const res = await api.checkGitBash();
        if (seq !== gitBashCheckSeq) return;
        if (!res?.ok) {
          setGitBashLatest(`检查更新失败：${res?.error || '未知错误'}`, 'warn');
          return;
        }
        const latest = res.latest || {};
        const latestLabel = `${latest.version || latest.tag || '未知'}${latest.prerelease ? '（预发布）' : ''}`;
        const published = formatReleaseTime(latest.publishedAt);
        if (res.updateAvailable) {
          setGitBashLatest(`发现新版本：官方最新 ${latestLabel}${published ? ` · ${published}` : ''}`, 'warn');
        } else if (res.isLatest) {
          setGitBashLatest(`已是最新版本 · 官方最新 ${latestLabel}${published ? ` · ${published}` : ''}`, 'ok');
        } else if (res.aheadOfLatest) {
          setGitBashLatest(`当前 ${res.current?.version || ''} 新于 GitHub 列表最新 ${latestLabel}`, 'ok');
        } else {
          setGitBashLatest(`当前 ${res.current?.version || '未检测'} · 官方最新 ${latestLabel}`);
        }
      } catch (error) {
        if (seq !== gitBashCheckSeq) return;
        setGitBashLatest(`检查更新失败：${error.message || error}`, 'warn');
      } finally {
        if (seq === gitBashCheckSeq && gitBashCheckBtn) gitBashCheckBtn.disabled = false;
      }
    };
    saveBtn.addEventListener('click', async () => {
      if (saveBtn.disabled) return;
      const payload = {};
      const token = tokenEl.value.trim();
      if (token) payload.githubToken = token;
      saveBtn.disabled = true;
      try {
        const res = await api.saveSettings(payload);
        applySettings(res.settings || settings);
        setStatus('已保存');
      } catch (error) {
        setStatus(error.message || '保存失败', true);
      } finally {
        saveBtn.disabled = false;
      }
    });
    clearBtn.addEventListener('click', async () => {
      if (clearBtn.disabled) return;
      clearBtn.disabled = true;
      try {
        const res = await api.saveSettings({ githubToken: '' });
        applySettings(res.settings || settings);
        setStatus('已清除 Token');
      } catch (error) {
        setStatus(error.message || '清除失败', true);
      } finally {
        clearBtn.disabled = false;
      }
    });
    openTokenBtn.addEventListener('click', () => {
      window.open('https://github.com/settings/tokens', '_blank', 'noopener');
    });
    gitBashCheckBtn?.addEventListener('click', () => { checkGitBashLatest(); });
    tokenEl.addEventListener('keydown', ev => {
      if (ev.key === 'Enter' && !ev.isComposing) { ev.preventDefault(); saveBtn.click(); }
    });
    checkGitBashLatest();
    signalWindowReady();
  }

  /* ================= Sandbox window ================= */
  async function initSandboxWindow() {
    document.title = '沙箱';
    const chainId = params.get('chainId') || '';
    const conversationId = params.get('conversationId') || '';
    const projectId = params.get('projectId') || '';
    const SHIELD_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5 5 6.5v5.2c0 4.2 2.8 7.6 7 8.8 4.2-1.2 7-4.6 7-8.8V6.5Z"/><path d="M9 12.2l2.1 2.1 4-4.4"/></svg>';
    subcontent.innerHTML = `
      <div class="solo-head compact" data-window-drag>
        <span class="solo-title">沙箱</span>
        <span class="sbw-badge" id="sbw-status">读取中</span>
      </div>
      <div class="sbw-body" id="sbw-body">
        <div class="sbw-loading">正在读取沙箱状态…</div>
      </div>`;
    const badgeEl = document.getElementById('sbw-status');
    const bodyEl = document.getElementById('sbw-body');
    let ready = false;
    let seq = 0;
    let status = null;
    let error = '';

    const formatBytes = bytes => {
      const value = Number(bytes) || 0;
      if (value <= 0) return '不限';
      const gb = value / (1024 * 1024 * 1024);
      if (gb >= 1) return `${Number.isInteger(gb) ? gb : gb.toFixed(1)} GB`;
      const mb = value / (1024 * 1024);
      return `${Number.isInteger(mb) ? mb : mb.toFixed(0)} MB`;
    };
    const pathRow = (role, value, tone = '') => `<div class="sbw-row${tone ? ` ${tone}` : ''}"><span class="sbw-role">${esc(role)}</span><span class="sbw-path" title="${esc(value)}">${esc(value)}</span></div>`;
    const rowsHtml = rows => rows.length ? rows.join('') : '<div class="sbw-empty">—</div>';

    function paint() {
      const unavailable = !!error || !status || status.available === false || !!status.error;
      const errorText = error || status?.error || '';
      if (badgeEl) {
        badgeEl.className = `sbw-badge ${unavailable ? 'warn' : 'ok'}`;
        if (status || error) badgeEl.textContent = unavailable ? '不可用' : '已启用';
      }
      if (!bodyEl) return;
      if (!status && !error) return;
      if (!status) {
        bodyEl.innerHTML = `
          <div class="sbw-hero warn">
            <div class="sbw-hero-icon">${SHIELD_SVG}</div>
            <div class="sbw-hero-copy">
              <div class="sbw-hero-title">沙箱不可用</div>
              <div class="sbw-hero-desc">无法读取当前链的沙箱状态，任务里的命令可能被拒绝执行。</div>
            </div>
          </div>
          <div class="sbw-error">${esc(error || '状态读取失败')}</div>`;
        return;
      }
      const writable = [];
      if (status.userDir) writable.push(pathRow('用户目录', status.userDir));
      for (const dir of Array.isArray(status.projectDirs) ? status.projectDirs : []) writable.push(pathRow('当前项目', dir));
      for (const dir of Array.isArray(status.projectRepoDirs) ? status.projectRepoDirs : []) writable.push(pathRow('项目 repo', dir));
      for (const dir of Array.isArray(status.extraWritableDirs) ? status.extraWritableDirs : []) writable.push(pathRow('其他授权', dir));
      const readonly = [];
      for (const dir of Array.isArray(status.systemDirs) ? status.systemDirs : []) readonly.push(pathRow('系统目录', dir, 'ro'));
      for (const dir of Array.isArray(status.toolDirs) ? status.toolDirs : []) readonly.push(pathRow('工具链', dir, 'ro'));
      for (const dir of Array.isArray(status.readonlyPaths) ? status.readonlyPaths : []) readonly.push(pathRow('附加只读', dir, 'ro'));
      readonly.push('<div class="sbw-row ro note"><span class="sbw-role">其他位置</span><span class="sbw-path">未列出的目录一律不可写</span></div>');
      const limits = status.limits || {};
      const backend = status.platform === 'win32' ? 'Windows 写限制令牌' : status.platform === 'linux' ? 'Linux Landlock' : String(status.platform || '未知');
      bodyEl.innerHTML = `
        <div class="sbw-hero${unavailable ? ' warn' : ''}">
          <div class="sbw-hero-icon">${SHIELD_SVG}</div>
          <div class="sbw-hero-copy">
            <div class="sbw-hero-title">${unavailable ? '沙箱不可用' : '仅限制写入'}</div>
            <div class="sbw-hero-desc">${unavailable
              ? '沙箱 helper 或授权尚未就绪，任务里的命令会被拒绝执行。'
              : '沙箱里的命令可以读取当前用户能读取的文件，但只能写入下方列出的可写范围；写入其他位置会被系统拒绝。'}</div>
          </div>
        </div>
        ${unavailable && errorText ? `<div class="sbw-error">${esc(errorText)}</div>` : ''}
        <section class="sbw-section">
          <div class="sbw-section-head"><h2>可写范围</h2><span>只能修改这些位置</span></div>
          <div class="sbw-list">${rowsHtml(writable)}</div>
        </section>
        <section class="sbw-section">
          <div class="sbw-section-head"><h2>只读与不可写</h2><span>可以读取，写入会被拒绝</span></div>
          <div class="sbw-list">${rowsHtml(readonly)}</div>
        </section>
        <section class="sbw-section">
          <div class="sbw-section-head"><h2>运行限制</h2></div>
          <div class="sbw-limits">
            <div class="sbw-limit"><div class="sbw-limit-label">最大进程数</div><div class="sbw-limit-value">${esc(String(Number(limits.maxProcesses) || 0) || '不限')}</div></div>
            <div class="sbw-limit"><div class="sbw-limit-label">内存上限</div><div class="sbw-limit-value">${esc(formatBytes(limits.memoryBytes))}</div></div>
            <div class="sbw-limit"><div class="sbw-limit-label">沙箱后端</div><div class="sbw-limit-value">${esc(backend)}</div></div>
          </div>
        </section>`;
    }

    async function refresh() {
      if (!chainId) {
        status = null;
        error = '缺少链信息，无法读取沙箱状态。';
        paint();
        if (!ready) { ready = true; signalWindowReady(); }
        return;
      }
      const mine = ++seq;
      try {
        const res = await api.getSandboxStatus({ chainId, conversationId, projectId });
        if (mine !== seq) return;
        status = res || null;
        error = '';
        paint();
      } catch (err) {
        if (mine !== seq) return;
        error = String(err?.message || err || '状态读取失败');
        paint();
      } finally {
        if (mine === seq && !ready) {
          ready = true;
          signalWindowReady();
        }
      }
    }

    window.addEventListener('focus', () => { refresh(); });
    refresh();
  }

  /* ================= Provider window ================= */
  async function initProviderWindow() {
    let data = null;
    try {
      data = await api.getSettings();
    } catch (_) {
      renderEmpty('—');
      signalWindowReady();
      return;
    }
    const settings = data.settings || {};
    const provider = data.provider || {};
    const providerText = next => (next?.ok ? `${next.providerName || next.providerId || ''} · ${next.modelName || next.modelId || ''}` : '未配置');
    subcontent.innerHTML = `
      <div class="solo-head compact" data-window-drag>
        <span class="solo-title">Provider</span>
      </div>
      <div class="provider-form" data-window-drag>
        <div class="provider-current" id="provider-current">${esc(providerText(provider))}</div>
        <label class="field"><span class="field-label">推理强度</span><select class="select-input" id="provider-effort">${['low', 'medium', 'high', 'max'].map(value => `<option value="${value}" ${value === (settings.reasoningEffort || 'low') ? 'selected' : ''}>${value}</option>`).join('')}</select></label>
        <label class="field"><span class="field-label">API Key</span><input class="text-input" id="provider-key" type="password" placeholder="${settings.hasApiKey ? '已保存（留空保持不变）' : '输入 API Key'}" autocomplete="new-password"></label>
        <div class="provider-actions">
          <span class="provider-status" id="provider-status"></span>
          <button class="flat-btn primary" id="provider-save" type="button">保存</button>
        </div>
      </div>`;
    const currentEl = document.getElementById('provider-current');
    const effortEl = document.getElementById('provider-effort');
    const keyEl = document.getElementById('provider-key');
    const saveBtn = document.getElementById('provider-save');
    const statusEl = document.getElementById('provider-status');
    let statusTimer = 0;
    const setStatus = (message, warn = false) => {
      clearTimeout(statusTimer);
      statusEl.textContent = message;
      statusEl.classList.toggle('warn', !!warn);
      statusEl.classList.toggle('show', !!message);
      if (message) {
        statusTimer = setTimeout(() => {
          statusEl.classList.remove('show', 'warn');
          statusEl.textContent = '';
        }, 2400);
      }
    };
    saveBtn.addEventListener('click', async () => {
      if (saveBtn.disabled) return;
      const payload = { reasoningEffort: effortEl.value };
      const key = keyEl.value.trim();
      if (key) payload.apiKey = key;
      saveBtn.disabled = true;
      try {
        const res = await api.saveSettings(payload);
        const nextSettings = res.settings || {};
        const nextProvider = res.provider || {};
        keyEl.value = '';
        keyEl.placeholder = nextSettings.hasApiKey ? '已保存（留空保持不变）' : '输入 API Key';
        currentEl.textContent = providerText(nextProvider);
        setStatus('已保存');
      } catch (error) {
        setStatus(error.message || '保存失败', true);
      } finally {
        saveBtn.disabled = false;
      }
    });
    signalWindowReady();
  }

  setupChrome();
  renderSkeleton();
  YAH.perf?.mark?.('skeleton-rendered');
  YAH.perf?.paint?.('first-paint');
  if (mode === 'block') initBlockWindow();
  else if (mode === 'memory') initMemoryWindow();
  else if (mode === 'work-memory') initWorkMemoryWindow();
  else if (mode === 'agent-config') {
    document.title = 'Agent';
    if (YAH.agentConfigWindow) YAH.agentConfigWindow.init();
    else { renderEmpty('?'); signalWindowReady(); }
  } else if (mode === 'tools') initToolsWindow();
  else if (mode === 'settings') initSettingsWindow();
  else if (mode === 'sandbox') initSandboxWindow();
  else if (mode === 'provider') initProviderWindow();
  else if (mode === 'env') initEnvWindow();
  else if (mode === 'report') initReportWindow();
  else renderEmpty('—');
})();
