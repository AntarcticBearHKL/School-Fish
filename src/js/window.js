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

  /* ---------------- shared window chrome ---------------- */
  function setupChrome() {
    if (window.yah || params.get('shell') === 'electron') document.body.classList.add('electron');
    if (mode === 'tools' || mode === 'provider' || mode === 'env' || mode === 'settings' || mode === 'report' || mode === 'agent-config' || mode === 'sandbox' || mode === 'work-memory' || mode === 'goal-board') {
      document.getElementById('app')?.classList.add('solo');
    }
    if (mode === 'work-memory') {
      document.getElementById('app')?.classList.add('workmemwin');
    }
    if (mode === 'goal-board') {
      document.getElementById('app')?.classList.add('goalboardwin');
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
    let streamRaf = 0;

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
      const amount = value >= 60000 ? `${dom.formatDuration(value)} (${seconds})` : seconds;
      return `${amount}, ${formatPercent(value, totalMs)}`;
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
        ['Input tokens', data.inputTokens == null ? '—' : formatNumber(data.inputTokens)],
        ['Output tokens', data.outputTokens == null ? '—' : formatNumber(data.outputTokens)],
        ['Cached tokens', data.cacheHitTokens == null ? '—' : formatNumber(data.cacheHitTokens)],
        ['Cache hit rate', data.hitRate == null ? '—' : `${data.hitRate}%`],
        ['Time to first token', data.firstTokenMs == null ? '—' : dom.formatDuration(data.firstTokenMs)],
        ['Speed', formatSpeed(data.speed)],
      ];
      return `<div class="row-meta"><div class="row-meta-head"><span>Row info</span></div><div class="row-meta-grid">${cells.map(([label, value]) => `<div class="row-meta-cell"><span class="row-meta-label">${esc(label)}</span><span class="row-meta-value">${esc(value)}</span></div>`).join('')}</div></div>`;
    }

    function nodeTabHtml(target) {
      const stats = target.stats || {};
      const info = nodeInfo(target);
      const allCalls = Array.isArray(calls) ? calls : [];
      const phaseCalls = phase => allCalls.filter(call => (call.phase || 'work') === phase).length;
      const rows = [
        ['Node ID', target.id],
        ['Parent node', target.parentBlockId || '—'],
        ['Conversation ID', target.conversationId || '—'],
        ['Type / Status', `${target.kind || 'task'} · ${dom.statusLabel(target.status, target)}`],
        ['Loop calls (work)', `${Number(stats.rounds) || phaseCalls('work')} rounds`],
        ['Created', formatDateTime(target.createdAt)],
        ['Started', formatDateTime(target.startedAt)],
        ['Ended', formatDateTime(target.endedAt)],
        ['Duration', formatTiming(info.durationMs, info.durationMs)],
        ['Model time', formatTiming(info.modelDurationMs, info.durationMs)],
        ['Total time to first token', formatTiming(info.firstTokenTotalMs, info.durationMs)],
        ['Model output time', formatTiming(info.outputDurationMs, info.durationMs)],
        ['Tool call time', formatTiming(info.toolDurationMs, info.durationMs)],
        ['Model rounds', String(info.rounds)],
        ['Tool calls', `${info.toolCalls} (${info.toolFailures} failed)`],
        ['Input tokens', `${formatNumber(info.inputTokens)} (cached ${formatNumber(info.inputHit)} / uncached ${formatNumber(info.inputMiss)})`],
        ['Output tokens', `${formatNumber(info.outputTokens)} (reasoning ${formatNumber(info.reasoningTokens)})`],
        ['Cached tokens', formatNumber(info.cacheHitTokens)],
        ['Cache hit rate', info.hitRate == null ? '—' : `${info.hitRate}%`],
        ['Avg. time to first token', info.firstTokenMs == null ? '—' : dom.formatDuration(info.firstTokenMs)],
        ['Avg. speed', formatSpeed(info.speed)],
      ];
      const contextTokens = Number(stats.contextTokens) || 0;
      const contextPct = (contextTokens / 1000000) * 100;
      rows.push(['Current context / 1M', `${formatNumber(contextTokens)} (${contextPct > 0 && contextPct < 10 ? contextPct.toFixed(1) : Math.round(contextPct)}%)`]);
      const meta = target.inputMeta || {};
      if (meta.title) rows.push(['Node title', meta.title]);
      if (meta.worktreeId) rows.push(['Worktree', `${meta.worktreeId}${meta.worktreeBranch ? ` · ${meta.worktreeBranch}` : ''}`]);
      if (target.kind === 'task') {
        const state = target.summaryStatus === 'ready' ? 'ready' : target.summaryStatus === 'pending' ? 'generating' : target.summaryStatus === 'failed' ? 'failed' : '—';
        const tokenText = Number(target.summaryTokens) > 0 ? ` · ${formatNumber(target.summaryTokens)} tokens${target.summaryTokensEstimated ? ' (estimated)' : ''}` : '';
        rows.push(['Summary', `${state}${tokenText}${target.summaryModel ? ` · ${target.summaryModel}` : ''}`]);
        rows.push(['Review', `${target.reviewed ? 'Reviewed' : 'Not reviewed'} · ${Number(target.reviewCount) || 0}×`]);
        if (target.archivedAt) rows.push(['Archived', `${formatDateTime(target.archivedAt)}${target.archiveGroupId ? ` · ${target.archiveGroupId}` : ''}`]);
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
        meta.push(`Review: ${block.reviewed ? `reviewed ×${Number(block.reviewCount) || 0}` : 'not reviewed'}`);
        if (block.summaryModel) meta.push(`Model: ${block.summaryModel}`);
        if (block.summaryAgentId) meta.push(`Agent: ${block.summaryAgentId}`);
        if (block.summarySkillId) meta.push(`Skill: ${block.summarySkillId}${block.summarySkillVersion ? ` v${block.summarySkillVersion}` : ''}`);
        if (block.summaryGeneratedAt) meta.push(`Generated: ${formatDateTime(block.summaryGeneratedAt)}`);
        const facts = Array.isArray(block.facts) ? block.facts : [];
        const keywords = Array.isArray(block.keywords) ? block.keywords : [];
        const buildSummary = () => {
          if (summaryText) {
            const factsHtml = facts.length
              ? `<div class="work-detail-meta" style="margin-top:14px">Facts (${facts.length})</div><ul class="work-fact-list">${facts.map(fact => `<li>${esc(fact)}</li>`).join('')}</ul>`
              : '';
            const keywordsHtml = keywords.length
              ? `<div class="work-detail-meta" style="margin-top:14px">Keywords</div><div class="work-keywords">${keywords.map(keyword => `<span class="work-kw">${esc(keyword)}</span>`).join('')}</div>`
              : '';
            return `<div class="work-detail-meta">${esc(meta.join(' · '))}</div><div class="work-summary" style="margin-top:10px">${dom.rich(summaryText)}</div>${factsHtml}${keywordsHtml}`;
          }
          if (summaryState === 'pending') return `<div class="work-detail-meta">${esc(meta.join(' · '))}</div><div class="pane-empty" style="margin-top:10px">Generating review…</div>`;
          if (summaryState === 'failed') return `<div class="work-detail-meta">${esc(meta.join(' · '))}</div><div class="pane-text tool-error" style="margin-top:10px">Review generation failed: ${esc(block.summaryError || 'unknown error')}</div><div class="pending-actions"><button class="subbtn primary" type="button" data-summary-retry>Retry summary</button></div>`;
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
          const name = String(doc.name || doc.id || 'Prompt');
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
            const name = String(row?.name || 'Compact Skill');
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
        // One parallel result = one independent Input tab in the rail, in order.
        groupInputs.forEach((item, index) => {
          const number = String(item.index || index + 1);
          const title = String(item.title || item.blockId || '');
          out.push(lazyTabHtml({ key: `input:${index}`, label: `Input ${number}`, info: overviewInfo }, () =>
            `<div class="pane-rich group-input-lines"><div class="group-input-line"><div class="group-input-line-head">Input ${esc(number)}${title ? ` · ${esc(title)}` : ''}</div><div class="group-input-line-body">${dom.rich(String(item.text || ''))}</div></div></div>`));
        });
      } else if (String(block.input || '').trim()) {
        out.push(lazyTabHtml({ key: 'input', label: 'Input', info: overviewInfo }, () => `<div class="pane-rich">${dom.rich(block.input)}</div>`));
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
            out.push(lazyTabHtml({ key: `${keyPrefix}thinking:${pi}`, label: 'Thinking', streaming: !!item.streaming, info: infoForRound(item.round, block) }, () => (
              item.streaming
                ? `<div class="pane-text">${esc(item.text || '')}<span class="caret" aria-hidden="true"></span></div>`
                : `<div class="pane-text">${esc(item.text || '')}</div>`
            )));
          } else if (item.kind === 'feedback') {
            const text = String(item.text || '').trim();
            if (!text) continue;
            out.push(lazyTabHtml({ key: `${keyPrefix}feedback:${pi}`, label: 'System feedback', info: infoForRound(item.round, block) }, () => `<div class="pane-rich">${dom.rich(text)}</div>`));
          } else if (item.kind === 'text') {
            const text = String(item.text || '').trim();
            if (!text) continue;
            if (!keyPrefix && block.status === 'done' && text === resultPlain) continue;
            if (skipText && text === String(skipText).trim()) continue;
            out.push(lazyTabHtml({ key: `${keyPrefix}text:${pi}`, label: 'Monologue', streaming: !!item.streaming, info: infoForRound(item.round, block) }, () => (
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
      if (out.length > workStartIndex) out[workStartIndex].groupTitle = 'Work loop';

      // Work result comes after the work loop tabs.
      if (block.status === 'done' && block.result) {
        out.push(lazyTabHtml({ key: 'result', label: 'Result', info: overviewInfo }, () => `<div class="pane-rich">${dom.rich(block.result)}</div>`));
      } else if (block.status === 'done' && block.inputMeta?.terminated) {
        out.push({ key: 'result', label: 'Result', html: '<div class="pane-empty">Terminated with no output</div>', info: overviewInfo });
      } else if (block.status === 'error') {
        out.push({ key: 'result', label: 'Result', html: `<div class="pane-text tool-error">Failure reason: ${esc(dom.errorText(block.error))}</div>`, info: overviewInfo });
      } else if (block.status === 'cancelled') {
        out.push({ key: 'result', label: 'Result', html: '<div class="pane-empty">Cancelled</div>', info: overviewInfo });
      }

      if (!out.length) {
        const stateText = { queued: 'Queued', running: 'Running', waiting: 'Waiting', error: 'Failed', cancelled: 'Cancelled', done: '—' }[block.status] || '—';
        out.push({ key: 'state', label: 'Status', html: `<div class="pane-empty">${esc(stateText)}</div>`, info: overviewInfo });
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

    function scheduleStreamRebuild() {
      if (streamRaf) return;
      streamRaf = requestAnimationFrame(() => {
        streamRaf = 0;
        if (block) rebuild({ keepScroll: true });
      });
    }

    api.subscribeEvents(event => {
      if (!block) return;
      if (event.type === 'block-stream' && event.blockId === blockId) {
        YAH.dom.applyBlockStream(block, event);
        scheduleStreamRebuild();
      } else if (event.type === 'block' && event.block?.id === blockId) {
        const next = event.block;
        // Terminal/summary events omit the process transcript to keep SSE
        // payloads light; keep the already loaded transcript until the full
        // detail refresh arrives.
        if ((!Array.isArray(next.process) || !next.process.length) && Array.isArray(block.process) && block.process.length) {
          next.process = block.process;
        }
        block = next;
        rebuild({ keepScroll: true });
        scheduleDetailRefresh();
      } else if (event.type === 'blocks.cancelled' && (event.blockIds || []).includes(blockId)) {
        load();
      } else if (event.type === 'blocks.deleted' && (event.blockIds || []).includes(blockId)) {
        block = null;
        conv = null;
        renderEmpty('Deleted');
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

  /* ================= Work memory / Block retrieval window ================= */
  // Long-term memory window. Always scoped to the current project: the top tabs
  // switch between Search (semantic candidates + detail) and Database (every
  // node of this project + node detail). No cross-project data is requested.
  function initWorkMemoryWindow() {
    const projectId = params.get('projectId') || '';
    if (!projectId) {
      subcontent.innerHTML = '<div class="lm-empty" style="padding:40px">—</div>';
      signalWindowReady();
      return;
    }
    let readySignaled = false;
    const markReady = () => { if (!readySignaled) { readySignaled = true; signalWindowReady(); } };
    document.title = 'Long-term Memory';

    const ICON_SEARCH = '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.6"/><path d="M10.5 10.5L14 14"/></svg>';
    const ICON_CHECK = '<svg viewBox="0 0 10 10" aria-hidden="true"><path d="M2 5.2l2 2 4-4.4"/></svg>';
    const ICON_OPEN = '<svg viewBox="0 0 14 14" aria-hidden="true"><path d="M5.5 2H2v3.5M8.5 2H12v3.5M5.5 12H2V8.5M8.5 12H12V8.5"/></svg>';
    const ICON_ARCHIVE = '<svg viewBox="0 0 14 14" aria-hidden="true"><rect x="2" y="2.5" width="10" height="3" rx="0.8"/><path d="M3 5.5v5.2c0 .4.3.8.8.8h6.4c.5 0 .8-.4.8-.8V5.5M5.7 8h2.6"/></svg>';
    const ICON_RESTORE = '<svg viewBox="0 0 14 14" aria-hidden="true"><path d="M2.5 7a4.5 4.5 0 1 0 1.3-3.2"/><path d="M2.5 3v3.2h3.2"/></svg>';
    const ICON_BACK = '<svg viewBox="0 0 14 14" aria-hidden="true"><path d="M8.5 3L4.5 7l4 4"/></svg>';
    const DETAIL_TABS = [['summary', 'Summary'], ['facts', 'Facts'], ['keywords', 'Keywords'], ['result', 'Reply'], ['ask', 'Ask']];

    subcontent.innerHTML = `<div class="lm-window">
      <div class="lm-top" data-window-drag>
        <div class="lm-titlebar">
          <span class="lm-title">Long-term Memory</span>
          <span class="lm-proj" id="lm-proj" hidden></span>
        </div>
        <div class="lm-tabs" id="lm-tabs" role="tablist">
          <button type="button" role="tab" data-lm-tab="search" class="on">Search</button>
          <button type="button" role="tab" data-lm-tab="db">Database</button>
        </div>
      </div>
      <div class="lm-notice" id="lm-notice" hidden></div>
      <div class="lm-views">
        <section class="lm-view lm-view-search on" id="lm-view-search">
          <form class="lm-searchbar" id="lm-search-form">
            <label class="lm-search">
              ${ICON_SEARCH}
              <input id="lm-q" type="text" placeholder="Search" autocomplete="off" spellcheck="false">
              <button class="lm-clear" type="button" data-lm-action="clear-query" aria-label="Clear" hidden>×</button>
            </label>
            <button class="lm-search-btn" type="submit">Search</button>
            <label class="lm-check">
              <input type="checkbox" id="lm-arch" checked>
              <span class="lm-box">${ICON_CHECK}</span>
              <span>Include archived</span>
            </label>
          </form>
          <div class="lm-split">
            <aside class="lm-results">
              <div class="lm-col-head"><span>Results</span><b id="lm-result-count">0</b></div>
              <div class="lm-rlist" id="lm-result-list"></div>
            </aside>
            <main class="lm-detail" id="lm-search-detail"></main>
          </div>
        </section>
        <section class="lm-view lm-view-db" id="lm-view-db">
          <div class="lm-db-wrap" id="lm-db-list-wrap">
            <div class="lm-db-head"><span>Nodes</span><b id="lm-db-count">0</b></div>
            <div class="lm-db-scroll">
              <div class="lm-db-grid lm-db-th"><span>Node</span><span>Status</span><span>Branch</span><span>Review</span><span>References</span><span>Updated</span></div>
              <div id="lm-db-rows"></div>
            </div>
          </div>
          <div class="lm-db-wrap" id="lm-db-detail-wrap" hidden>
            <div class="lm-db-backbar">
              <button class="lm-ghost" type="button" data-lm-action="db-back">${ICON_BACK}<span>Database</span></button>
            </div>
            <div class="lm-detail lm-db-detail" id="lm-db-detail"></div>
          </div>
        </section>
      </div>
    </div>`;

    const projEl = document.getElementById('lm-proj');
    const noticeEl = document.getElementById('lm-notice');
    const viewSearch = document.getElementById('lm-view-search');
    const viewDb = document.getElementById('lm-view-db');
    const formEl = document.getElementById('lm-search-form');
    const inputEl = document.getElementById('lm-q');
    const clearBtn = subcontent.querySelector('[data-lm-action="clear-query"]');
    const archivedEl = document.getElementById('lm-arch');
    const resultCountEl = document.getElementById('lm-result-count');
    const resultListEl = document.getElementById('lm-result-list');
    const searchDetailEl = document.getElementById('lm-search-detail');
    const dbCountEl = document.getElementById('lm-db-count');
    const dbRowsEl = document.getElementById('lm-db-rows');
    const dbListWrap = document.getElementById('lm-db-list-wrap');
    const dbDetailWrap = document.getElementById('lm-db-detail-wrap');
    const dbDetailEl = document.getElementById('lm-db-detail');

    let items = [];
    let searchResults = [];
    let searching = false;
    let searchPending = false;
    let query = '';
    let includeArchived = true;
    let mainTab = 'search';
    let activeId = '';
    let dbDetail = false;
    let dbActiveId = '';
    let detail = null;
    let detailMode = 'summary';
    let detailBlockId = '';
    let detailLoading = false;
    let moreLoading = false;
    let detailError = '';
    let detailSeq = 0;
    let searchSeq = 0;
    let notice = '';
    let noticeWarn = false;
    // LLM ask state (prompt -> questions -> input -> output) + persisted history.
    let askPromptDefault = '';
    let askPrompt = '';
    let askQuestions = '';
    let askTrace = null;
    let askRunning = false;
    let asks = [];
    let asksLoading = false;
    let asksError = '';

    function pad2(value) { return String(value).padStart(2, '0'); }
    function fmtNumber(value) { return (Number(value) || 0).toLocaleString('en-US'); }
    function fmtFull(ts) {
      const n = Number(ts);
      if (!n) return '—';
      const d = new Date(n);
      if (Number.isNaN(d.getTime())) return '—';
      return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    }
    function fmtRelative(ts) {
      const n = Number(ts);
      if (!n) return '—';
      const diff = Date.now() - n;
      if (diff >= 0 && diff < 60 * 1000) return 'Just now';
      if (diff >= 0 && diff < 3600 * 1000) return `${Math.max(1, Math.round(diff / 60000))} min ago`;
      if (diff >= 0 && diff < 86400 * 1000) return `${Math.max(1, Math.round(diff / 3600000))} hr ago`;
      if (diff >= 0 && diff < 2 * 86400 * 1000) return 'Yesterday';
      const d = new Date(n);
      if (Number.isNaN(d.getTime())) return '—';
      return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
    }
    function itemTime(item) { return Number(item?.updatedAt || item?.createdAt) || 0; }
    function statusLabel(item) {
      return ({ done: 'Done', error: 'Failed', cancelled: 'Cancelled', running: 'In progress', queued: 'Queued', waiting: 'Waiting' })[item?.status] || item?.status || '—';
    }
    function statusDotClass(item) {
      if (item?.archived) return ' arch';
      if (item?.status === 'error') return ' err';
      if (item?.status === 'running' || item?.status === 'queued' || item?.status === 'waiting') return ' doing';
      return '';
    }
    function statusTagClass(item) {
      if (item?.status === 'error') return ' err';
      if (item?.status === 'running' || item?.status === 'queued' || item?.status === 'waiting') return ' doing';
      return ' done';
    }
    function reviewLabel(item) {
      const count = Number(item?.reviewCount) || 0;
      const past = count > 0 ? ` · reviewed ${count}×` : '';
      if (item?.summaryStatus === 'pending') return `Reviewing${past}`;
      if (item?.summaryStatus === 'failed') return `Review failed${past}`;
      if (item?.reviewed) return count > 0 ? `Reviewed ${count}×` : 'Reviewed';
      return 'Not reviewed';
    }
    function reviewClass(item) {
      if (item?.summaryStatus === 'pending') return ' doing';
      if (item?.summaryStatus === 'failed') return ' err';
      if (item?.reviewed) return ' on';
      return '';
    }
    function roleLabel(agentId) {
      const id = String(agentId || '').trim().toLowerCase();
      if (id === 'orch' || id === 'orchestrator') return 'Orchestrator';
      if (id === 'worker') return 'Worker';
      return String(agentId || '');
    }
    function findItem(blockId) {
      if (!blockId) return null;
      return items.find(item => item.blockId === blockId) || searchResults.find(item => item.blockId === blockId) || null;
    }
    function searchVisibleList() {
      const base = searching ? searchResults : items;
      return includeArchived ? base : base.filter(item => !item.archived);
    }
    function currentDetailTarget() {
      if (mainTab === 'db') return dbDetail ? dbActiveId : '';
      return activeId;
    }
    function updateClearBtn() {
      if (clearBtn) clearBtn.hidden = !String(inputEl.value || '').length;
    }
    function setNotice(text, warn = false) {
      notice = String(text || '');
      noticeWarn = !!warn;
    }
    function clearNotice() { notice = ''; noticeWarn = false; }
    function resetDetailState() {
      detailSeq += 1;
      detail = null;
      detailMode = 'summary';
      detailBlockId = '';
      detailLoading = false;
      moreLoading = false;
      detailError = '';
      askTrace = null;
      askQuestions = '';
      asks = [];
      asksLoading = false;
      asksError = '';
    }

    function askMeta(trace) {
      const parts = [];
      if (trace.model) parts.push(`Model ${trace.model}`);
      const inputTokens = trace.usage ? Number(trace.usage.inputTokens) || 0 : Number(trace.inputTokens) || 0;
      const outputTokens = trace.usage ? Number(trace.usage.outputTokens) || 0 : Number(trace.outputTokens) || 0;
      if (inputTokens || outputTokens) {
        parts.push(`Input ${inputTokens} tokens`);
        parts.push(`Output ${outputTokens} tokens`);
      }
      parts.push(`Duration ${Number(trace.durationMs) || 0}ms`);
      if (trace.customPrompt) parts.push('Custom prompt');
      return parts.join(' · ');
    }

    function askSubtabsHtml() {
      const askOn = detailMode === 'ask';
      return `<div class="lm-subtabs" role="tablist">
          <button type="button" role="tab" data-lm-action="ask-view" data-lm-view="ask"${askOn ? ' class="on"' : ''}>Ask</button>
          <button type="button" role="tab" data-lm-action="ask-view" data-lm-view="process"${detailMode === 'process' ? ' class="on"' : ''}>Raw process</button>
        </div>`;
    }

    function askCardHtml(ask) {
      const questions = Array.isArray(ask.questions) ? ask.questions : [];
      const time = Number(ask.createdAt) > 0 ? `${fmtFull(ask.createdAt)} · ` : '';
      return `<article class="lm-ask-card">
          <div class="lm-ask-qlist">${questions.map((question, index) => `<div class="lm-ask-q"><span class="lm-ask-qnum">${index + 1}</span><span>${esc(question)}</span></div>`).join('')}</div>
          <div class="lm-rich lm-ask-a">${dom.rich(ask.output || '—')}</div>
          <div class="lm-ask-meta">${esc(time + askMeta(ask))}</div>
          ${ask.prompt ? `<details class="lm-ask-detail"><summary>Prompt</summary><pre class="lm-code">${esc(ask.prompt)}</pre></details>` : ''}
        </article>`;
    }

    function renderAskHtml(item) {
      const disabled = askRunning ? ' disabled' : '';
      const promptValue = askPrompt || askPromptDefault;
      const trace = askTrace && askTrace.blockId === item?.blockId ? askTrace : null;
      const traceHtml = trace ? `
        <section class="lm-section">
          <div class="lm-section-title">Prompt</div>
          <pre class="lm-code">${esc(trace.systemPrompt || '')}</pre>
        </section>
        <section class="lm-section">
          <div class="lm-section-title">Questions <em>${(trace.questions || []).length}</em></div>
          <pre class="lm-code">${esc((trace.questions || []).map((question, index) => `${index + 1}. ${question}`).join('\n'))}</pre>
        </section>
        <section class="lm-section">
          <div class="lm-section-title">Input</div>
          <pre class="lm-code">${esc(trace.input || '')}</pre>
        </section>
        <section class="lm-section">
          <div class="lm-section-title">Output</div>
          ${trace.error ? `<div class="lm-error">${esc(trace.error)}</div>` : `<div class="lm-rich">${dom.rich(trace.output || '—')}</div>`}
          <div class="lm-ask-meta">${esc(askMeta(trace))}</div>
        </section>` : '';
      const historyHtml = asksLoading
        ? '<div class="lm-empty">Loading…</div>'
        : asksError
          ? `<div class="lm-error">${esc(asksError)}</div>`
          : asks.length
            ? asks.map(askCardHtml).join('')
            : '<div class="lm-empty">No ask history yet</div>';
      return `${askSubtabsHtml()}
        <p class="lm-hint">Ask about the full content of this Block (input, process, result). Answers are saved under the Ask tab as part of Long-term Memory.</p>
        <label class="lm-label" for="lm-ask-prompt">Prompt</label>
        <textarea class="lm-field" id="lm-ask-prompt" rows="5" spellcheck="false"${disabled}>${esc(promptValue)}</textarea>
        <label class="lm-label" for="lm-ask-questions">Questions</label>
        <textarea class="lm-field" id="lm-ask-questions" rows="4" placeholder="One per line" spellcheck="false"${disabled}>${esc(askQuestions)}</textarea>
        <div class="lm-ask-row">
          <button class="lm-ghost" type="button" data-lm-action="reset-prompt"${disabled}>Default prompt</button>
          <button class="lm-run" type="button" data-lm-action="run-ask"${disabled}>${askRunning ? 'Running…' : 'Run'}</button>
        </div>${traceHtml}
        <section class="lm-section">
          <div class="lm-section-title">Ask history <em>${asks.length}</em></div>
          <div class="lm-ask-history">${historyHtml}</div>
        </section>`;
    }

    function renderFactsHtml(item) {
      const src = (detail && detail.mode === 'facts' && detail.info) || {};
      const facts = Array.isArray(src.facts) && src.facts.length ? src.facts : (Array.isArray(item?.facts) ? item.facts : []);
      if (detailError && !facts.length) return `<div class="lm-error">${esc(detailError)}</div>`;
      if (!facts.length) return `<div class="lm-empty">${detailLoading ? 'Loading…' : 'No facts'}</div>`;
      return `<ol class="lm-fact-list">${facts.map(fact => `<li>${esc(fact)}</li>`).join('')}</ol>`;
    }

    function renderKeywordsHtml(item) {
      const src = (detail && detail.mode === 'keywords' && detail.info) || {};
      const keywords = Array.isArray(src.keywords) && src.keywords.length ? src.keywords : (Array.isArray(item?.keywords) ? item.keywords : []);
      if (detailError && !keywords.length) return `<div class="lm-error">${esc(detailError)}</div>`;
      if (!keywords.length) return `<div class="lm-empty">${detailLoading ? 'Loading…' : 'No keywords'}</div>`;
      return `<div class="lm-keywords">${keywords.map(keyword => `<button type="button" class="lm-kw" data-lm-action="search-keyword" data-lm-keyword="${esc(keyword)}" title="Search this project: ${esc(keyword)}">${esc(keyword)}</button>`).join('')}</div>`;
    }

    function relationsHtml(info) {
      const rel = info?.relations;
      if (!rel || typeof rel !== 'object') return '';
      const groups = [
        ['supersedes', 'Supersedes'],
        ['conflicts', 'Conflicts'],
        ['extends', 'Extends'],
        ['depends', 'Depends on'],
        ['duplicates', 'Duplicates'],
        ['supersededBy', 'Superseded by'],
        ['conflictedBy', 'Conflicted by'],
        ['extendedBy', 'Extended by'],
        ['dependedOnBy', 'Depended on by'],
        ['duplicatedBy', 'Duplicated by'],
      ];
      const rows = [];
      for (const [key, label] of groups) {
        for (const item of Array.isArray(rel[key]) ? rel[key] : []) {
          rows.push(`<div class="lm-rel"><span class="lm-rel-kind ${esc(key)}">${label}</span><code>${esc(item.blockId || '')}</code>${item.topic ? `<span class="lm-rel-topic">${esc(item.topic)}</span>` : ''}${item.reason ? `<span class="lm-rel-reason">${esc(item.reason)}</span>` : ''}</div>`);
        }
      }
      if (!rows.length) return '';
      return `<section class="lm-section"><div class="lm-section-title">Relations <em>${rows.length}</em></div><div class="lm-relations">${rows.join('')}</div></section>`;
    }

    function renderDetailBody(item) {
      if (detailMode === 'ask') return renderAskHtml(item);
      if (detailMode === 'facts') return renderFactsHtml(item);
      if (detailMode === 'keywords') return renderKeywordsHtml(item);
      if (detailMode === 'process') {
        if (detailLoading) return `${askSubtabsHtml()}<div class="lm-empty">Loading…</div>`;
        if (detailError) return `${askSubtabsHtml()}<div class="lm-error">${esc(detailError)}</div>`;
        if (!detail || detail.mode !== 'process') return `${askSubtabsHtml()}<div class="lm-empty">—</div>`;
        const content = String(detail.content || '');
        const pageInfo = `Chars ${fmtNumber(detail.cursor)}–${fmtNumber(detail.cursor + content.length)} / ${fmtNumber(detail.totalChars)}`;
        const more = detail.nextCursor != null
          ? `<button class="lm-ghost" type="button" data-lm-action="more"${moreLoading ? ' disabled' : ''}>${moreLoading ? '…' : 'More'}</button>`
          : '';
        return `${askSubtabsHtml()}<pre class="lm-process">${esc(content || '—')}</pre><div class="lm-pager"><span>${esc(pageInfo)}</span>${more}</div>`;
      }
      if (detailLoading) return '<div class="lm-empty">Loading…</div>';
      if (detailError) return `<div class="lm-error">${esc(detailError)}</div>`;
      if (!detail || detail.mode !== detailMode) return '<div class="lm-empty">—</div>';
      const content = String(detail.content || '').trim();
      const relHtml = (detailMode === 'summary' || detailMode === 'result') ? relationsHtml(detail.info || item) : '';
      if (!content) return relHtml || '<div class="lm-empty">—</div>';
      return `<div class="lm-rich">${dom.rich(content)}</div>${relHtml}`;
    }

    function detailHtml(item) {
      const activeTab = detailMode === 'process' ? 'ask' : detailMode;
      const tabs = DETAIL_TABS.map(([key, label]) => `<button type="button" role="tab" data-lm-action="detail-tab" data-lm-mode="${key}"${activeTab === key ? ' class="on"' : ''}>${label}</button>`).join('');
      const meta = [`<code>${esc(item.blockId)}</code>`];
      if (item.branch) meta.push(`<span class="lm-branch">${esc(item.branch)}</span>`);
      const agentName = roleLabel(item.agentId);
      if (agentName) meta.push(`<span>${esc(agentName)}</span>`);
      meta.push(`<span class="lm-review${reviewClass(item)}">${esc(reviewLabel(item))}</span>`);
      if (Number(item.summaryTokens) > 0) meta.push(`<span>${fmtNumber(item.summaryTokens)}${item.summaryTokensEstimated ? '≈' : ''} tokens</span>`);
      meta.push(`<span>${Number(item.refCount) || 0} references</span>`);
      meta.push(`<span title="Knowledge time (used to order knowledge by recency)">Knowledge ${esc(fmtFull(item.knowledgeTime || itemTime(item)))}</span>`);
      const reviewing = item.summaryStatus === 'pending';
      const reviewText = reviewing ? 'Reviewing…' : (item.reviewed ? 'Re-review' : 'Review');
      return `<div class="lm-detail-head">
          <div class="lm-title-row">
            <h1 class="lm-detail-title">${esc(item.title || item.blockId)}</h1>
            <span class="lm-tag${statusTagClass(item)}">${esc(statusLabel(item))}</span>
            ${item.archived ? '<span class="lm-tag arch">Archived</span>' : ''}
            <div class="lm-actions">
              <button class="lm-ghost" type="button" data-lm-action="review" data-lm-block="${esc(item.blockId)}"${reviewing ? ' disabled' : ''} title="Have the LLM re-review this Block and update its summary/facts/keywords">${ICON_RESTORE}<span>${reviewText}</span></button>
              <button class="lm-ghost" type="button" data-lm-action="open-block" data-lm-block="${esc(item.blockId)}" data-lm-conv="${esc(item.conversationId || '')}">${ICON_OPEN}<span>Open Block</span></button>
              <button class="lm-ghost" type="button" data-lm-action="${item.archived ? 'restore' : 'archive'}" data-lm-block="${esc(item.blockId)}">${item.archived ? ICON_RESTORE : ICON_ARCHIVE}<span>${item.archived ? 'Restore' : 'Archive'}</span></button>
            </div>
          </div>
          <div class="lm-meta">${meta.map(part => part.startsWith('<code>') || part.startsWith('<span') ? part : `<span>${esc(part)}</span>`).join('<span class="lm-sep">/</span>')}</div>
        </div>
        <div class="lm-detail-tabs" role="tablist">${tabs}</div>
        <section class="lm-pane">${renderDetailBody(item)}</section>`;
    }

    function searchRowHtml(item) {
      const on = item.blockId === activeId ? ' on' : '';
      const arch = item.archived ? ' archived' : '';
      const score = item.score != null && Number.isFinite(Number(item.score)) ? `<span class="lm-score">${Number(item.score).toFixed(2)}</span>` : '';
      return `<button type="button" class="lm-rrow${on}${arch}" data-lm-result="${esc(item.blockId)}">
          <div class="lm-rrow-top"><span class="lm-dot${statusDotClass(item)}"></span><span class="lm-rrow-title">${esc(item.title || item.blockId)}</span></div>
          <div class="lm-rrow-meta"><span class="lm-rrow-branch">${esc(item.branch || '—')}</span><span>·</span><span>${esc(fmtRelative(itemTime(item)))}</span><span class="lm-review${reviewClass(item)}">${esc(reviewLabel(item))}</span>${score}</div>
        </button>`;
    }

    function dbRowHtml(item) {
      const count = Number(item.reviewCount) || 0;
      const review = item.summaryStatus === 'pending' ? (count > 0 ? `Reviewing ${count}` : 'Reviewing')
        : item.summaryStatus === 'failed' ? 'Review failed'
          : item.reviewed ? `Reviewed ${count}` : 'Not reviewed';
      return `<button type="button" class="lm-db-grid lm-db-row${item.archived ? ' archived' : ''}" data-lm-db="${esc(item.blockId)}">
          <span class="lm-db-node"><span class="lm-dot${statusDotClass(item)}"></span><span class="lm-db-node-text"><span class="lm-db-name">${esc(item.title || item.blockId)}</span><span class="lm-db-id">${esc(item.blockId)}</span></span></span>
          <span class="lm-db-status">${esc(item.archived ? 'Archived' : statusLabel(item))}</span>
          <span class="lm-db-branch">${esc(item.branch || '—')}</span>
          <span class="lm-db-review${reviewClass(item)}">${esc(review)}</span>
          <span class="lm-db-num">${Number(item.refCount) || 0}</span>
          <span class="lm-db-time">${esc(fmtRelative(itemTime(item)))}</span>
        </button>`;
    }

    function renderAll() {
      subcontent.querySelectorAll('[data-lm-tab]').forEach(btn => {
        const on = btn.dataset.lmTab === mainTab;
        btn.classList.toggle('on', on);
        btn.setAttribute('aria-selected', on ? 'true' : 'false');
      });
      viewSearch.classList.toggle('on', mainTab === 'search');
      viewDb.classList.toggle('on', mainTab === 'db');
      noticeEl.hidden = !notice;
      noticeEl.textContent = notice;
      noticeEl.classList.toggle('warn', noticeWarn);

      const list = searchVisibleList();
      resultCountEl.textContent = String(list.length);
      resultListEl.innerHTML = list.map(searchRowHtml).join('') || `<div class="lm-empty">${searchPending ? '…' : '—'}</div>`;

      dbCountEl.textContent = String(items.length);
      dbRowsEl.innerHTML = items.map(dbRowHtml).join('') || '<div class="lm-empty">—</div>';
      dbListWrap.hidden = dbDetail;
      dbDetailWrap.hidden = !dbDetail;

      if (mainTab === 'search') {
        dbDetailEl.innerHTML = '';
        const item = findItem(activeId);
        searchDetailEl.innerHTML = item ? detailHtml(item) : '<div class="lm-empty">—</div>';
      } else {
        searchDetailEl.innerHTML = '';
        const item = dbDetail ? findItem(dbActiveId) : null;
        dbDetailEl.innerHTML = item ? detailHtml(item) : '';
      }
      updateClearBtn();
    }

    function collectAskDraft() {
      const root = mainTab === 'db' ? dbDetailEl : searchDetailEl;
      const promptEl = root.querySelector('#lm-ask-prompt');
      if (promptEl) askPrompt = promptEl.value;
      const questionsEl = root.querySelector('#lm-ask-questions');
      if (questionsEl) askQuestions = questionsEl.value;
    }

    async function loadDetail(blockId, mode = 'summary', reset = true) {
      if (!blockId) return;
      const prevBlockId = detailBlockId;
      const seq = ++detailSeq;
      detailBlockId = blockId;
      detailMode = mode;
      if (mode === 'ask') {
        detail = null;
        detailLoading = false;
        moreLoading = false;
        detailError = '';
        if (prevBlockId !== blockId) {
          asks = [];
          askTrace = null;
        }
        asksLoading = true;
        asksError = '';
        if (!askPrompt) askPrompt = askPromptDefault;
        renderAll();
        try {
          const res = await api.getBlockAsks(blockId, 50);
          if (seq !== detailSeq || detailBlockId !== blockId || detailMode !== 'ask') return;
          asks = Array.isArray(res?.asks) ? res.asks : [];
        } catch (error) {
          if (seq === detailSeq && detailBlockId === blockId && detailMode === 'ask') {
            asksError = String(error?.message || error || 'Failed to load ask history');
          }
        } finally {
          if (seq === detailSeq && detailBlockId === blockId && detailMode === 'ask') {
            asksLoading = false;
            renderAll();
          }
        }
        return;
      }
      if (reset) detail = null;
      detailLoading = true;
      moreLoading = false;
      detailError = '';
      renderAll();
      try {
        const res = await api.getWork(blockId, mode, 0);
        if (seq !== detailSeq || detailBlockId !== blockId) return;
        detail = {
          info: res,
          mode: res.mode,
          content: res.content || '',
          cursor: Number(res.cursor) || 0,
          nextCursor: res.nextCursor,
          totalChars: Number(res.totalChars) || 0,
        };
      } catch (error) {
        if (seq === detailSeq && detailBlockId === blockId) detailError = String(error?.message || error || 'Failed to load');
      } finally {
        if (seq === detailSeq && detailBlockId === blockId) {
          detailLoading = false;
          renderAll();
        }
      }
    }

    async function runAsk() {
      if (askRunning) return;
      const item = findItem(currentDetailTarget());
      if (!item) return;
      collectAskDraft();
      const questions = String(askQuestions || '').trim();
      if (!questions) { setNotice('Enter a question', true); renderAll(); return; }
      clearNotice();
      askRunning = true;
      askTrace = null;
      const blockId = item.blockId;
      const prompt = askPrompt || askPromptDefault;
      renderAll();
      try {
        const trace = await api.askWork({ blockId, prompt, questions });
        if (currentDetailTarget() !== blockId || detailMode !== 'ask') return;
        askTrace = trace;
        if (trace?.ask?.id) {
          asks = [trace.ask, ...asks.filter(item => item.id !== trace.ask.id)];
        }
      } catch (error) {
        if (currentDetailTarget() !== blockId || detailMode !== 'ask') return;
        askTrace = {
          ok: false,
          blockId,
          systemPrompt: prompt,
          questions: String(questions || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean),
          input: '',
          output: '',
          error: String(error?.message || error || 'LLM call failed'),
          durationMs: 0,
        };
      } finally {
        askRunning = false;
        if (currentDetailTarget() === blockId && detailMode === 'ask') renderAll();
      }
    }

    async function loadMore() {
      if (!detail || detail.nextCursor == null || moreLoading || detailLoading) return;
      const blockId = detailBlockId;
      moreLoading = true;
      renderAll();
      try {
        const res = await api.getWork(blockId, detail.mode, detail.nextCursor);
        if (detailBlockId !== blockId || !detail) return;
        detail.content += res.content || '';
        detail.cursor = Number(res.cursor) || detail.cursor;
        detail.nextCursor = res.nextCursor;
        detail.totalChars = Number(res.totalChars) || detail.totalChars;
        detail.info = { ...(detail.info || {}), ...res };
      } catch (error) {
        if (detailBlockId === blockId) detailError = String(error?.message || error || 'Failed to load');
      } finally {
        moreLoading = false;
        renderAll();
      }
    }

    function selectNode(blockId, source) {
      if (!blockId) return;
      if (source === 'search' && blockId === activeId && detailBlockId === blockId) return;
      clearNotice();
      if (source === 'db') {
        dbActiveId = blockId;
        dbDetail = true;
      } else {
        activeId = blockId;
      }
      resetDetailState();
      renderAll();
      loadDetail(blockId, 'summary', true);
    }

    function switchTopTab(tab) {
      const next = tab === 'db' ? 'db' : 'search';
      if (next === mainTab) return;
      if (mainTab === 'search' && detailMode === 'ask') collectAskDraft();
      clearNotice();
      mainTab = next;
      if (next === 'db') dbDetail = false;
      resetDetailState();
      renderAll();
      if (next === 'search' && activeId) loadDetail(activeId, 'summary', true);
    }

    function dbBack() {
      if (!dbDetail) return;
      clearNotice();
      dbDetail = false;
      resetDetailState();
      renderAll();
    }

    async function toggleArchive(blockId) {
      const item = findItem(blockId);
      if (!item) return;
      clearNotice();
      try {
        if (item.archived) await api.restoreBlock(blockId, {});
        else await api.archiveBlock(blockId, { scope: 'block' });
        await loadList(true);
      } catch (error) {
        setNotice(`Action failed: ${error?.message || error}`, true);
        renderAll();
      }
    }

    async function retryReview(blockId, button) {
      if (!blockId) return;
      if (button) button.disabled = true;
      clearNotice();
      try {
        await api.retrySummary(blockId);
        setNotice('Re-review started');
        await loadList(true);
      } catch (error) {
        setNotice(`Re-review failed: ${error?.message || error}`, true);
        renderAll();
      }
    }

    async function runSearch(rawQuery) {
      const nextQuery = String(rawQuery ?? '').trim();
      if (inputEl.value !== String(rawQuery ?? '')) inputEl.value = String(rawQuery ?? '');
      includeArchived = !!archivedEl.checked;
      clearNotice();
      if (!nextQuery) {
        searchSeq += 1;
        query = '';
        searching = false;
        searchPending = false;
        searchResults = [];
        const list = searchVisibleList();
        activeId = list[0]?.blockId || '';
        resetDetailState();
        renderAll();
        if (activeId && mainTab === 'search') loadDetail(activeId, 'summary', true);
        return;
      }
      const seq = ++searchSeq;
      query = nextQuery;
      searching = true;
      searchPending = true;
      searchResults = [];
      activeId = '';
      resetDetailState();
      renderAll();
      try {
        // Always scoped to this project: never request or show other projects.
        const res = await api.searchWork(projectId, { query: nextQuery, limit: 20, includeArchived });
        if (seq !== searchSeq) return;
        searchResults = Array.isArray(res?.results) ? res.results : [];
        searchPending = false;
        const list = searchVisibleList();
        activeId = list[0]?.blockId || '';
        renderAll();
        if (activeId && mainTab === 'search') loadDetail(activeId, 'summary', true);
      } catch (error) {
        if (seq !== searchSeq) return;
        searchPending = false;
        searching = true;
        searchResults = [];
        activeId = '';
        resetDetailState();
        setNotice(`Search failed: ${error?.message || error}`, true);
        renderAll();
      }
    }

    async function loadList(keepDetail = true) {
      try {
        const res = await api.getWorkIndex(projectId, true);
        items = Array.isArray(res.items) ? res.items : [];
        const byId = new Map(items.map(item => [item.blockId, item]));
        if (searchResults.length) {
          searchResults = searchResults.map(old => {
            const fresh = byId.get(old.blockId);
            return fresh ? { ...fresh, score: old.score, vectorScore: old.vectorScore, keywordScore: old.keywordScore } : null;
          }).filter(Boolean);
        }
        document.title = 'Long-term Memory';
        let reloadDetail = false;
        if (!keepDetail) {
          resetDetailState();
          const list = searchVisibleList();
          activeId = list[0]?.blockId || '';
          dbDetail = false;
          dbActiveId = '';
          reloadDetail = !!activeId;
        } else {
          const visible = searchVisibleList();
          if (!visible.some(item => item.blockId === activeId)) {
            activeId = visible[0]?.blockId || '';
            resetDetailState();
            reloadDetail = !!activeId;
          }
          if (dbActiveId && !byId.has(dbActiveId)) {
            dbDetail = false;
            dbActiveId = '';
            resetDetailState();
          }
        }
        renderAll();
        markReady();
        if (reloadDetail && activeId && mainTab === 'search') loadDetail(activeId, 'summary', true);
      } catch (_) {
        if (!items.length) {
          subcontent.innerHTML = '<div class="lm-empty" style="padding:40px">—</div>';
        }
        markReady();
      }
    }

    subcontent.addEventListener('input', ev => {
      if (ev.target?.id === 'lm-q') { updateClearBtn(); return; }
      if (ev.target?.id === 'lm-ask-prompt') askPrompt = ev.target.value;
      else if (ev.target?.id === 'lm-ask-questions') askQuestions = ev.target.value;
    });

    archivedEl.addEventListener('change', () => {
      includeArchived = !!archivedEl.checked;
      if (String(inputEl.value || '').trim() && searching) {
        runSearch(inputEl.value);
        return;
      }
      const list = searchVisibleList();
      if (!list.some(item => item.blockId === activeId)) {
        activeId = list[0]?.blockId || '';
        resetDetailState();
        renderAll();
        if (activeId && mainTab === 'search') loadDetail(activeId, 'summary', true);
        return;
      }
      renderAll();
    });

    formEl.addEventListener('submit', ev => {
      ev.preventDefault();
      runSearch(inputEl.value);
    });

    subcontent.addEventListener('click', async ev => {
      const t = ev.target;
      if (!t || !t.closest) return;
      const topTab = t.closest('[data-lm-tab]');
      if (topTab) { switchTopTab(topTab.dataset.lmTab); return; }
      const resultRow = t.closest('[data-lm-result]');
      if (resultRow) { selectNode(resultRow.dataset.lmResult, 'search'); return; }
      const dbRow = t.closest('[data-lm-db]');
      if (dbRow) { selectNode(dbRow.dataset.lmDb, 'db'); return; }
      const actionBtn = t.closest('[data-lm-action]');
      if (!actionBtn) return;
      const action = actionBtn.dataset.lmAction;
      if (action === 'clear-query') {
        inputEl.value = '';
        updateClearBtn();
        runSearch('');
        inputEl.focus();
        return;
      }
      if (action === 'db-back') { dbBack(); return; }
      if (action === 'detail-tab') {
        const mode = actionBtn.dataset.lmMode || 'summary';
        if (mode === detailMode) return;
        const item = findItem(currentDetailTarget());
        if (!item) return;
        clearNotice();
        if (detailMode === 'ask') collectAskDraft();
        loadDetail(item.blockId, mode, true);
        return;
      }
      if (action === 'ask-view') {
        const view = actionBtn.dataset.lmView === 'process' ? 'process' : 'ask';
        if (view === detailMode) return;
        const item = findItem(currentDetailTarget());
        if (!item) return;
        clearNotice();
        if (detailMode === 'ask') collectAskDraft();
        loadDetail(item.blockId, view, true);
        return;
      }
      if (action === 'review') {
        const blockId = actionBtn.dataset.lmBlock || '';
        await retryReview(blockId, actionBtn);
        return;
      }
      if (action === 'search-keyword') {
        const keyword = String(actionBtn.dataset.lmKeyword || '').trim();
        if (!keyword) return;
        clearNotice();
        if (mainTab !== 'search') switchTopTab('search');
        inputEl.value = keyword;
        updateClearBtn();
        runSearch(keyword);
        return;
      }
      if (action === 'open-block') {
        const blockId = actionBtn.dataset.lmBlock || '';
        openBlockWindow(blockId, actionBtn.dataset.lmConv || '', projectId);
        return;
      }
      if (action === 'archive' || action === 'restore') {
        const blockId = actionBtn.dataset.lmBlock || '';
        actionBtn.disabled = true;
        await toggleArchive(blockId);
        return;
      }
      if (action === 'more') { loadMore(); return; }
      if (action === 'reset-prompt') {
        collectAskDraft();
        askPrompt = askPromptDefault;
        renderAll();
        return;
      }
      if (action === 'run-ask') { runAsk(); return; }
    });

    api.subscribeEvents(event => {
      if ((event.type === 'work-index' && event.projectId === projectId) || event.type === 'blocks.deleted' || event.type === 'blocks.archived') {
        loadList(true);
      } else if (event.type === 'block' && event.block && (event.block.id === activeId || event.block.id === dbActiveId || event.block.id === detailBlockId)) {
        const b = event.block;
        const patch = list => list.map(item => item.blockId === b.id
          ? {
              ...item,
              status: b.status || item.status,
              archived: !!b.archivedAt,
              summary: b.summary || item.summary,
              facts: Array.isArray(b.facts) ? b.facts : item.facts,
              keywords: Array.isArray(b.keywords) ? b.keywords : item.keywords,
              reviewed: !!b.reviewed,
              reviewCount: Number(b.reviewCount) || 0,
              summaryStatus: b.summaryStatus || item.summaryStatus,
              summaryTokens: b.summaryTokens || item.summaryTokens,
              summaryTokensEstimated: !!b.summaryTokensEstimated,
              updatedAt: b.updatedAt || item.updatedAt,
            }
          : item);
        items = patch(items);
        searchResults = patch(searchResults);
        if (detail && detailBlockId === b.id) {
          const facts = Array.isArray(b.facts) ? b.facts : [];
          const keywords = Array.isArray(b.keywords) ? b.keywords : [];
          detail.info = {
            ...(detail.info || {}),
            summary: b.summary || (detail.info?.summary || ''),
            facts,
            keywords,
            reviewed: !!b.reviewed,
            reviewCount: Number(b.reviewCount) || 0,
            summaryStatus: b.summaryStatus || detail.info?.summaryStatus || '',
          };
          if (detail.mode === 'summary' && b.summary) detail.content = b.summary;
          else if (detail.mode === 'facts') detail.content = facts.map(fact => `- ${fact}`).join('\n');
          else if (detail.mode === 'keywords') detail.content = keywords.join('\n');
          else if (detail.mode === 'result' && typeof b.result === 'string') detail.content = b.result;
        }
        renderAll();
      }
    });

    api.getWorkAskDefault().then(res => {
      askPromptDefault = String(res?.prompt || '');
      if (!askPrompt) askPrompt = askPromptDefault;
      if (detailMode === 'ask') renderAll();
    }).catch(() => {});

    api.listProjects().then(res => {
      const project = (res?.projects || []).find(item => item.id === projectId);
      if (project?.name && projEl) {
        projEl.textContent = project.name;
        projEl.hidden = false;
      }
    }).catch(() => {});

    loadList(false);
  }

  /* ================= Final report window ================= */
  function initReportWindow() {
    const blockId = String(params.get('blockId') || '').trim();
    document.title = 'Final Result';
    if (!blockId) { renderEmpty('—'); signalWindowReady(); return; }
    let lastRendered = null;

    function paintReport(block) {
      const result = String(block?.result || '').trim();
      if (result === lastRendered && result !== '') return;
      lastRendered = result;
      subcontent.innerHTML = `<div class="report-pane">${result
        ? `<div class="pane-rich report-rich">${dom.rich(result)}</div>`
        : '<div class="pane-empty">No final result</div>'}</div>`;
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
        return `<input class="env-input env-${field === 'key' ? 'key' : 'val'}" data-edit-field="${field}" type="text" placeholder="${field === 'key' ? 'KEY' : 'Value'}" spellcheck="false" autocomplete="off" value="${esc(value ?? '')}">`;
      }
      const text = field === 'key' ? esc(value || '') : (value ? esc(value) : '<span class="env-empty">—</span>');
      return `<div class="env-cell env-${field === 'key' ? 'key-cell' : 'val-cell'}" data-env-edit="${field}" title="Double-click to edit">${text}</div>`;
    }

    function renderRows() {
      if (!listEl) return;
      listEl.innerHTML = rows.length
        ? rows.map((item, index) => `<div class="env-row${armedIndex === index ? ' armed' : ''}" data-index="${index}">
            ${cellMarkup(index, 'key', item.key)}
            ${cellMarkup(index, 'value', item.value)}
            <button class="env-del${armedIndex === index ? ' armed' : ''}" type="button" data-env-del="${index}" title="${armedIndex === index ? 'Click again to delete' : 'Delete'}" aria-label="Delete">${TRASH}</button>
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
          setError('Variable name cannot be empty');
          editing = null;
          renderRows();
          return;
        }
        if (!/^[A-Za-z0-9_.-]{1,64}$/.test(value)) {
          setError('Variable name may only contain letters, digits, _ . -');
          editing = null;
          renderRows();
          return;
        }
        if (rows.some((item, i) => i !== index && String(item.key || '').trim() === value)) {
          setError('Duplicate variable name');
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
          if (!key) { setError('Variable name cannot be empty'); return; }
          if (!/^[A-Za-z0-9_.-]{1,64}$/.test(key)) { setError('Variable name may only contain letters, digits, _ . -'); return; }
          if (seen.has(key)) { setError('Duplicate variable name'); return; }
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
        setError(error.message || 'Save failed');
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
              <button class="env-add" id="env-add" type="button" title="Add" aria-label="Add">${PLUS}</button>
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
    const featurePromptCatalog = Array.isArray(data.featurePromptCatalog) ? data.featurePromptCatalog : [];
    const featurePromptDefaults = new Map(featurePromptCatalog.map(item => [item.key, item.defaultText || '']));
    const featurePromptHtml = featurePromptCatalog.map(item => {
      const value = (settings.featurePrompts && typeof settings.featurePrompts[item.key] === 'string')
        ? settings.featurePrompts[item.key]
        : (item.defaultText || '');
      const vars = (Array.isArray(item.variables) ? item.variables : [])
        .map(variable => `<code title="${esc(variable.description || '')}">{{${esc(variable.name)}}}</code>`).join(' ');
      return `<div class="feature-prompt" data-feature-prompt="${esc(item.key)}">
        <div class="feature-prompt-head">
          <span class="feature-prompt-title">${esc(item.title || item.key)}</span>
          <button class="settings-link" type="button" data-feature-prompt-reset="${esc(item.key)}">Reset to default</button>
        </div>
        <p class="settings-hint">${esc(item.description || '')}</p>
        <div class="feature-prompt-vars">${vars}</div>
        <textarea class="text-area feature-prompt-input" rows="8" spellcheck="false">${esc(value)}</textarea>
      </div>`;
    }).join('');
    const gitBashStateText = gitBash => {
      if (!gitBash) return 'Not detected';
      if (!gitBash.ok) return gitBash.error || 'Bundled Git Bash unavailable';
      return `Bundled Git Bash ${gitBash.version || ''} · ${gitBash.path || ''}`;
    };
    const formatReleaseTime = value => {
      const time = Date.parse(value || '');
      if (!Number.isFinite(time)) return '';
      return new Date(time).toLocaleDateString('en-US');
    };
    const tokenStateText = current => {
      if (current.hasGithubToken) {
        return current.githubTokenSource === 'env'
          ? 'Configured (from GITHUB_TOKEN / GH_TOKEN environment variables)'
          : 'Configured (saved in local Setting)';
      }
      return 'Not configured — GitHub API unauthenticated limits: REST 60 req/hr/IP, search 10 req/min';
    };
    subcontent.innerHTML = `
      <div class="solo-head compact" data-window-drag>
        <span class="solo-title">Setting</span>
      </div>
      <div class="provider-form settings-form" data-window-drag>
        <section class="settings-section">
          <h2 class="settings-section-title">System Agent</h2>
          <p class="settings-hint">Define the default prompts, skills, and tool templates for the Worker / Orchestrator in every new project. Changes only affect projects created afterward; existing projects remain independent and unaffected.</p>
          <div class="settings-inline">
            <button class="flat-btn" id="settings-agent-worker" type="button">Worker template</button>
            <button class="flat-btn" id="settings-agent-orch" type="button">Orchestrator template</button>
          </div>
        </section>
        <section class="settings-section">
          <h2 class="settings-section-title">Feature Prompts</h2>
          <p class="settings-hint">Editable prompts for system-driven Agent work. Use {{variable}} placeholders; they are filled from live workspace, chain and branch context before the prompt is sent. Changes take effect on the next task.</p>
          <div class="feature-prompt-list">${featurePromptHtml || '<p class="settings-hint">No feature prompts available.</p>'}</div>
        </section>
        <section class="settings-section">
          <h2 class="settings-section-title">GitHub</h2>
          <label class="field"><span class="field-label">GitHub Token</span><input class="text-input" id="settings-github-token" type="password" placeholder="${settings.hasGithubToken ? 'Saved (leave blank to keep)' : 'Paste GitHub Token (ghp_… / github_pat_…)'}" autocomplete="new-password" spellcheck="false"></label>
          <div class="settings-inline">
            <span class="settings-state${settings.hasGithubToken ? ' ok' : ''}" id="settings-github-state">${esc(tokenStateText(settings))}</span>
            <button class="flat-btn" id="settings-clear-github" type="button"${settings.githubTokenSource === 'settings' ? '' : ' hidden'}>Clear token</button>
          </div>
          <p class="settings-hint">Stored only in local settings.json and never sent to models. Automatically attached to webfetch requests to api.github.com / raw.githubusercontent.com, and injected into shells as GITHUB_TOKEN / GH_TOKEN. With a token, GitHub REST limits rise from 60 req/hr anonymous to 5,000 req/hr.</p>
          <p class="settings-hint">Create one: GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens (or Tokens (classic)). Public data only needs read-only access: classic can leave all scopes unchecked; fine-grained should select public repos read-only, and for private repos grant Contents / Metadata read access to those repos.<button class="settings-link" id="settings-open-github-token" type="button">Open GitHub Token page</button></p>
        </section>
        <section class="settings-section">
          <h2 class="settings-section-title">Git Bash</h2>
          <div class="settings-inline">
            <span class="settings-state${settings.gitBash?.ok ? ' ok' : ''}" id="settings-gitbash-state">${esc(gitBashStateText(settings.gitBash))}</span>
            <button class="flat-btn" id="settings-gitbash-check" type="button">Check for updates</button>
          </div>
          <p class="settings-hint" id="settings-gitbash-latest">Checking the latest official version…</p>
          <p class="settings-hint">On Windows, YAH always uses the official Git Bash bundled with the app (<code>vendor/git-bash</code>) and no longer reads or configures the system Git / shell.</p>
        </section>
        <div class="provider-actions">
          <span class="provider-status" id="settings-status"></span>
          <button class="flat-btn primary" id="settings-save" type="button">Save</button>
        </div>
      </div>`;
    const featurePromptInputs = [...subcontent.querySelectorAll('.feature-prompt-input')];
    const collectFeaturePrompts = () => {
      const result = {};
      for (const input of featurePromptInputs) {
        const wrap = input.closest('[data-feature-prompt]');
        const key = wrap?.dataset.featurePrompt || '';
        if (!key) continue;
        const value = String(input.value || '').trim();
        if (value) result[key] = input.value;
      }
      return result;
    };
    const applyFeaturePrompts = next => {
      const prompts = next && typeof next === 'object' ? next : {};
      for (const input of featurePromptInputs) {
        const key = input.closest('[data-feature-prompt]')?.dataset.featurePrompt || '';
        if (!key) continue;
        if (typeof prompts[key] === 'string' && prompts[key]) input.value = prompts[key];
      }
    };
    for (const button of subcontent.querySelectorAll('[data-feature-prompt-reset]')) {
      button.addEventListener('click', () => {
        const key = button.dataset.featurePromptReset || '';
        const input = button.closest('[data-feature-prompt]')?.querySelector('.feature-prompt-input');
        if (input && featurePromptDefaults.has(key)) input.value = featurePromptDefaults.get(key);
      });
    }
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
      applyFeaturePrompts(settings.featurePrompts);
      tokenEl.value = '';
      tokenEl.placeholder = settings.hasGithubToken ? 'Saved (leave blank to keep)' : 'Paste GitHub Token (ghp_… / github_pat_…)';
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
      setGitBashLatest('Checking the latest official version…');
      try {
        const res = await api.checkGitBash();
        if (seq !== gitBashCheckSeq) return;
        if (!res?.ok) {
          setGitBashLatest(`Update check failed: ${res?.error || 'Unknown error'}`, 'warn');
          return;
        }
        const latest = res.latest || {};
        const latestLabel = `${latest.version || latest.tag || 'Unknown'}${latest.prerelease ? ' (pre-release)' : ''}`;
        const published = formatReleaseTime(latest.publishedAt);
        if (res.updateAvailable) {
          setGitBashLatest(`New version available: latest official ${latestLabel}${published ? ` · ${published}` : ''}`, 'warn');
        } else if (res.isLatest) {
          setGitBashLatest(`Up to date · latest official ${latestLabel}${published ? ` · ${published}` : ''}`, 'ok');
        } else if (res.aheadOfLatest) {
          setGitBashLatest(`Current ${res.current?.version || ''} is newer than the latest on GitHub ${latestLabel}`, 'ok');
        } else {
          setGitBashLatest(`Current ${res.current?.version || 'Not detected'} · latest official ${latestLabel}`);
        }
      } catch (error) {
        if (seq !== gitBashCheckSeq) return;
        setGitBashLatest(`Update check failed: ${error.message || error}`, 'warn');
      } finally {
        if (seq === gitBashCheckSeq && gitBashCheckBtn) gitBashCheckBtn.disabled = false;
      }
    };
    saveBtn.addEventListener('click', async () => {
      if (saveBtn.disabled) return;
      const payload = {};
      const token = tokenEl.value.trim();
      if (token) payload.githubToken = token;
      payload.featurePrompts = collectFeaturePrompts();
      saveBtn.disabled = true;
      try {
        const res = await api.saveSettings(payload);
        applySettings(res.settings || settings);
        setStatus('Saved');
      } catch (error) {
        setStatus(error.message || 'Save failed', true);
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
        setStatus('Token cleared');
      } catch (error) {
        setStatus(error.message || 'Clear failed', true);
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
    document.title = 'Sandbox';
    const chainId = params.get('chainId') || '';
    const conversationId = params.get('conversationId') || '';
    const projectId = params.get('projectId') || '';
    const SHIELD_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5 5 6.5v5.2c0 4.2 2.8 7.6 7 8.8 4.2-1.2 7-4.6 7-8.8V6.5Z"/><path d="M9 12.2l2.1 2.1 4-4.4"/></svg>';
    subcontent.innerHTML = `
      <div class="solo-head compact" data-window-drag>
        <span class="solo-title">Sandbox</span>
        <span class="sbw-badge" id="sbw-status">Loading</span>
      </div>
      <div class="sbw-body" id="sbw-body">
        <div class="sbw-loading">Loading sandbox status…</div>
      </div>`;
    const badgeEl = document.getElementById('sbw-status');
    const bodyEl = document.getElementById('sbw-body');
    let ready = false;
    let seq = 0;
    let status = null;
    let error = '';

    const formatBytes = bytes => {
      const value = Number(bytes) || 0;
      if (value <= 0) return 'Unlimited';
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
        if (status || error) badgeEl.textContent = unavailable ? 'Unavailable' : 'Enabled';
      }
      if (!bodyEl) return;
      if (!status && !error) return;
      if (!status) {
        bodyEl.innerHTML = `
          <div class="sbw-hero warn">
            <div class="sbw-hero-icon">${SHIELD_SVG}</div>
            <div class="sbw-hero-copy">
              <div class="sbw-hero-title">Sandbox unavailable</div>
              <div class="sbw-hero-desc">Could not read the sandbox status for this chain. Commands in tasks may be denied.</div>
            </div>
          </div>
          <div class="sbw-error">${esc(error || 'Failed to load status')}</div>`;
        return;
      }
      const writable = [];
      if (status.userDir) writable.push(pathRow('User directory', status.userDir));
      for (const dir of Array.isArray(status.projectDirs) ? status.projectDirs : []) writable.push(pathRow('Current project', dir));
      for (const dir of Array.isArray(status.projectRepoDirs) ? status.projectRepoDirs : []) writable.push(pathRow('Project repo', dir));
      for (const dir of Array.isArray(status.extraWritableDirs) ? status.extraWritableDirs : []) writable.push(pathRow('Other allowed', dir));
      const readonly = [];
      for (const dir of Array.isArray(status.systemDirs) ? status.systemDirs : []) readonly.push(pathRow('System directories', dir, 'ro'));
      for (const dir of Array.isArray(status.toolDirs) ? status.toolDirs : []) readonly.push(pathRow('Toolchain', dir, 'ro'));
      for (const dir of Array.isArray(status.readonlyPaths) ? status.readonlyPaths : []) readonly.push(pathRow('Extra read-only', dir, 'ro'));
      readonly.push('<div class="sbw-row ro note"><span class="sbw-role">Other locations</span><span class="sbw-path">All unlisted directories are read-only</span></div>');
      const limits = status.limits || {};
      const backend = status.platform === 'win32' ? 'Windows restricted write token' : status.platform === 'linux' ? 'Linux Landlock' : String(status.platform || 'Unknown');
      bodyEl.innerHTML = `
        <div class="sbw-hero${unavailable ? ' warn' : ''}">
          <div class="sbw-hero-icon">${SHIELD_SVG}</div>
          <div class="sbw-hero-copy">
            <div class="sbw-hero-title">${unavailable ? 'Sandbox unavailable' : 'Write-restricted only'}</div>
            <div class="sbw-hero-desc">${unavailable
              ? 'The sandbox helper or permissions are not ready. Commands in tasks will be denied.'
              : 'Commands in the sandbox can read files the current user can read, but can only write to the writable locations listed below. Writes elsewhere are denied by the system.'}</div>
          </div>
        </div>
        ${unavailable && errorText ? `<div class="sbw-error">${esc(errorText)}</div>` : ''}
        <section class="sbw-section">
          <div class="sbw-section-head"><h2>Writable locations</h2><span>Only these locations can be modified</span></div>
          <div class="sbw-list">${rowsHtml(writable)}</div>
        </section>
        <section class="sbw-section">
          <div class="sbw-section-head"><h2>Read-only and non-writable</h2><span>Readable, writes are denied</span></div>
          <div class="sbw-list">${rowsHtml(readonly)}</div>
        </section>
        <section class="sbw-section">
          <div class="sbw-section-head"><h2>Runtime limits</h2></div>
          <div class="sbw-limits">
            <div class="sbw-limit"><div class="sbw-limit-label">Max processes</div><div class="sbw-limit-value">${esc(String(Number(limits.maxProcesses) || 0) || 'Unlimited')}</div></div>
            <div class="sbw-limit"><div class="sbw-limit-label">Memory limit</div><div class="sbw-limit-value">${esc(formatBytes(limits.memoryBytes))}</div></div>
            <div class="sbw-limit"><div class="sbw-limit-label">Sandbox backend</div><div class="sbw-limit-value">${esc(backend)}</div></div>
          </div>
        </section>`;
    }

    async function refresh() {
      if (!chainId) {
        status = null;
        error = 'Missing chain info; cannot read sandbox status.';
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
        error = String(err?.message || err || 'Failed to load status');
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
    const providerText = next => (next?.ok ? `${next.providerName || next.providerId || ''} · ${next.modelName || next.modelId || ''}` : 'Not configured');
    subcontent.innerHTML = `
      <div class="solo-head compact" data-window-drag>
        <span class="solo-title">Provider</span>
      </div>
      <div class="provider-form" data-window-drag>
        <div class="provider-current" id="provider-current">${esc(providerText(provider))}</div>
        <label class="field"><span class="field-label">Reasoning effort</span><select class="select-input" id="provider-effort">${['low', 'medium', 'high', 'max'].map(value => `<option value="${value}" ${value === (settings.reasoningEffort || 'low') ? 'selected' : ''}>${value}</option>`).join('')}</select></label>
        <label class="field"><span class="field-label">API Key</span><input class="text-input" id="provider-key" type="password" placeholder="${settings.hasApiKey ? 'Saved (leave blank to keep)' : 'Enter API Key'}" autocomplete="new-password"></label>
        <div class="provider-actions">
          <span class="provider-status" id="provider-status"></span>
          <button class="flat-btn primary" id="provider-save" type="button">Save</button>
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
        keyEl.placeholder = nextSettings.hasApiKey ? 'Saved (leave blank to keep)' : 'Enter API Key';
        currentEl.textContent = providerText(nextProvider);
        setStatus('Saved');
      } catch (error) {
        setStatus(error.message || 'Save failed', true);
      } finally {
        saveBtn.disabled = false;
      }
    });
    signalWindowReady();
  }

  /* ================= Goal board window ================= */
  function initGoalBoardWindow() {
    const projectId = String(params.get('projectId') || '').trim();
    if (!projectId) {
      renderEmpty('—');
      signalWindowReady();
      return;
    }
    let readySignaled = false;
    const markReady = () => { if (!readySignaled) { readySignaled = true; signalWindowReady(); } };
    document.title = 'Goal Board';
    subcontent.innerHTML = `<div class="gbw-window">
      <div class="gbw-head" data-window-drag>
        <div class="gbw-title-wrap">
          <div class="gbw-eyebrow">SHARED GOAL BOARD</div>
          <div class="gbw-title-line">
            <span class="gbw-title">Goal Board</span>
            <span class="gbw-proj" id="gbw-proj" hidden></span>
          </div>
        </div>
      </div>
      <div class="gbw-notice" id="gbw-notice" hidden></div>
      <div class="gbw-scroll" id="gbw-scroll"><div class="empty">Loading…</div></div>
    </div>`;
    const projEl = document.getElementById('gbw-proj');
    const noticeEl = document.getElementById('gbw-notice');
    const scrollEl = document.getElementById('gbw-scroll');
    const refreshBtn = document.getElementById('gbw-refresh');
    const statReqEl = document.getElementById('gbw-stat-req');
    const statGoalEl = document.getElementById('gbw-stat-goal');
    let board = {
      rawRequirements: [],
      activeGoals: [],
      goals: [],
      archivedRequirements: [],
      archivedTotal: 0,
      archivedHasMore: false,
      reports: [],
      conversations: {},
    };
    let loaded = false;
    let loading = false;
    let archivedLoading = false;
    let seq = 0;
    let refreshTimer = 0;
    let notice = '';
    const FOLD_KEY = 'yah.goalWindow.folds';
    let folded = { requirements: false, goals: false, archived: true };
    try {
      const saved = JSON.parse(localStorage.getItem(FOLD_KEY) || '{}');
      if (saved && typeof saved === 'object') {
        folded = {
          requirements: !!saved.requirements,
          goals: !!saved.goals,
          archived: saved.archived === undefined ? true : !!saved.archived,
        };
      }
    } catch (_) {}
    function saveFolds() {
      try { localStorage.setItem(FOLD_KEY, JSON.stringify(folded)); } catch (_) {}
    }
    const COLLAPSED_REQS_KEY = 'yah.goalWindow.collapsedReqs';
    const collapsedReqs = new Set();
    try {
      const saved = JSON.parse(localStorage.getItem(COLLAPSED_REQS_KEY) || '[]');
      if (Array.isArray(saved)) saved.forEach(id => { if (typeof id === 'string' && id) collapsedReqs.add(id); });
    } catch (_) {}
    function saveCollapsedReqs() {
      try { localStorage.setItem(COLLAPSED_REQS_KEY, JSON.stringify([...collapsedReqs])); } catch (_) {}
    }
    function toggleReqCollapsed(reqId) {
      const id = String(reqId || '').trim();
      if (!id) return;
      if (collapsedReqs.has(id)) collapsedReqs.delete(id);
      else collapsedReqs.add(id);
      saveCollapsedReqs();
      paint();
    }

    function pad2(value) { return String(value).padStart(2, '0'); }
    function fmtTime(ts) {
      const n = Number(ts) || 0;
      if (!n) return '';
      const d = new Date(n);
      if (Number.isNaN(d.getTime())) return '';
      return `${d.getMonth() + 1}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    }
    function goalStatusLabel(status) {
      return ({ open: 'Unclaimed', doing: 'In progress', done: 'Done', blocked: 'Blocked', cancelled: 'Cancelled' })[status] || status || 'Unclaimed';
    }
    function reqStatusLabel(status) {
      return ({ open: 'Unclaimed', doing: 'In progress', done: 'Done', blocked: 'Blocked', cancelled: 'Cancelled' })[status] || status || 'Unclaimed';
    }
    function convTitle(conversationId) {
      return board.conversations?.[conversationId]?.title || '';
    }
    function claimedWorkspace(goal) {
      const id = String(goal.claimedByConversationId || '').trim();
      return id ? (convTitle(id) || id) : '';
    }
    function testBundleMeta(goal) {
      const bundle = String(goal.testBundle || '').trim();
      if (!bundle) return '';
      const locked = String(goal.testBundleWorkspaceId || '').trim();
      return locked ? `Test bundle ${bundle} · ${convTitle(locked) || locked}` : `Test bundle ${bundle}`;
    }
    function withTestBundle(goal, meta) {
      const bundle = testBundleMeta(goal);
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
    function goalNestedMeta(goal) {
      const ws = claimedWorkspace(goal);
      let meta = '';
      if (goal.status === 'done') meta = ws ? `Done · ${ws}` : 'Done';
      else if (goal.status === 'doing') meta = ws ? `In progress · claimed by ${ws}` : 'In progress';
      else if (goal.status === 'open') meta = 'Unclaimed';
      else meta = goalStatusLabel(goal.status);
      return withTestBundle(goal, meta);
    }
    function goalFlatMeta(goal) {
      const ws = claimedWorkspace(goal);
      const tasks = Array.isArray(goal.tasks) ? goal.tasks : [];
      const taskPart = tasks.length ? ` · ${tasks.length} tasks` : '';
      let meta = '';
      if (goal.status === 'done') meta = `${ws ? `Done in ${ws}` : 'Done'}${taskPart}`;
      else if (goal.status === 'doing') meta = `${ws ? `Claimed by ${ws}` : 'In progress'}${taskPart}`;
      else if (goal.status === 'open') meta = `Unclaimed${taskPart}`;
      else meta = `${goalStatusLabel(goal.status)}${taskPart}`;
      return withTestBundle(goal, meta);
    }
    function reportHtml(report) {
      return `<details class="req-report">
        <summary><svg viewBox="0 0 12 12" width="10" height="10" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true"><path d="M3 1.8h4.2L9 3.6v6.6H3z"/><path d="M7 1.8v2h2"/></svg><span>Report · ${esc(report.title || 'Completion report')}</span><span class="req-report-time">${esc(fmtTime(report.createdAt))}</span></summary>
        <div class="req-report-body">${dom.rich(report.content || '')}</div>
      </details>`;
    }
    function goalGrowHtml(goal) {
      const status = ['open', 'doing', 'done', 'blocked', 'cancelled'].includes(goal.status) ? goal.status : 'open';
      const title = String(goal.description || goal.progressNote || goal.title || '');
      return `<div class="grow ${esc(status)}" data-goal-id="${esc(goal.id || '')}" title="${esc(title)}">
        ${goalMarkHtml(status)}
        <span class="gname">${esc(goal.title || '')}</span>
        <span class="gmeta">${esc(goalNestedMeta(goal))}</span>
      </div>`;
    }
    function goalRowHtml(goal, options = {}) {
      const status = ['open', 'doing', 'done', 'blocked', 'cancelled'].includes(goal.status) ? goal.status : 'open';
      const value = Math.max(0, Math.min(100, Number(goal.progress) || (status === 'done' ? 100 : 0)));
      const reqNo = options.reqNo || '';
      const reqTitle = String(options.reqTitle || '').slice(0, 34);
      const rel = reqNo
        ? `Under <b>${esc(reqNo)}${reqTitle ? ` · ${esc(reqTitle)}` : ''}</b> · ${esc(goalFlatMeta(goal))}`
        : `Standalone goal · ${esc(goalFlatMeta(goal))}`;
      const title = String(goal.description || goal.progressNote || goal.title || '');
      return `<div class="goal-row ${esc(status)}" data-goal-id="${esc(goal.id || '')}" title="${esc(title)}">
        ${goalMarkHtml(status)}
        <div class="goal-txt">
          <div class="goal-name">${esc(goal.title || '')}</div>
          <div class="goal-rel">${rel}</div>
        </div>
        <div class="goal-right">
          <span class="goal-state ${esc(status)}">${esc(goalStatusLabel(status))}</span>
          <span class="mini-bar"><i style="width:${value}%"></i></span>
          <span class="goal-pct">${value}%</span>
        </div>
      </div>`;
    }
    function reqFoldButton(id, collapsed) {
      return `<button class="req-fold-btn" type="button" data-req-fold="${esc(id)}" aria-expanded="${collapsed ? 'false' : 'true'}" title="${collapsed ? 'Expand requirement' : 'Collapse requirement'}"><svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 4.5 6 8l3.5-3.5"/></svg></button>`;
    }
    function archivedRowHtml(item, index) {
      const reports = Array.isArray(item.reports) ? item.reports : [];
      const goals = Array.isArray(item.goals) ? item.goals : [];
      const doneCount = goals.filter(goal => goal.status === 'done').length;
      const origin = convTitle(item.conversationId);
      const status = item.status === 'cancelled' ? 'cancelled' : 'done';
      const collapsed = collapsedReqs.has(String(item.id || ''));
      const completion = item.completionNote ? `<div class="req-note">${esc(item.completionNote)}</div>` : '';
      return `<article class="req archived ${esc(status)}${collapsed ? ' collapsed' : ''}" data-req-id="${esc(item.id || '')}">
        <div class="req-row">
          ${reqFoldButton(item.id, collapsed)}
          <span class="req-no">${pad2(index + 1)}</span>
          <div class="req-main">
            <p class="req-text">${esc(item.input || '')}</p>
            <div class="req-meta">
              ${reqStateHtml(status)}
              <span>Goals ${doneCount}/${goals.length}</span>
              ${origin ? `<span class="dot"></span><span>From ${esc(origin)}</span>` : ''}
            </div>
            ${YAH.dom.requirementTimeHtml(item)}
          </div>
          <div class="req-progress"><span>${status === 'done' ? 100 : 0}%</span><span class="bar"><i style="width:${status === 'done' ? 100 : 0}%"></i></span></div>
        </div>
        <div class="req-detail">
          ${completion}
          ${reports.length ? reports.map(reportHtml).join('') : ''}
        </div>
      </article>`;
    }
    function byCreatedTime(a, b) {
      return (Number(a?.createdAt) || 0) - (Number(b?.createdAt) || 0);
    }
    function renderHtml() {
      const raws = Array.isArray(board.rawRequirements) ? board.rawRequirements : [];
      const activeGoals = (Array.isArray(board.activeGoals) ? board.activeGoals : []).slice().sort(byCreatedTime);
      const unfinishedGoals = (Array.isArray(board.goals) ? board.goals : []).slice().sort(byCreatedTime);
      const archivedRaws = Array.isArray(board.archivedRequirements) ? board.archivedRequirements : [];
      const allReports = Array.isArray(board.reports) ? board.reports : [];
      const goalsByReq = new Map();
      for (const goal of activeGoals) {
        const key = String(goal.rawRequirementId || '');
        if (!goalsByReq.has(key)) goalsByReq.set(key, []);
        goalsByReq.get(key).push(goal);
      }
      const reqNoById = new Map();
      const reqTitleById = new Map();
      raws.forEach((raw, index) => {
        reqNoById.set(raw.id, pad2(index + 1));
        reqTitleById.set(raw.id, String(raw.input || '').replace(/\s+/g, ' ').trim().slice(0, 34));
      });
      const rawHtml = raws.length
        ? raws.map((item, index) => {
            const reports = Array.isArray(item.reports) ? item.reports : [];
            const linkedGoals = goalsByReq.get(item.id) || [];
            const doneCount = linkedGoals.filter(goal => goal.status === 'done').length;
            const displayStatus = reqDisplayStatus(item, linkedGoals);
            const progress = linkedGoals.length
              ? (item.status === 'done' ? 100 : Math.max(0, Math.min(100, Number(item.progress) || 0)))
              : 0;
            const origin = convTitle(item.conversationId);
            const collapsed = collapsedReqs.has(String(item.id || ''));
            const goalRows = linkedGoals.length
              ? linkedGoals.map(goalGrowHtml).join('')
              : '<div class="empty" style="padding:10px 0 4px">No goals</div>';
            const completion = item.completionNote ? `<div class="req-note">${esc(item.completionNote)}</div>` : '';
            return `<article class="req ${esc(displayStatus)}${collapsed ? ' collapsed' : ''}" data-req-id="${esc(item.id || '')}">
              <div class="req-row">
                ${reqFoldButton(item.id, collapsed)}
                <span class="req-no">${pad2(index + 1)}</span>
                <div class="req-main">
                  <p class="req-text">${esc(item.input || '')}</p>
                  <div class="req-meta">
                    ${reqStateHtml(displayStatus)}
                    <span>Goals ${doneCount}/${linkedGoals.length}</span>
                    ${origin ? `<span class="dot"></span><span>From ${esc(origin)}</span>` : ''}
                  </div>
                  ${YAH.dom.requirementTimeHtml(item)}
                </div>
                <div class="req-progress"><span>${progress}%</span><span class="bar"><i style="width:${progress}%"></i></span></div>
              </div>
              <div class="req-detail">
                <div class="req-goals">${goalRows}</div>
                ${completion}
                ${reports.length ? reports.map(reportHtml).join('') : ''}
              </div>
            </article>`;
          }).join('')
        : '<div class="empty">No requirements</div>';
      const archivedHtml = archivedRaws.length
        ? archivedRaws.map((item, index) => archivedRowHtml(item, index)).join('')
        : (archivedLoading ? '<div class="empty">Loading…</div>' : '<div class="empty">No archived requirements</div>');
      const archivedTotal = Math.max(Number(board.archivedTotal) || 0, archivedRaws.length);
      const archivedFoot = board.archivedHasMore
        ? `<div class="archived-foot"><button class="load-more" type="button" data-gv-load-archived${archivedLoading ? ' disabled' : ''}>${archivedLoading ? 'Loading…' : 'Load more'}</button></div>`
        : (archivedTotal > 0 ? `<div class="archived-end">Showing all ${archivedTotal}</div>` : '');
      const flatGoals = unfinishedGoals.slice().sort(byCreatedTime);
      const goalsHtml = flatGoals.length
        ? flatGoals.map(goal => goalRowHtml(goal, {
            reqNo: reqNoById.get(goal.rawRequirementId) || '',
            reqTitle: reqTitleById.get(goal.rawRequirementId) || '',
          })).join('')
        : '<div class="empty">No unfinished goals</div>';
      const looseReports = allReports.filter(report => !report.requirementId);
      const looseReportsHtml = looseReports.length
        ? `<div class="goal-loose-reports">${looseReports.map(reportHtml).join('')}</div>`
        : '';
      const foldHtml = (key, title, count, hint, bodyHtml) => {
        const isFolded = !!folded[key];
        return `<section class="fold${isFolded ? ' collapsed' : ''}" data-gv-section="${key}">
          <button class="fold-head" type="button" data-gv-fold="${key}" aria-expanded="${isFolded ? 'false' : 'true'}">
            <span class="fold-name">
              <svg class="chev" viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 4.5 6 8l3.5-3.5"/></svg>
              ${title} <em>${count}</em>
            </span>
            <span class="fold-hint">${hint}</span>
          </button>
          <div class="fold-body">${bodyHtml}</div>
        </section>`;
      };
      const heartbeatHtml = YAH.dom.goalActivityHtml(board);
      return `${heartbeatHtml}
        ${foldHtml('requirements', 'Requirements', raws.length, 'Goals grouped by requirement', `${rawHtml}${looseReportsHtml}`)}
        ${foldHtml('archived', 'Archived', archivedTotal, 'Completed · sorted by time', `${archivedHtml}${archivedFoot}`)}
        ${foldHtml('goals', 'Goals', flatGoals.length, 'Shared across all chains · claim your own', `<div class="goals-list">${goalsHtml}</div>`)}`;
    }
    function paint() {
      noticeEl.hidden = !notice;
      noticeEl.textContent = notice;
      const raws = Array.isArray(board.rawRequirements) ? board.rawRequirements : [];
      const goals = Array.isArray(board.goals) ? board.goals : [];
      if (statReqEl) statReqEl.textContent = `${raws.length} requirements`;
      if (statGoalEl) statGoalEl.textContent = `${goals.length} goals`;
      if (loaded) {
        const previousScroll = scrollEl.scrollTop;
        scrollEl.innerHTML = renderHtml();
        scrollEl.scrollTop = previousScroll;
      } else if (!loading) {
        scrollEl.innerHTML = '<div class="empty">—</div>';
      }
    }
    async function loadArchivedMore() {
      if (archivedLoading || !board.archivedHasMore) return;
      archivedLoading = true;
      paint();
      try {
        const offset = (board.archivedRequirements || []).length;
        const res = await api.getArchivedGoals(projectId, { offset, limit: 10 });
        const more = Array.isArray(res?.archivedRequirements) ? res.archivedRequirements : [];
        board.archivedRequirements = [...(board.archivedRequirements || []), ...more];
        board.archivedTotal = Number(res?.archivedTotal) || board.archivedTotal;
        board.archivedHasMore = res?.archivedHasMore === true;
        board.conversations = { ...(board.conversations || {}), ...(res?.conversations || {}) };
        notice = '';
      } catch (error) {
        notice = `Failed to load archived requirements: ${error?.message || error}`;
      } finally {
        archivedLoading = false;
        paint();
      }
    }
    async function load() {
      const my = ++seq;
      loading = true;
      try {
        const res = await api.getGoals(projectId);
        if (my !== seq) return;
        const archived = Array.isArray(res?.archivedRequirements) ? res.archivedRequirements : [];
        board = {
          rawRequirements: Array.isArray(res?.rawRequirements) ? res.rawRequirements : [],
          activeGoals: Array.isArray(res?.activeGoals) ? res.activeGoals : [],
          goals: Array.isArray(res?.goals) ? res.goals : [],
          archivedRequirements: archived,
          archivedTotal: Number(res?.archivedTotal) || archived.length,
          archivedHasMore: res?.archivedHasMore === true,
          reports: Array.isArray(res?.reports) ? res.reports : [],
          conversations: res?.conversations || {},
        };
        loaded = true;
        archivedLoading = false;
        notice = '';
      } catch (error) {
        if (my !== seq) return;
        if (!loaded) {
          notice = `Failed to load Goal Board: ${error?.message || error}`;
          scrollEl.innerHTML = '<div class="empty">—</div>';
        }
      } finally {
        if (my === seq) {
          loading = false;
          paint();
          markReady();
        }
      }
    }
    function scheduleRefresh() {
      if (refreshTimer) return;
      refreshTimer = setTimeout(() => {
        refreshTimer = 0;
        load();
      }, 220);
    }
    refreshBtn?.addEventListener('click', () => {
      refreshBtn.classList.add('spin');
      setTimeout(() => refreshBtn.classList.remove('spin'), 360);
      load();
    });
    scrollEl.addEventListener('click', ev => {
      const reqFoldBtn = ev.target?.closest?.('[data-req-fold]');
      if (reqFoldBtn) {
        ev.preventDefault();
        toggleReqCollapsed(reqFoldBtn.dataset.reqFold);
        return;
      }
      const moreBtn = ev.target?.closest?.('[data-gv-load-archived]');
      if (moreBtn) {
        ev.preventDefault();
        loadArchivedMore();
        return;
      }
      const btn = ev.target?.closest?.('[data-gv-fold]');
      if (!btn) return;
      const key = btn.dataset.gvFold;
      if (!key || !Object.prototype.hasOwnProperty.call(folded, key)) return;
      ev.preventDefault();
      folded[key] = !folded[key];
      saveFolds();
      paint();
    });
    scrollEl.addEventListener('scroll', () => {
      if (folded.archived || archivedLoading || !board.archivedHasMore) return;
      if (scrollEl.scrollTop + scrollEl.clientHeight >= scrollEl.scrollHeight - 140) {
        loadArchivedMore();
      }
    }, { passive: true });
    setInterval(() => YAH.dom.refreshElapsedTimes(scrollEl), 1000);
    api.subscribeEvents(event => {
      if (!event || !event.type) return;
      if (event.type === 'goals' || event.type === 'report') {
        if (event.projectId && event.projectId !== projectId) return;
        scheduleRefresh();
      } else if (event.type === 'block') {
        const status = String(event.block?.status || '');
        const cid = String(event.block?.conversationId || '');
        if (cid && board.conversations?.[cid] && ['running', 'waiting', 'done', 'error', 'cancelled'].includes(status)) scheduleRefresh();
      } else if (event.type === 'blocks.deleted' || event.type === 'blocks.archived') {
        scheduleRefresh();
      }
    });
    api.listProjects().then(res => {
      const project = (res?.projects || []).find(item => item.id === projectId);
      if (project?.name && projEl) {
        projEl.textContent = project.name;
        projEl.hidden = false;
      }
    }).catch(() => {});
    load();
  }

  setupChrome();
  renderSkeleton();
  YAH.perf?.mark?.('skeleton-rendered');
  YAH.perf?.paint?.('first-paint');
  if (mode === 'block') initBlockWindow();
  else if (mode === 'work-memory') initWorkMemoryWindow();
  else if (mode === 'goal-board') initGoalBoardWindow();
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
