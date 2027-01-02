'use strict';

// Script injected into a design preview iframe. The browser panel enables or
// disables it with a postMessage while a design_review is active.
//
// Interactions while enabled:
//   - Ctrl/Cmd + left drag: circle a region with a selection box, then a small
//     input appears; Enter adds one screenshot + quoted-text annotation.
//   - Ctrl/Cmd + right click: open an input at the pointer; Enter adds a
//     standalone requirement.
//   - Ctrl/Cmd + Enter: send every queued requirement/annotation back to the
//     paused Block so the LLM continues immediately.
const ANNOTATE_SCRIPT = `(function () {
  if (window.__tmfDesignAnnotate) return;
  window.__tmfDesignAnnotate = true;

  var active = false;
  var mode = '';
  var pending = null;
  var drag = null;
  var seq = 0;
  var suppressClickUntil = 0;
  var boxHideTimer = 0;
  var FONT = '"Alibaba PuHuiTi 3","Segoe UI","PingFang SC","Microsoft YaHei",system-ui,sans-serif';

  var boxEl = document.createElement('div');
  boxEl.setAttribute('aria-hidden', 'true');
  boxEl.style.cssText = 'position:fixed;z-index:2147483646;display:none;box-sizing:border-box;border:2px solid #b96f3d;border-radius:6px;background:rgba(185,111,61,0.12);box-shadow:0 0 0 1px rgba(255,255,255,0.7);pointer-events:none';

  var popEl = document.createElement('div');
  popEl.style.cssText = 'position:fixed;z-index:2147483647;display:none;width:280px;max-width:calc(100vw - 24px);box-sizing:border-box;padding:10px;border:1px solid #e5e7eb;border-radius:12px;background:#fff;box-shadow:0 14px 40px rgba(15,23,42,0.22),0 10px 30px rgba(15,23,42,0.16),0 2px 8px rgba(15,23,42,0.08);font-family:' + FONT + ';text-align:left;line-height:normal;letter-spacing:normal;color:#1f2937';

  var quoteEl = document.createElement('div');
  quoteEl.style.cssText = 'display:none;max-height:48px;overflow:hidden;margin:0 0 8px;padding:5px 8px;border-left:2px solid #d9a37f;border-radius:0 6px 6px 0;background:#fbf7f3;color:#6b7280;font-family:' + FONT + ';font-size:11px;font-weight:400;line-height:1.45;word-break:break-word';

  var inputEl = document.createElement('input');
  inputEl.type = 'text';
  inputEl.setAttribute('autocomplete', 'off');
  inputEl.setAttribute('spellcheck', 'false');
  inputEl.style.cssText = 'all:initial;display:block;width:100%;height:32px;box-sizing:border-box;padding:0 9px;border:1px solid #dfe3e8;border-radius:8px;background:#fff;color:#1f2937;font-family:' + FONT + ';font-size:12.5px;font-weight:400;line-height:30px;outline:none';
  inputEl.addEventListener('focus', function () {
    inputEl.style.borderColor = '#b96f3d';
    inputEl.style.boxShadow = '0 0 0 3px rgba(185,111,61,0.1)';
  });
  inputEl.addEventListener('blur', function () {
    inputEl.style.borderColor = '#dfe3e8';
    inputEl.style.boxShadow = 'none';
  });

  var hintEl = document.createElement('div');
  hintEl.style.cssText = 'margin-top:6px;color:#9ca3af;font-family:' + FONT + ';font-size:10.5px;font-weight:400;line-height:1.4';

  popEl.appendChild(quoteEl);
  popEl.appendChild(inputEl);
  popEl.appendChild(hintEl);
  var host = document.documentElement || document.body;
  if (host) {
    host.appendChild(boxEl);
    host.appendChild(popEl);
  }

  function post(msg) {
    try {
      msg.source = 'tmf-design-annotate';
      window.parent.postMessage(msg, '*');
    } catch (_) {}
  }
  function nextId(prefix) {
    seq += 1;
    return prefix + Date.now().toString(36) + '-' + seq;
  }
  function isInsidePop(target) {
    return !!(target && popEl && (target === popEl || (popEl.contains && popEl.contains(target))));
  }
  function cssEscape(value) {
    var text = String(value == null ? '' : value);
    if (window.CSS && typeof window.CSS.escape === 'function') return window.CSS.escape(text);
    return text.replace(/[^A-Za-z0-9_-]/g, function (ch) { return '\\\\' + ch; });
  }
  function selectorFor(el) {
    if (!el || el.nodeType !== 1) return '';
    if (el.id) return '#' + cssEscape(el.id);
    var parts = [];
    var node = el;
    for (var depth = 0; node && node.nodeType === 1 && depth < 6; depth += 1) {
      var tag = String(node.tagName || 'div').toLowerCase();
      if (node.id) { parts.unshift('#' + cssEscape(node.id)); break; }
      var part = tag;
      var parent = node.parentElement;
      if (parent) {
        var siblings = [];
        for (var i = 0; i < parent.children.length; i += 1) {
          if (parent.children[i].tagName === node.tagName) siblings.push(parent.children[i]);
        }
        if (siblings.length > 1) part += ':nth-of-type(' + (siblings.indexOf(node) + 1) + ')';
      }
      parts.unshift(part);
      node = parent;
      if (node && node.tagName && String(node.tagName).toLowerCase() === 'body') { parts.unshift('body'); break; }
    }
    return parts.join(' > ');
  }
  function rectFromDrag() {
    var x1 = Math.min(drag.x0, drag.x1);
    var y1 = Math.min(drag.y0, drag.y1);
    var x2 = Math.max(drag.x0, drag.x1);
    var y2 = Math.max(drag.y0, drag.y1);
    return { left: x1, top: y1, right: x2, bottom: y2, width: x2 - x1, height: y2 - y1 };
  }
  function paintBox() {
    if (!drag) return;
    var r = rectFromDrag();
    boxEl.style.left = Math.round(r.left) + 'px';
    boxEl.style.top = Math.round(r.top) + 'px';
    boxEl.style.width = Math.max(1, Math.round(r.width)) + 'px';
    boxEl.style.height = Math.max(1, Math.round(r.height)) + 'px';
    boxEl.style.display = 'block';
  }
  function quoteForRect(rect) {
    try {
      var walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT, null, false);
      var parts = [];
      var total = 0;
      var node;
      while ((node = walker.nextNode())) {
        if (parts.length >= 80 || total >= 600) break;
        var parent = node.parentElement;
        if (!parent) continue;
        var tag = String(parent.tagName || '').toLowerCase();
        if (tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'textarea' || tag === 'option' || tag === 'template') continue;
        var raw = String(node.nodeValue || '').replace(/\\s+/g, ' ').trim();
        if (!raw) continue;
        var range = document.createRange();
        range.selectNodeContents(node);
        var r = range.getBoundingClientRect();
        if (!r || r.width <= 0 || r.height <= 0) continue;
        var ix = Math.min(rect.right, r.right) - Math.max(rect.left, r.left);
        var iy = Math.min(rect.bottom, r.bottom) - Math.max(rect.top, r.top);
        if (ix <= 0 || iy <= 0) continue;
        var overlap = ix * iy;
        var area = Math.max(1, r.width * r.height);
        if (overlap < Math.min(area, 64) * 0.12) continue;
        parts.push(raw);
        total += raw.length + 1;
      }
      return parts.join(' ').replace(/\\s+/g, ' ').trim().slice(0, 600);
    } catch (_) { return ''; }
  }
  function hideBox(delay) {
    if (boxHideTimer) { clearTimeout(boxHideTimer); boxHideTimer = 0; }
    if (delay > 0) {
      boxHideTimer = setTimeout(function () { boxHideTimer = 0; boxEl.style.display = 'none'; }, delay);
    } else {
      boxEl.style.display = 'none';
    }
  }
  function hidePopup() {
    mode = '';
    pending = null;
    popEl.style.display = 'none';
    inputEl.value = '';
  }
  function cancelCurrent(sendCancel) {
    if (sendCancel !== false && pending && pending.kind === 'region') post({ type: 'region-cancel', id: pending.id });
    drag = null;
    hidePopup();
    hideBox(0);
  }
  function placePopup(left, top) {
    popEl.style.left = '0px';
    popEl.style.top = '0px';
    popEl.style.display = 'block';
    var w = popEl.offsetWidth || 280;
    var h = popEl.offsetHeight || 100;
    var maxLeft = Math.max(8, window.innerWidth - w - 8);
    var maxTop = Math.max(8, window.innerHeight - h - 8);
    popEl.style.left = Math.round(Math.min(maxLeft, Math.max(8, left))) + 'px';
    popEl.style.top = Math.round(Math.min(maxTop, Math.max(8, top))) + 'px';
  }
  function placeNearRect(rect) {
    popEl.style.left = '0px';
    popEl.style.top = '0px';
    popEl.style.display = 'block';
    var w = popEl.offsetWidth || 280;
    var h = popEl.offsetHeight || 100;
    var left = Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - w - 8));
    var top = rect.bottom + 8;
    if (top + h > window.innerHeight - 8) top = rect.top - h - 8;
    if (top < 8) top = Math.min(Math.max(8, window.innerHeight - h - 8), rect.bottom + 8);
    popEl.style.left = Math.round(left) + 'px';
    popEl.style.top = Math.round(Math.max(8, top)) + 'px';
  }
  function commitCurrent(thenSend) {
    if (!mode || !pending) return false;
    var text = String(inputEl.value || '').trim();
    if (mode === 'region') {
      var id = pending.id;
      post({ type: 'region-commit', id: id, comment: text.slice(0, 2000), thenSend: !!thenSend });
      hidePopup();
      hideBox(140);
      return true;
    }
    if (mode === 'require') {
      if (!text) { inputEl.focus(); return false; }
      post({ type: 'requirement', text: text.slice(0, 4000), thenSend: !!thenSend });
      hidePopup();
      hideBox(0);
      return true;
    }
    return false;
  }

  window.addEventListener('message', function (ev) {
    var data = ev && ev.data;
    if (!data || typeof data !== 'object' || data.source !== 'tmf-parent') return;
    if (data.type === 'tmf-review-state') {
      active = data.active === true;
      if (!active) cancelCurrent();
    }
  });

  window.addEventListener('pointerdown', function (ev) {
    if (isInsidePop(ev.target)) return;
    if (ev.button === 0 && active && (ev.ctrlKey || ev.metaKey)) {
      ev.preventDefault();
      ev.stopPropagation();
      cancelCurrent();
      if (boxHideTimer) { clearTimeout(boxHideTimer); boxHideTimer = 0; }
      drag = { pointerId: ev.pointerId, x0: ev.clientX, y0: ev.clientY, x1: ev.clientX, y1: ev.clientY };
      try { (document.documentElement || document.body).setPointerCapture(ev.pointerId); } catch (_) {}
      paintBox();
      return;
    }
    if (mode && !isInsidePop(ev.target)) cancelCurrent();
  }, true);

  window.addEventListener('pointermove', function (ev) {
    if (!drag || ev.pointerId !== drag.pointerId) return;
    ev.preventDefault();
    ev.stopPropagation();
    drag.x1 = ev.clientX;
    drag.y1 = ev.clientY;
    paintBox();
  }, true);

  window.addEventListener('pointerup', function (ev) {
    if (!drag || ev.pointerId !== drag.pointerId) return;
    ev.preventDefault();
    ev.stopPropagation();
    drag.x1 = ev.clientX;
    drag.y1 = ev.clientY;
    var rect = rectFromDrag();
    suppressClickUntil = Date.now() + 300;
    if (rect.width < 6 || rect.height < 6) { drag = null; hideBox(0); return; }
    paintBox();
    drag = null;
    var centerX = (rect.left + rect.right) / 2;
    var centerY = (rect.top + rect.bottom) / 2;
    var selector = '';
    try { selector = selectorFor(document.elementFromPoint(centerX, centerY)); } catch (_) {}
    var id = nextId('r');
    var quote = quoteForRect(rect);
    pending = { kind: 'region', id: id, rect: rect, quote: quote, selector: selector };
    mode = 'region';
    post({
      type: 'region-pending',
      id: id,
      rect: { x: Math.round(rect.left), y: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) },
      quote: quote,
      selector: selector
    });
    quoteEl.textContent = quote ? '\\u201C' + quote + '\\u201D' : 'Selected content';
    quoteEl.style.display = 'block';
    inputEl.placeholder = 'Add a comment\\u2026';
    hintEl.textContent = 'Enter to add \\u00B7 Ctrl+Enter to send all \\u00B7 Esc to cancel';
    inputEl.value = '';
    placeNearRect(rect);
    setTimeout(function () { try { inputEl.focus(); } catch (_) {} }, 0);
  }, true);

  window.addEventListener('pointercancel', function (ev) {
    if (drag && ev.pointerId === drag.pointerId) { drag = null; hideBox(0); }
  }, true);

  window.addEventListener('contextmenu', function (ev) {
    if (!active || !(ev.ctrlKey || ev.metaKey)) return;
    ev.preventDefault();
    ev.stopPropagation();
    cancelCurrent();
    if (boxHideTimer) { clearTimeout(boxHideTimer); boxHideTimer = 0; }
    mode = 'require';
    pending = { kind: 'require', id: nextId('q') };
    quoteEl.style.display = 'none';
    inputEl.placeholder = 'Add a requirement\\u2026';
    hintEl.textContent = 'Enter to add \\u00B7 Ctrl+Enter to send all \\u00B7 Esc to cancel';
    inputEl.value = '';
    placePopup(ev.clientX + 8, ev.clientY + 8);
    setTimeout(function () { try { inputEl.focus(); } catch (_) {} }, 0);
  }, true);

  inputEl.addEventListener('keydown', function (ev) {
    ev.stopPropagation();
    if (ev.isComposing) return;
    if (ev.key === 'Escape') {
      ev.preventDefault();
      cancelCurrent();
      return;
    }
    if (ev.key === 'Enter' && !ev.shiftKey && !ev.altKey) {
      ev.preventDefault();
      commitCurrent(false);
    }
  });
  inputEl.addEventListener('keyup', function (ev) { ev.stopPropagation(); });
  inputEl.addEventListener('keypress', function (ev) { ev.stopPropagation(); });

  window.addEventListener('keydown', function (ev) {
    if (!active) return;
    if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') {
      ev.preventDefault();
      ev.stopPropagation();
      if (mode === 'region') {
        commitCurrent(true);
      } else if (mode === 'require') {
        if (!String(inputEl.value || '').trim()) {
          cancelCurrent();
          post({ type: 'send-all' });
        } else {
          commitCurrent(true);
        }
      } else {
        post({ type: 'send-all' });
      }
      return;
    }
    if (ev.key === 'Escape' && (mode || drag)) {
      ev.preventDefault();
      ev.stopPropagation();
      cancelCurrent();
    }
  }, true);

  window.addEventListener('click', function (ev) {
    if (Date.now() < suppressClickUntil) {
      ev.preventDefault();
      ev.stopPropagation();
    }
  }, true);
  window.addEventListener('mousedown', function (ev) {
    if (active && ev.button === 0 && (ev.ctrlKey || ev.metaKey) && !isInsidePop(ev.target)) {
      ev.preventDefault();
      ev.stopPropagation();
    }
  }, true);
})();`;

function injectScript(html, content, marker) {
  const source = String(html || '');
  const tag = `<script ${marker}>${content}<\/script>`;
  const lower = source.toLowerCase();
  const index = lower.lastIndexOf('</body>');
  if (index >= 0) return `${source.slice(0, index)}${tag}${source.slice(index)}`;
  const htmlIndex = lower.lastIndexOf('</html>');
  if (htmlIndex >= 0) return `${source.slice(0, htmlIndex)}${tag}${source.slice(htmlIndex)}`;
  return `${source}${tag}`;
}

function injectAnnotationScript(html) {
  return injectScript(html, ANNOTATE_SCRIPT, 'data-tmf-design-annotate');
}

function injectDesignScripts(html, options = {}) {
  let out = String(html || '');
  if (options.annotate === true) out = injectAnnotationScript(out);
  return out;
}

module.exports = { ANNOTATE_SCRIPT, injectAnnotationScript, injectDesignScripts };
