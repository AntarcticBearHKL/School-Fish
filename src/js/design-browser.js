'use strict';

// Right-panel HTML design browser. Every design opens in a tab with a
// browser-like tab strip and version bar. HTML previews run inside sandboxed
// iframes; while a design_review is active the injected page script drives
// Ctrl+Left region capture, Ctrl+Right standalone requirements, and
// Ctrl+Enter sending. Feedback is queued in memory and sent optimistically.
(function () {
  const TMF = (window.TMF = window.TMF || {});
  const api = TMF.api;
  const { esc } = TMF.dom;

  const rootEl = document.getElementById('design-browser');
  const tabsEl = document.getElementById('db-tabs');
  const locationEl = document.getElementById('db-location');
  const versionEl = document.getElementById('db-version');
  const stateEl = document.getElementById('db-state');
  const sendEl = document.getElementById('db-send');
  const viewEl = document.getElementById('db-view');
  const emptyEl = document.getElementById('db-empty');
  const queueEl = document.getElementById('db-queue');

  const MAX_ITEMS = 30;
  const MAX_ANNOTATIONS = 30;
  const MAX_REQUIREMENTS = 20;
  const MAX_TEXT = 4000;

  let callbacks = {};
  let visible = true;
  let projectId = '';
  let loadedProjectId = '';
  let loading = false;
  let loadSeq = 0;
  let designs = new Map();
  let tabs = [];
  let activeId = '';
  const panes = new Map();
  const reviewStates = new Map();
  const pendingRegions = new Map();
  const queuedDesignEvents = [];
  let itemSeq = 0;

  function configure(next) {
    callbacks = { ...callbacks, ...(next || {}) };
  }

  function currentProjectId() {
    const state = TMF.state?.state || {};
    return String(
      state.activeProjectId
      || state.conversation?.projectId
      || (state.projects || []).find(project => project.kind !== 'rhsi')?.id
      || (state.projects || [])[0]?.id
      || ''
    );
  }

  function nextItemId() {
    itemSeq += 1;
    return `it_${Date.now().toString(36)}_${itemSeq}`;
  }

  function designVersionList(design) {
    const list = Array.isArray(design?.versions) ? design.versions : [];
    return list.map(item => Number(item?.version) || 0).filter(n => n > 0).sort((a, b) => a - b);
  }

  function validVersion(design, wanted) {
    const versions = designVersionList(design);
    const n = Math.floor(Number(wanted) || 0);
    if (n > 0 && versions.includes(n)) return n;
    const latest = Number(design?.latestVersion) || 0;
    if (latest > 0 && (!versions.length || versions.includes(latest))) return latest;
    return versions.length ? versions[versions.length - 1] : 1;
  }

  function reviewKey(design) {
    const review = design?.activeReview;
    if (!review || !review.blockId || !review.pendingId) return '';
    return `${review.blockId}:${review.pendingId}:${Number(review.version) || 0}`;
  }

  function tabFor(designId) {
    return tabs.find(tab => tab.designId === designId) || null;
  }

  function tabVersion(designId) {
    const design = designs.get(designId);
    const tab = tabFor(designId);
    if (!design) return 1;
    return validVersion(design, tab?.version ?? design.activeReview?.version ?? design.latestVersion);
  }

  function newReviewState(design) {
    const review = design.activeReview;
    return {
      key: reviewKey(design),
      blockId: String(review.blockId || ''),
      pendingId: String(review.pendingId || ''),
      version: Number(review.version) || validVersion(design, design.latestVersion),
      items: [],
      sending: false,
      resolvedKey: '',
      error: '',
    };
  }

  function reviewStateFor(design) {
    if (!design) return null;
    const key = reviewKey(design);
    const existing = reviewStates.get(design.id) || null;
    if (!key) {
      if (existing && existing.sending) return existing;
      if (existing) reviewStates.delete(design.id);
      return null;
    }
    if (!existing) {
      const state = newReviewState(design);
      reviewStates.set(design.id, state);
      return state;
    }
    if (existing.key !== key) {
      if (existing.sending) return existing;
      const state = newReviewState(design);
      reviewStates.set(design.id, state);
      return state;
    }
    return existing;
  }

  function isActiveReviewState(design, state) {
    const key = reviewKey(design);
    return !!(key && state && state.key === key && !state.sending && !state.resolvedKey);
  }

  function isReviewActive(design) {
    if (!reviewKey(design)) return false;
    return isActiveReviewState(design, reviewStateFor(design));
  }

  function cleanupReviewStates() {
    for (const [id, state] of [...reviewStates]) {
      const design = designs.get(id);
      const key = design ? reviewKey(design) : '';
      if (state.sending) continue;
      if (!key || key !== state.key) reviewStates.delete(id);
    }
  }

  /* ---------------- persistence ---------------- */
  function storageKey(pid) {
    return `tmf.browser.tabs.${pid}`;
  }

  function loadSavedTabs(pid) {
    try {
      const raw = JSON.parse(localStorage.getItem(storageKey(pid)) || 'null');
      if (!raw || !Array.isArray(raw.tabs)) return null;
      return raw;
    } catch (_) {
      return null;
    }
  }

  function saveTabs() {
    if (!projectId || loadedProjectId !== projectId) return;
    try {
      localStorage.setItem(storageKey(projectId), JSON.stringify({
        tabs: tabs.map(tab => ({ designId: tab.designId, version: tab.version, followLatest: tab.followLatest !== false })),
        activeId,
      }));
    } catch (_) {}
  }

  function restoreTabs(pid) {
    const saved = loadSavedTabs(pid);
    const seen = new Set();
    if (saved) {
      for (const item of saved.tabs || []) {
        const id = String(item?.designId || '').trim();
        const design = designs.get(id);
        if (!design || seen.has(id)) continue;
        if (design.status === 'closed' && !design.activeReview) continue;
        seen.add(id);
        const followLatest = item.followLatest !== false;
        const version = design.activeReview
          ? validVersion(design, design.activeReview.version)
          : validVersion(design, followLatest ? design.latestVersion : item.version);
        tabs.push({ designId: id, version, followLatest });
      }
      activeId = tabs.some(tab => tab.designId === saved.activeId) ? String(saved.activeId) : '';
    }
    if (!activeId && tabs.length) activeId = tabs[tabs.length - 1].designId;
    for (const design of designs.values()) {
      if (!design.activeReview || tabs.some(tab => tab.designId === design.id)) continue;
      tabs.push({
        designId: design.id,
        version: validVersion(design, design.activeReview.version),
        followLatest: true,
      });
      activeId = design.id;
    }
  }

  /* ---------------- panes / previews ---------------- */
  function destroyPane(designId) {
    const pane = panes.get(designId);
    if (!pane) return;
    panes.delete(designId);
    try { pane.iframe.src = 'about:blank'; } catch (_) {}
    try { pane.el.remove(); } catch (_) {}
  }

  function destroyAllPanes() {
    for (const id of [...panes.keys()]) destroyPane(id);
  }

  function clearPendingRegionsForDesign(designId) {
    for (const [id, entry] of [...pendingRegions]) {
      if (entry.designId === designId) pendingRegions.delete(id);
    }
  }

  function postReviewState(designId) {
    const pane = panes.get(designId);
    if (!pane) return;
    const design = designs.get(designId) || null;
    const active = design ? isReviewActive(design) : false;
    try {
      pane.iframe.contentWindow?.postMessage({ source: 'tmf-parent', type: 'tmf-review-state', active }, '*');
    } catch (_) {}
  }

  function syncPanes() {
    for (const id of [...panes.keys()]) {
      if (!tabs.some(tab => tab.designId === id)) destroyPane(id);
    }
    if (!viewEl) return;
    for (const tab of tabs) {
      const design = designs.get(tab.designId);
      if (!design) continue;
      let pane = panes.get(tab.designId);
      if (!pane) {
        const el = document.createElement('div');
        el.className = 'db-pane';
        el.dataset.dbPane = tab.designId;
        const iframe = document.createElement('iframe');
        iframe.className = 'db-frame';
        iframe.setAttribute('sandbox', 'allow-scripts allow-forms allow-modals allow-popups');
        iframe.setAttribute('title', String(design.title || 'Design preview'));
        iframe.addEventListener('load', () => postReviewState(tab.designId));
        el.appendChild(iframe);
        pane = { el, iframe, src: '' };
        panes.set(tab.designId, pane);
        if (queueEl && queueEl.parentNode === viewEl) viewEl.insertBefore(el, queueEl);
        else viewEl.appendChild(el);
      }
      pane.el.hidden = !visible || tab.designId !== activeId;
      const title = String(design.title || 'Design preview');
      if (pane.iframe.getAttribute('title') !== title) pane.iframe.setAttribute('title', title);
      const version = validVersion(design, tab.version);
      if (Number(tab.version) !== version) tab.version = version;
      const src = `/api/designs/${encodeURIComponent(design.id)}/preview?version=${version}&annotate=1`;
      if (pane.src !== src) {
        pane.src = src;
        clearPendingRegionsForDesign(tab.designId);
        try { pane.iframe.src = src; } catch (_) {}
      }
    }
  }

  /* ---------------- rendering ---------------- */
  function renderTabs() {
    if (!tabsEl) return;
    if (!tabs.length) {
      tabsEl.innerHTML = '';
      return;
    }
    tabsEl.innerHTML = tabs.map(tab => {
      const design = designs.get(tab.designId) || {};
      const title = String(design.title || tab.designId || 'Design');
      const active = visible && tab.designId === activeId;
      const reviewing = !!reviewKey(design) && isReviewActive(design);
      return `<div class="db-tab${active ? ' active' : ''}${reviewing ? ' reviewing' : ''}" role="tab" tabindex="0" aria-selected="${active ? 'true' : 'false'}" data-db-tab="${esc(tab.designId)}" title="${esc(title)}">` +
        `<span class="db-tab-dot" aria-hidden="true"></span>` +
        `<span class="db-tab-title">${esc(title)}</span>` +
        `<button class="db-tab-close" type="button" data-db-close="${esc(tab.designId)}" title="Close tab" aria-label="Close tab ${esc(title)}">×</button>` +
        `</div>`;
    }).join('');
  }

  function renderToolbar() {
    const design = activeId ? designs.get(activeId) : null;
    if (!design) {
      if (locationEl) { locationEl.innerHTML = ''; locationEl.title = ''; }
      if (versionEl) { versionEl.hidden = true; versionEl.innerHTML = ''; versionEl.dataset.sig = ''; }
      if (stateEl) { stateEl.hidden = true; stateEl.textContent = ''; stateEl.className = 'db-state'; stateEl.title = ''; }
      if (sendEl) { sendEl.hidden = true; sendEl.disabled = true; sendEl.textContent = 'Send'; }
      return;
    }
    const tab = tabFor(activeId);
    if (locationEl) {
      locationEl.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="10" width="14" height="10" rx="2.5"/><path d="M8.5 10V8a3.5 3.5 0 0 1 7 0v2"/></svg><span>tmf://designs/${esc(design.id)}</span>`;
      locationEl.title = String(design.title || design.id || '');
    }
    if (versionEl) {
      const versions = designVersionList(design);
      if (!versions.length) versions.push(validVersion(design, design.latestVersion));
      const latest = Number(design.latestVersion) || versions[versions.length - 1];
      const selected = validVersion(design, tab?.version ?? latest);
      const sig = `${design.id}:${latest}:${selected}:${versions.join(',')}`;
      if (versionEl.dataset.sig !== sig) {
        versionEl.dataset.sig = sig;
        versionEl.innerHTML = versions.map(v => `<option value="${v}"${v === selected ? ' selected' : ''}>v${v}${v === latest ? ' · Latest' : ''}</option>`).join('');
      }
      versionEl.hidden = versions.length <= 1;
    }
    const key = reviewKey(design);
    const state = reviewStateFor(design);
    const active = isActiveReviewState(design, state);
    const sending = !!(state && state.sending);
    const sent = !!(key && state && state.resolvedKey === key && !state.sending);
    const queued = state?.items?.length || 0;
    if (stateEl) {
      stateEl.hidden = false;
      stateEl.className = 'db-state';
      let text = 'Preview';
      if (state?.error && active) {
        text = state.error;
        stateEl.classList.add('error');
      } else if (sending) {
        text = 'Sending…';
        stateEl.classList.add('busy');
      } else if (sent) {
        text = 'Sent';
        stateEl.classList.add('sent');
      } else if (active) {
        text = queued ? `In review · ${queued}` : 'In review';
        stateEl.classList.add('review');
      } else if (design.status === 'closed') {
        text = 'Closed';
      }
      stateEl.textContent = text;
      stateEl.title = state?.error && active ? state.error : '';
    }
    if (sendEl) {
      sendEl.hidden = !(key && (active || sending || sent));
      sendEl.textContent = sending ? 'Sending…' : 'Send';
      sendEl.disabled = !active || sending || queued === 0;
    }
  }

  function renderQueue() {
    if (!queueEl) return;
    const design = activeId ? designs.get(activeId) : null;
    const state = design ? reviewStateFor(design) : null;
    const items = state?.items || [];
    if (!design || !items.length) {
      queueEl.hidden = true;
      queueEl.innerHTML = '';
      return;
    }
    const rows = items.map(item => {
      const id = esc(item.id);
      if (item.kind === 'region') {
        const quote = String(item.selectedText || '').trim();
        const comment = String(item.comment || '').trim();
        const label = comment || quote || 'Selected region';
        const sub = comment && quote ? quote : '';
        const thumb = item.screenshot
          ? `<img class="db-queue-thumb" src="${esc(item.screenshot)}" alt="">`
          : `<span class="db-queue-thumb db-queue-thumb-empty" aria-hidden="true"></span>`;
        return `<div class="db-queue-item" data-db-item="${id}">${thumb}` +
          `<div class="db-queue-copy"><div class="db-queue-label">${esc(label)}</div>${sub ? `<div class="db-queue-sub">“${esc(sub)}”</div>` : ''}</div>` +
          `<button class="db-queue-remove" type="button" data-db-item-remove="${id}" title="Remove" aria-label="Remove item">×</button>` +
          `</div>`;
      }
      return `<div class="db-queue-item" data-db-item="${id}">` +
        `<span class="db-queue-mark" aria-hidden="true">!</span>` +
        `<div class="db-queue-copy"><div class="db-queue-label">${esc(item.text || '')}</div><div class="db-queue-sub">Requirement</div></div>` +
        `<button class="db-queue-remove" type="button" data-db-item-remove="${id}" title="Remove" aria-label="Remove item">×</button>` +
        `</div>`;
    }).join('');
    queueEl.hidden = false;
    queueEl.innerHTML = `<div class="db-queue-head"><span>${items.length} ${items.length === 1 ? 'item' : 'items'}</span><span class="db-queue-hint">Ctrl+Enter to send</span></div><div class="db-queue-list">${rows}</div>`;
  }

  function renderAll() {
    if (!rootEl) return;
    if (activeId && !tabs.some(tab => tab.designId === activeId)) activeId = '';
    if (!activeId && tabs.length) activeId = tabs[tabs.length - 1].designId;
    renderTabs();
    renderToolbar();
    renderQueue();
    syncPanes();
    for (const tab of tabs) postReviewState(tab.designId);
    if (emptyEl) {
      emptyEl.hidden = tabs.length > 0 || loading;
      emptyEl.textContent = loading ? 'Loading…' : 'No open tabs';
    }
  }

  /* ---------------- data loading ---------------- */
  async function loadProject(pid, options = {}) {
    const force = options.force === true;
    const target = String(pid || '');
    if (!target) {
      loadSeq += 1;
      loading = false;
      projectId = '';
      loadedProjectId = '';
      designs = new Map();
      tabs = [];
      activeId = '';
      reviewStates.clear();
      pendingRegions.clear();
      destroyAllPanes();
      renderAll();
      return;
    }
    if (!force && target === projectId && (loading || loadedProjectId === target)) {
      renderAll();
      return;
    }
    const seq = ++loadSeq;
    const switched = target !== projectId;
    const previousTabs = tabs;
    const previousActive = activeId;
    projectId = target;
    loading = true;
    if (switched) {
      designs = new Map();
      tabs = [];
      activeId = '';
      reviewStates.clear();
      pendingRegions.clear();
      destroyAllPanes();
      renderAll();
    }
    try {
      const res = await api.getProjectDesigns(target);
      if (seq !== loadSeq || projectId !== target) return;
      const list = Array.isArray(res?.designs) ? res.designs : [];
      const nextDesigns = new Map();
      for (const design of list) if (design?.id) nextDesigns.set(design.id, design);
      designs = nextDesigns;
      loadedProjectId = target;
      loading = false;
      if (switched) {
        restoreTabs(target);
      } else {
        tabs = previousTabs.filter(tab => designs.has(tab.designId) && !(designs.get(tab.designId).status === 'closed' && !designs.get(tab.designId).activeReview));
        activeId = tabs.some(tab => tab.designId === previousActive) ? previousActive : (tabs[tabs.length - 1]?.designId || '');
        for (const design of designs.values()) {
          if (!design.activeReview || tabs.some(tab => tab.designId === design.id)) continue;
          tabs.push({ designId: design.id, version: validVersion(design, design.activeReview.version), followLatest: true });
          activeId = design.id;
        }
        cleanupReviewStates();
        for (const tab of tabs) {
          const design = designs.get(tab.designId);
          if (design) syncTabVersion(tab, design, true);
        }
      }
      // Apply design events that arrived while this project was loading.
      const pending = queuedDesignEvents.splice(0, queuedDesignEvents.length);
      for (const event of pending) {
        const eventPid = String(event?.projectId || '');
        if (eventPid && eventPid !== target) continue;
        applyDesignEvent(event, { silent: true, forceOpen: true });
      }
      renderAll();
    } catch (_) {
      if (seq !== loadSeq || projectId !== target) return;
      loading = false;
      renderAll();
    }
  }

  function syncTabVersion(tab, design, allowAdvance) {
    if (!tab || !design) return;
    const latest = validVersion(design, design.latestVersion);
    let next = validVersion(design, tab.version);
    if (design.activeReview) next = validVersion(design, design.activeReview.version);
    else if (allowAdvance && tab.followLatest !== false && next !== latest) next = latest;
    if (Number(tab.version) !== next) tab.version = next;
  }

  function applyDesignEvent(event, options = {}) {
    const design = event?.design && typeof event.design === 'object' ? event.design : null;
    const designId = String(event?.designId || design?.id || '').trim();
    if (!designId) return false;
    if (event?.projectId && projectId && event.projectId !== projectId) return false;
    if (!design) return false;
    const had = designs.has(designId);
    designs.set(designId, design);
    let tab = tabFor(designId);
    const review = design.activeReview || null;
    if (design.status === 'closed' && !review) {
      if (tab) removeTabLocal(designId, { silent: true });
      const state = reviewStates.get(designId);
      if (state && !state.sending) reviewStates.delete(designId);
      return true;
    }
    if (review) {
      if (!tab) {
        tab = { designId, version: validVersion(design, review.version), followLatest: true };
        tabs.push(tab);
      } else {
        tab.version = validVersion(design, review.version);
      }
      activeId = designId;
    } else if (!tab && (!had || options.forceOpen)) {
      tab = { designId, version: validVersion(design, design.latestVersion), followLatest: true };
      tabs.push(tab);
      activeId = designId;
    } else if (tab) {
      syncTabVersion(tab, design, true);
    }
    cleanupReviewStates();
    if (!options.silent) {
      renderAll();
      saveTabs();
    }
    return true;
  }

  function onDesignEvent(event) {
    if (!event) return;
    const eventPid = String(event.projectId || '');
    const currentPid = currentProjectId();
    if (eventPid && currentPid && eventPid !== currentPid) return;
    const targetPid = eventPid || currentPid;
    if (!targetPid) return;
    if (projectId !== targetPid || loading || loadedProjectId !== targetPid) {
      queuedDesignEvents.push(event);
      if (!loading) {
        if (projectId !== targetPid) loadProject(targetPid);
        else if (loadedProjectId !== targetPid) loadProject(targetPid, { force: loadedProjectId === targetPid });
      }
      return;
    }
    if (!event.design) {
      const id = String(event.designId || '').trim();
      if (id) focusDesign(id);
      return;
    }
    if (applyDesignEvent(event)) {
      renderAll();
      saveTabs();
    }
  }

  async function focusDesign(designId) {
    const pid = currentProjectId();
    if (!pid) return;
    const id = String(designId || '').trim();
    if (pid !== projectId || loadedProjectId !== pid || loading) await loadProject(pid, { force: true });
    if (!id) { renderAll(); return; }
    if (!designs.has(id)) {
      await loadProject(pid, { force: true });
      if (!designs.has(id)) return;
    }
    const design = designs.get(id);
    let tab = tabFor(id);
    if (!tab) {
      tab = { designId: id, version: validVersion(design, design.activeReview?.version ?? design.latestVersion), followLatest: true };
      tabs.push(tab);
    }
    if (design.activeReview) tab.version = validVersion(design, design.activeReview.version);
    activeId = id;
    renderAll();
    saveTabs();
  }

  /* ---------------- feedback queue / sending ---------------- */
  function currentVersion(designId) {
    return tabVersion(designId);
  }

  function pushItem(designId, state, item) {
    const design = designs.get(designId) || null;
    if (!isActiveReviewState(design, state)) return false;
    if (state.items.length >= MAX_ITEMS) {
      state.error = 'Too many items in one review; send them first.';
      renderAll();
      return false;
    }
    if (item.kind === 'region' && state.items.filter(entry => entry.kind === 'region').length >= MAX_ANNOTATIONS) {
      state.error = 'Too many annotations; send them first.';
      renderAll();
      return false;
    }
    if (item.kind === 'requirement' && state.items.filter(entry => entry.kind === 'requirement').length >= MAX_REQUIREMENTS) {
      state.error = 'Too many requirements; send them first.';
      renderAll();
      return false;
    }
    state.items.push(item);
    return true;
  }

  function addRequirement(designId, rawText, thenSend) {
    const design = designs.get(designId);
    if (!design) return;
    const text = String(rawText || '').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
    if (!text) return;
    const state = reviewStateFor(design);
    if (!isActiveReviewState(design, state)) return;
    if (!pushItem(designId, state, { id: nextItemId(), kind: 'requirement', text })) return;
    state.error = '';
    renderAll();
    if (thenSend) sendFeedback(designId);
  }

  function normalizeRegionRect(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const x = Math.max(0, Math.round(Number(raw.x) || 0));
    const y = Math.max(0, Math.round(Number(raw.y) || 0));
    const width = Math.max(0, Math.round(Number(raw.width) || 0));
    const height = Math.max(0, Math.round(Number(raw.height) || 0));
    if (width <= 1 || height <= 1) return null;
    return { x, y, width, height };
  }

  function compressScreenshot(dataUrl) {
    return new Promise(resolve => {
      const img = new Image();
      img.onload = () => {
        try {
          const maxWidth = 1200;
          const nw = img.naturalWidth || img.width || 1;
          const nh = img.naturalHeight || img.height || 1;
          const scale = Math.min(1, maxWidth / nw);
          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(nw * scale));
          canvas.height = Math.max(1, Math.round(nh * scale));
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          resolve(canvas.toDataURL('image/jpeg', 0.86));
        } catch (_) {
          resolve(dataUrl);
        }
      };
      img.onerror = () => resolve(dataUrl);
      img.src = dataUrl;
    });
  }

  async function captureRegion(iframe, rect) {
    if (!window.tmf?.captureRect || !iframe) return '';
    try {
      const frameRect = iframe.getBoundingClientRect();
      const pad = 4;
      const left = Math.max(0, Math.floor(frameRect.left + rect.x - pad));
      const top = Math.max(0, Math.floor(frameRect.top + rect.y - pad));
      const right = Math.min(window.innerWidth, Math.ceil(frameRect.left + rect.x + rect.width + pad));
      const bottom = Math.min(window.innerHeight, Math.ceil(frameRect.top + rect.y + rect.height + pad));
      const width = Math.max(1, right - left);
      const height = Math.max(1, bottom - top);
      if (width <= 2 || height <= 2) return '';
      const raw = await window.tmf.captureRect({ x: left, y: top, width, height });
      if (!raw) return '';
      return await compressScreenshot(raw);
    } catch (_) {
      return '';
    }
  }

  function onRegionPending(designId, data) {
    const design = designs.get(designId);
    if (!design) return;
    const state = reviewStateFor(design);
    if (!isActiveReviewState(design, state)) return;
    const id = String(data.id || '').trim();
    const rect = normalizeRegionRect(data.rect);
    if (!id || !rect) return;
    const pane = panes.get(designId);
    const meta = {
      quote: String(data.quote || '').replace(/\s+/g, ' ').trim().slice(0, 600),
      selector: String(data.selector || '').trim().slice(0, 600),
    };
    const promise = pane ? captureRegion(pane.iframe, rect) : Promise.resolve('');
    pendingRegions.set(id, { designId, key: state.key, meta, promise });
  }

  function onRegionCommit(designId, data) {
    const id = String(data.id || '').trim();
    const pending = pendingRegions.get(id);
    if (pending && pending.designId === designId) pendingRegions.delete(id);
    const design = designs.get(designId);
    if (!design) return;
    if (!pending || pending.key !== reviewKey(design)) return;
    const finish = screenshot => {
      const currentDesign = designs.get(designId);
      if (!currentDesign || reviewKey(currentDesign) !== pending.key) return;
      const state = reviewStateFor(currentDesign);
      if (!state || state.key !== pending.key || !isActiveReviewState(currentDesign, state)) return;
      const item = {
        id: nextItemId(),
        kind: 'region',
        screenshot: screenshot || '',
        selectedText: pending.meta.quote || String(data.quote || '').replace(/\s+/g, ' ').trim().slice(0, 600),
        selector: pending.meta.selector || '',
        comment: String(data.comment || '').trim().slice(0, 2000),
        version: currentVersion(designId),
      };
      if (!pushItem(designId, state, item)) return;
      state.error = '';
      renderAll();
      if (data.thenSend === true) sendFeedback(designId);
    };
    Promise.resolve(pending.promise).then(finish).catch(() => finish(''));
  }

  function buildPayload(version, items) {
    const requirements = [];
    const annotations = [];
    for (const item of items) {
      if (!item) continue;
      if (item.kind === 'requirement') {
        const text = String(item.text || '').trim();
        if (text) requirements.push(text);
        continue;
      }
      if (item.kind === 'region') {
        annotations.push({
          type: 'draw',
          version: Number(item.version) || version,
          comment: String(item.comment || '').trim().slice(0, 2000),
          selectedText: String(item.selectedText || '').trim().slice(0, 600),
          selector: String(item.selector || '').trim().slice(0, 500),
          ...(item.screenshot ? { screenshot: item.screenshot } : {}),
          strokes: [],
        });
      }
    }
    return { instruction: requirements.join('\n').slice(0, 16000), annotations };
  }

  function sendFeedback(designId) {
    const design = designs.get(designId);
    if (!design) return false;
    const key = reviewKey(design);
    const state = reviewStateFor(design);
    if (!key || !state || state.key !== key || state.sending || state.resolvedKey) return false;
    if (!state.items.length) return false;
    const snapshot = state.items.map(item => ({ ...item }));
    const version = tabVersion(designId);
    const payload = buildPayload(version, snapshot);
    state.items = [];
    state.error = '';
    state.sending = true;
    state.resolvedKey = key;
    renderAll();
    api.resolveBlock(state.blockId, {
      pendingId: state.pendingId,
      action: 'feedback',
      version,
      instruction: payload.instruction,
      annotations: payload.annotations,
    }).then(() => {
      state.sending = false;
      const current = designs.get(designId);
      if (!current || reviewKey(current) !== key) {
        if (reviewStates.get(designId) === state) reviewStates.delete(designId);
      }
      renderAll();
    }).catch(error => {
      const current = designs.get(designId);
      if (!current) return;
      state.sending = false;
      state.resolvedKey = '';
      state.items = snapshot;
      state.error = String(error?.message || error || 'Send failed');
      if (reviewStates.get(designId) !== state) reviewStates.set(designId, state);
      renderAll();
    });
    return true;
  }

  function removeTabLocal(designId, options = {}) {
    const index = tabs.findIndex(tab => tab.designId === designId);
    if (index < 0) return;
    tabs.splice(index, 1);
    destroyPane(designId);
    clearPendingRegionsForDesign(designId);
    if (activeId === designId) {
      activeId = tabs[Math.min(index, tabs.length - 1)]?.designId || tabs[tabs.length - 1]?.designId || '';
    }
    if (!options.silent) saveTabs();
  }

  function closeTab(designId) {
    const index = tabs.findIndex(tab => tab.designId === designId);
    if (index < 0) return;
    const design = designs.get(designId);
    const tab = tabs[index];
    const state = design ? reviewStateFor(design) : null;
    const key = design ? reviewKey(design) : '';
    const reviewActive = !!(design && key && state && state.key === key && !state.sending && !state.resolvedKey);
    let closure = null;
    if (reviewActive) {
      const snapshot = state.items.map(item => ({ ...item }));
      const version = validVersion(design, tab.version ?? state.version);
      const payload = buildPayload(version, snapshot);
      closure = { state, key, snapshot, blockId: state.blockId, pendingId: state.pendingId, version, payload };
    }
    removeTabLocal(designId);
    if (!closure) {
      renderAll();
      return;
    }
    const { state: closing, key: closingKey, snapshot, blockId, pendingId, version, payload } = closure;
    closing.items = [];
    closing.error = '';
    closing.sending = true;
    closing.resolvedKey = closingKey;
    renderAll();
    api.resolveBlock(blockId, {
      pendingId,
      action: 'closed',
      version,
      instruction: payload.instruction,
      annotations: payload.annotations,
    }).then(() => {
      closing.sending = false;
      const current = designs.get(designId);
      if (!current || reviewKey(current) !== closingKey) {
        if (reviewStates.get(designId) === closing) reviewStates.delete(designId);
      }
      renderAll();
    }).catch(error => {
      const current = designs.get(designId);
      if (!current) return;
      if (!tabs.some(tab => tab.designId === designId)) {
        tabs.push({ designId, version: validVersion(current, version), followLatest: true });
        activeId = designId;
      }
      closing.sending = false;
      closing.resolvedKey = '';
      closing.items = snapshot;
      closing.error = String(error?.message || error || 'Close failed');
      if (reviewKey(current)) closing.key = reviewKey(current);
      reviewStates.set(designId, closing);
      saveTabs();
      renderAll();
    });
  }

  /* ---------------- events ---------------- */
  function activateTab(id) {
    if (!id) return;
    if (id === activeId) {
      callbacks.onActivateBrowser?.();
      return;
    }
    activeId = id;
    saveTabs();
    callbacks.onActivateBrowser?.();
    renderAll();
  }

  tabsEl?.addEventListener('click', ev => {
    const closeBtn = ev.target.closest?.('[data-db-close]');
    if (closeBtn) {
      ev.preventDefault();
      ev.stopPropagation();
      closeTab(closeBtn.dataset.dbClose || '');
      return;
    }
    const tabEl = ev.target.closest?.('[data-db-tab]');
    if (!tabEl) return;
    activateTab(tabEl.dataset.dbTab || '');
  });

  tabsEl?.addEventListener('keydown', ev => {
    if (ev.key !== 'Enter' && ev.key !== ' ') return;
    if (ev.target.closest?.('[data-db-close]')) return;
    const tabEl = ev.target.closest?.('[data-db-tab]');
    if (!tabEl) return;
    ev.preventDefault();
    activateTab(tabEl.dataset.dbTab || '');
  });

  versionEl?.addEventListener('change', () => {
    const design = activeId ? designs.get(activeId) : null;
    const tab = tabFor(activeId);
    if (!design || !tab) return;
    const version = validVersion(design, Number(versionEl.value));
    tab.version = version;
    tab.followLatest = version === validVersion(design, design.latestVersion);
    clearPendingRegionsForDesign(activeId);
    saveTabs();
    renderAll();
  });

  sendEl?.addEventListener('click', () => {
    if (activeId) sendFeedback(activeId);
  });

  queueEl?.addEventListener('click', ev => {
    const removeBtn = ev.target.closest?.('[data-db-item-remove]');
    if (!removeBtn) return;
    ev.preventDefault();
    const design = activeId ? designs.get(activeId) : null;
    const state = design ? reviewStateFor(design) : null;
    if (!state) return;
    const index = state.items.findIndex(item => item.id === removeBtn.dataset.dbItemRemove);
    if (index < 0) return;
    state.items.splice(index, 1);
    state.error = '';
    renderAll();
  });

  document.addEventListener('keydown', ev => {
    if (!visible || ev.isComposing) return;
    if (!(ev.ctrlKey || ev.metaKey) || ev.key !== 'Enter') return;
    const target = ev.target;
    if (target && target.closest && target.closest('input, textarea, select, [contenteditable="true"]')) return;
    if (!activeId) return;
    ev.preventDefault();
    ev.stopPropagation();
    sendFeedback(activeId);
  }, true);

  function designIdForFrameSource(source) {
    if (!source) return '';
    for (const [designId, pane] of panes) {
      if (pane.iframe && pane.iframe.contentWindow === source) return designId;
    }
    return '';
  }

  window.addEventListener('message', ev => {
    const data = ev.data;
    if (!data || typeof data !== 'object' || data.source !== 'tmf-design-annotate') return;
    const designId = designIdForFrameSource(ev.source);
    if (!designId) return;
    const type = String(data.type || '');
    if (type === 'region-pending') {
      onRegionPending(designId, data);
      return;
    }
    if (type === 'region-commit') {
      onRegionCommit(designId, data);
      return;
    }
    if (type === 'region-cancel') {
      const id = String(data.id || '');
      const pending = pendingRegions.get(id);
      if (pending && pending.designId === designId) pendingRegions.delete(id);
      return;
    }
    if (type === 'requirement') {
      addRequirement(designId, data.text, data.thenSend === true);
      return;
    }
    if (type === 'send-all') {
      sendFeedback(designId);
    }
  });

  /* ---------------- public API ---------------- */
  function render() {
    const pid = currentProjectId();
    if (!pid) {
      if (projectId || tabs.length) loadProject('');
      else renderAll();
      return;
    }
    if (pid !== projectId) { loadProject(pid); return; }
    if (!loadedProjectId && !loading) { loadProject(pid); return; }
    if (loadedProjectId === pid) renderAll();
  }

  function setVisible(next) {
    visible = !!next;
    if (rootEl) rootEl.hidden = !visible;
    for (const [id, pane] of panes) pane.el.hidden = !visible || id !== activeId;
    if (visible) render();
    renderAll();
  }

  function refresh() {
    const pid = currentProjectId();
    if (!pid) return Promise.resolve();
    return loadProject(pid, { force: true });
  }

  if (rootEl) rootEl.hidden = false;
  renderAll();

  TMF.designBrowser = {
    configure,
    render,
    refresh,
    setVisible,
    onDesignEvent,
    focusDesign,
    isVisible: () => visible,
    currentProjectId,
  };
})();
