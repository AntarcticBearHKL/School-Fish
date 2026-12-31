'use strict';

(function () {
  const YAH = (window.YAH = window.YAH || {});
  const { esc } = YAH.dom;

  const canvasWrap = document.getElementById('canvas-wrap');
  const drawer = document.getElementById('question-drawer');
  const progressEl = document.getElementById('question-progress');
  const textEl = document.getElementById('question-text');
  const optionsEl = document.getElementById('question-options');
  const answerEl = document.getElementById('question-answer');
  const errorEl = document.getElementById('question-error');
  const prevBtn = document.getElementById('question-prev');
  const nextBtn = document.getElementById('question-next');
  const refuseBtn = document.getElementById('question-refuse');
  const dotsEl = document.getElementById('question-dots');

  let callbacks = {};
  let active = null;
  let activeKey = '';
  let busy = false;
  const drafts = new Map();
  const submitted = new Map();

  function configure(next) { callbacks = { ...callbacks, ...(next || {}) }; }

  function normalizeQuestions(pending) {
    const list = Array.isArray(pending?.payload?.questions) ? pending.payload.questions : [];
    const questions = list.map(item => {
      if (typeof item === 'string') return { question: item, options: [] };
      const source = item && typeof item === 'object' ? item : {};
      const options = Array.isArray(source.options) ? source.options.map(option => {
        if (typeof option === 'string') return { label: option, description: '' };
        if (!option || typeof option !== 'object') return null;
        const label = String(option.label || option.text || '').trim();
        if (!label) return null;
        return { label, description: String(option.description || '') };
      }).filter(Boolean) : [];
      return { question: String(source.question || source.text || ''), options };
    }).filter(item => item.question);
    return questions.length ? questions : [{ question: 'Please provide more information', options: [] }];
  }

  // The canvas drawer handles both pending types with the same bottom-sheet
  // design: `question` (tool asks the user) and `approval` (tool needs review).
  function waitingPendings() {
    const conv = YAH.state.state.conversation;
    if (!conv) return [];
    const list = [];
    for (const block of conv.blocks || []) {
      if (block.status !== 'waiting') continue;
      const type = block.pending?.type;
      if (type !== 'question' && type !== 'approval') continue;
      list.push({ block, pending: block.pending, questions: type === 'question' ? normalizeQuestions(block.pending) : null });
    }
    return list;
  }

  function currentTarget() {
    const list = waitingPendings();
    const pendingIds = new Set(list.map(item => item.pending.id));
    for (const id of [...submitted.keys()]) {
      if (!pendingIds.has(id)) submitted.delete(id);
    }
    for (const item of list) {
      if (submitted.get(item.pending.id) === item.block.id) continue;
      return item;
    }
    return null;
  }

  function draftFor(block, pending, questions) {
    const key = `${block.id}:${pending.id}`;
    let draft = drafts.get(key);
    if (!draft || draft.answers.length !== questions.length) {
      draft = { index: 0, answers: Array(questions.length).fill(''), modes: Array(questions.length).fill('') };
      drafts.set(key, draft);
    }
    if (!Array.isArray(draft.modes) || draft.modes.length !== questions.length) {
      draft.modes = Array(questions.length).fill('');
    }
    return { key, draft };
  }

  function close() {
    drawer.classList.remove('open');
    drawer.setAttribute('aria-hidden', 'true');
    canvasWrap.classList.remove('question-open');
    active = null;
    activeKey = '';
    busy = false;
  }

  function setBusy(value) {
    busy = value;
    if (!active) {
      prevBtn.disabled = true;
      nextBtn.disabled = true;
      refuseBtn.disabled = true;
      return;
    }
    if (active.kind === 'approval') {
      prevBtn.disabled = true;
      nextBtn.disabled = value;
      refuseBtn.disabled = value;
      return;
    }
    prevBtn.disabled = value || active.draft.index <= 0;
    nextBtn.disabled = value;
    refuseBtn.disabled = value;
  }

  function renderOptions(question, selectedLabel, locked) {
    const options = Array.isArray(question.options) ? question.options : [];
    if (!options.length) {
      optionsEl.innerHTML = '';
      optionsEl.style.display = 'none';
      return;
    }
    optionsEl.style.display = '';
    optionsEl.innerHTML = options.map((option, index) => {
      const selected = !locked && selectedLabel === option.label;
      const desc = option.description ? `<span class="question-option-desc">${esc(option.description)}</span>` : '';
      return `<button class="question-option${selected ? ' selected' : ''}" type="button" data-option-index="${index}"${locked ? ' disabled' : ''}><span>${esc(option.label)}</span>${desc}</button>`;
    }).join('');
  }

  function updateDots() {
    if (!active) return;
    const { questions, draft } = active;
    dotsEl.innerHTML = questions.length > 1
      ? questions.map((_, index) => `<span class="question-dot${index === draft.index ? ' active' : ''}${String(draft.answers[index] || '').trim() ? ' done' : ''}"></span>`).join('')
      : '';
  }

  function renderPage() {
    if (!active) return;
    const { questions, draft } = active;
    const question = questions[draft.index] || { question: '', options: [] };
    const mode = draft.modes[draft.index] || '';
    const answer = draft.answers[draft.index] || '';
    const hasOptions = Array.isArray(question.options) && question.options.length > 0;
    const custom = mode === 'input';
    progressEl.textContent = `${draft.index + 1} / ${questions.length}`;
    textEl.textContent = question.question || '';
    answerEl.style.display = '';
    answerEl.value = custom ? answer : '';
    answerEl.placeholder = hasOptions ? 'Or type a custom answer…' : 'Type your answer…';
    renderOptions(question, mode === 'option' ? answer : '', custom);
    errorEl.textContent = '';
    updateDots();
    refuseBtn.textContent = 'Decline to Answer';
    prevBtn.textContent = 'Previous';
    prevBtn.style.visibility = questions.length > 1 ? 'visible' : 'hidden';
    nextBtn.textContent = draft.index >= questions.length - 1 ? 'Submit Answers' : 'Next';
    setBusy(false);
  }

  function renderApproval() {
    if (!active) return;
    const pending = active.pending;
    const tool = String(pending?.payload?.tool || 'tool');
    const args = pending?.payload?.arguments ?? {};
    const timeout = pending?.payload?.timeout;
    let argsText;
    try { argsText = JSON.stringify(args, null, 2); } catch (_) { argsText = String(args); }
    if (argsText === '{}' || argsText === 'undefined' || argsText === 'null') argsText = '(No arguments)';
    if (timeout) {
      const seconds = Math.max(1, Math.round((Number(timeout.ms) || 0) / 1000));
      progressEl.textContent = 'Execution Timed Out';
      textEl.textContent = `Tool "${tool}" has been running for over ${seconds} seconds without finishing. Keep waiting?`;
    } else {
      progressEl.textContent = 'Tool Review';
      textEl.textContent = `Allow tool "${tool}" to run?`;
    }
    optionsEl.style.display = '';
    optionsEl.innerHTML = `<div class="approval-box"><div class="approval-head"><span class="approval-label">Tool</span><span class="approval-name">${esc(tool)}</span></div><pre class="approval-args">${esc(argsText)}</pre></div>`;
    answerEl.style.display = 'none';
    answerEl.value = '';
    errorEl.textContent = '';
    dotsEl.innerHTML = '';
    refuseBtn.textContent = timeout ? 'Stop Tool' : 'Deny';
    prevBtn.style.visibility = 'hidden';
    nextBtn.textContent = timeout ? 'Keep Waiting' : 'Allow';
    setBusy(false);
  }

  function render(force = false) {
    const target = currentTarget();
    if (!target) {
      if (active || drawer.classList.contains('open')) close();
      return;
    }
    if (target.pending.type === 'approval') {
      const key = `${target.block.id}:${target.pending.id}`;
      if (!force && activeKey === key && active?.kind === 'approval' && drawer.classList.contains('open')) return;
      active = { kind: 'approval', block: target.block, pending: target.pending, key };
      activeKey = key;
      drawer.classList.add('open');
      drawer.setAttribute('aria-hidden', 'false');
      canvasWrap.classList.add('question-open');
      renderApproval();
      return;
    }
    const { key, draft } = draftFor(target.block, target.pending, target.questions);
    if (!force && activeKey === key && active?.kind === 'question' && drawer.classList.contains('open')) return;
    active = { kind: 'question', block: target.block, pending: target.pending, questions: target.questions, draft, key };
    activeKey = key;
    drawer.classList.add('open');
    drawer.setAttribute('aria-hidden', 'false');
    canvasWrap.classList.add('question-open');
    renderPage();
  }

  function saveCurrentAnswer() {
    if (!active) return;
    const index = active.draft.index;
    if (active.draft.modes[index] === 'option') return;
    const value = answerEl.value.trim();
    active.draft.answers[index] = value;
    active.draft.modes[index] = value ? 'input' : '';
  }

  function selectOption(index) {
    if (!active) return;
    const draftIndex = active.draft.index;
    if (active.draft.modes[draftIndex] === 'input' && answerEl.value.trim()) return;
    const question = active.questions[draftIndex];
    const option = question?.options?.[index];
    if (!option) return;
    active.draft.answers[draftIndex] = option.label;
    active.draft.modes[draftIndex] = 'option';
    answerEl.value = '';
    answerEl.placeholder = Array.isArray(question.options) && question.options.length ? 'Or type a custom answer…' : 'Type your answer…';
    renderOptions(question, option.label, false);
    updateDots();
    errorEl.textContent = '';
  }

  async function submitAll() {
    if (!active || busy || active.kind !== 'question') return;
    const { block, pending, questions, draft, key } = active;
    for (let i = 0; i < questions.length; i += 1) {
      if (!String(draft.answers[i] || '').trim()) {
        draft.index = i;
        renderPage();
        errorEl.textContent = 'Please answer all questions first.';
        answerEl.focus();
        return;
      }
    }
    const answer = questions.map((item, index) => `${item.question || `Question ${index + 1}`}: ${String(draft.answers[index]).trim()}`).join('\n');
    submitted.set(pending.id, block.id);
    setBusy(true);
    errorEl.textContent = '';
    try {
      await callbacks.onResolve?.(block.id, { pendingId: pending.id, answer });
      drafts.delete(key);
      close();
      render();
    } catch (error) {
      submitted.delete(pending.id);
      setBusy(false);
      errorEl.textContent = error.message || 'Failed to submit answer';
    }
  }

  async function resolveApproval(decision) {
    if (!active || active.kind !== 'approval' || busy) return;
    const { block, pending } = active;
    submitted.set(pending.id, block.id);
    setBusy(true);
    errorEl.textContent = '';
    try {
      await callbacks.onResolve?.(block.id, { pendingId: pending.id, decision });
      close();
      render();
    } catch (error) {
      submitted.delete(pending.id);
      // The pending item was already cleared elsewhere (for example a timed-out
      // tool finished on its own and auto-resumed the Block): just refresh.
      if (error?.status === 409) { close(); render(); return; }
      setBusy(false);
      const timedOut = !!pending.payload?.timeout;
      errorEl.textContent = error.message || (decision === 'allow'
        ? (timedOut ? 'Failed to keep waiting' : 'Failed to allow execution')
        : (timedOut ? 'Failed to stop tool' : 'Failed to deny execution'));
    }
  }

  async function refuseAll() {
    if (!active || busy) return;
    if (active.kind === 'approval') { resolveApproval('deny'); return; }
    const { block, pending, key } = active;
    submitted.set(pending.id, block.id);
    setBusy(true);
    errorEl.textContent = '';
    try {
      await callbacks.onResolve?.(block.id, { pendingId: pending.id, answer: 'User declined to answer' });
      drafts.delete(key);
      close();
      render();
    } catch (error) {
      submitted.delete(pending.id);
      setBusy(false);
      errorEl.textContent = error.message || 'Submission failed';
    }
  }

  refuseBtn.addEventListener('click', refuseAll);
  optionsEl.addEventListener('click', ev => {
    const option = ev.target.closest('[data-option-index]');
    if (!option) return;
    selectOption(Number(option.dataset.optionIndex));
  });
  answerEl.addEventListener('input', () => {
    if (!active || active.kind !== 'question') return;
    const index = active.draft.index;
    const value = answerEl.value;
    const trimmed = value.trim();
    active.draft.answers[index] = trimmed ? value : '';
    active.draft.modes[index] = trimmed ? 'input' : '';
    const locked = Boolean(trimmed);
    for (const option of optionsEl.querySelectorAll('.question-option')) {
      option.classList.remove('selected');
      option.disabled = locked;
    }
    updateDots();
    errorEl.textContent = '';
  });
  prevBtn.addEventListener('click', () => {
    if (!active || busy || active.kind !== 'question') return;
    saveCurrentAnswer();
    if (active.draft.index <= 0) return;
    active.draft.index -= 1;
    renderPage();
  });
  nextBtn.addEventListener('click', () => {
    if (!active || busy) return;
    if (active.kind === 'approval') { resolveApproval('allow'); return; }
    saveCurrentAnswer();
    const current = String(active.draft.answers[active.draft.index] || '').trim();
    if (!current) {
      errorEl.textContent = 'Please answer the current question first.';
      if (active.draft.modes[active.draft.index] !== 'option') answerEl.focus();
      return;
    }
    errorEl.textContent = '';
    if (active.draft.index >= active.questions.length - 1) {
      submitAll();
      return;
    }
    active.draft.index += 1;
    renderPage();
  });
  answerEl.addEventListener('keydown', ev => {
    if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) {
      ev.preventDefault();
      nextBtn.click();
    }
  });

  YAH.questionDrawer = { configure, render, close };
})();
