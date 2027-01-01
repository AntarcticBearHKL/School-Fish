'use strict';

// Script injected into a design preview iframe while the review window is
// blocking. It lets the user select text inside the generated HTML and tell
// the parent window about the selection (text, CSS selector and viewport rect)
// so the parent can attach an annotation to the review feedback.
const ANNOTATE_SCRIPT = `(function () {
  if (window.__tmfDesignAnnotate) return;
  window.__tmfDesignAnnotate = true;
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
  function reportSelection() {
    var sel = window.getSelection ? window.getSelection() : null;
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return;
    var text = String(sel.toString() || '').replace(/\\s+/g, ' ').trim();
    if (!text) return;
    var range = sel.getRangeAt(0);
    var rect = range.getBoundingClientRect();
    var host = range.commonAncestorContainer;
    var el = host && host.nodeType === 1 ? host : (host ? host.parentElement : null);
    if (!el) return;
    try {
      window.parent.postMessage({
        source: 'tmf-design-annotation',
        type: 'selection',
        text: text.slice(0, 600),
        selector: selectorFor(el).slice(0, 500),
        rect: {
          x: Number(rect.left) || 0,
          y: Number(rect.top) || 0,
          width: Number(rect.width) || 0,
          height: Number(rect.height) || 0
        }
      }, '*');
    } catch (_) {}
  }
  document.addEventListener('mouseup', function () { setTimeout(reportSelection, 10); });
  document.addEventListener('keyup', function (ev) { if (ev && ev.shiftKey) setTimeout(reportSelection, 10); });
  window.addEventListener('message', function (ev) {
    if (ev && ev.data && ev.data.type === 'tmf-design-clear-selection') {
      try { window.getSelection().removeAllRanges(); } catch (_) {}
    }
  });
})();`;

// Always-on canvas interaction bridge for design preview iframes. Only the
// gestures reserved for the canvas are forwarded to the parent and prevented
// from reaching the HTML page: middle-button drag pans the canvas viewport,
// Ctrl/Cmd + wheel zooms the canvas, Ctrl/Cmd + left drag moves the design
// window. Normal left/right clicks and plain wheel scrolling stay inside the
// HTML page unchanged.
const BRIDGE_SCRIPT = `(function () {
  if (window.__tmfDesignBridge) return;
  window.__tmfDesignBridge = true;
  function post(type, ev, extra) {
    try {
      var source = ev || {};
      var clientX = Number(source.clientX) || 0;
      var clientY = Number(source.clientY) || 0;
      var msg = {
        source: 'tmf-design-bridge',
        type: type,
        screenX: Number(source.screenX) || 0,
        screenY: Number(source.screenY) || 0,
        clientX: clientX,
        clientY: clientY,
        xRatio: clientX / Math.max(1, Number(window.innerWidth) || 1),
        yRatio: clientY / Math.max(1, Number(window.innerHeight) || 1),
        deltaY: Number(source.deltaY) || 0,
        deltaMode: Number(source.deltaMode) || 0,
        ctrlKey: !!(source.ctrlKey || source.metaKey),
        metaKey: !!source.metaKey,
        shiftKey: !!source.shiftKey,
        button: Number(source.button) || 0,
        buttons: Number(source.buttons) || 0
      };
      if (extra) {
        for (var key in extra) {
          if (Object.prototype.hasOwnProperty.call(extra, key)) msg[key] = extra[key];
        }
      }
      window.parent.postMessage(msg, '*');
    } catch (_) {}
  }
  var pan = null;
  var drag = null;
  var suppressClickUntil = 0;
  function capture(pointerId) {
    try { document.documentElement.setPointerCapture(pointerId); } catch (_) {}
  }
  window.addEventListener('pointerdown', function (ev) {
    if (ev.button === 1) {
      ev.preventDefault();
      ev.stopPropagation();
      pan = { pointerId: ev.pointerId };
      capture(ev.pointerId);
      post('pan-start', ev, { pointerId: ev.pointerId });
      return;
    }
    if (ev.button === 0 && (ev.ctrlKey || ev.metaKey)) {
      ev.preventDefault();
      ev.stopPropagation();
      drag = { pointerId: ev.pointerId };
      capture(ev.pointerId);
      post('card-drag-start', ev, { pointerId: ev.pointerId });
      return;
    }
  }, true);
  window.addEventListener('pointermove', function (ev) {
    if (pan && (ev.pointerId === undefined || ev.pointerId === pan.pointerId)) {
      ev.preventDefault();
      ev.stopPropagation();
      post('pan-move', ev, { pointerId: ev.pointerId });
      return;
    }
    if (drag && (ev.pointerId === undefined || ev.pointerId === drag.pointerId)) {
      ev.preventDefault();
      ev.stopPropagation();
      post('card-drag-move', ev, { pointerId: ev.pointerId });
    }
  }, true);
  window.addEventListener('pointerup', function (ev) {
    if (pan && (ev.pointerId === undefined || ev.pointerId === pan.pointerId)) {
      ev.preventDefault();
      ev.stopPropagation();
      post('pan-end', ev, { pointerId: ev.pointerId });
      pan = null;
      return;
    }
    if (drag && (ev.pointerId === undefined || ev.pointerId === drag.pointerId)) {
      ev.preventDefault();
      ev.stopPropagation();
      suppressClickUntil = Date.now() + 250;
      post('card-drag-end', ev, { pointerId: ev.pointerId });
      drag = null;
    }
  }, true);
  window.addEventListener('pointercancel', function (ev) {
    if (pan) {
      post('pan-end', ev, { pointerId: ev.pointerId });
      pan = null;
    }
    if (drag) {
      suppressClickUntil = Date.now() + 250;
      post('card-drag-end', ev, { pointerId: ev.pointerId });
      drag = null;
    }
  }, true);
  window.addEventListener('mousedown', function (ev) {
    if (ev.button === 1) {
      ev.preventDefault();
      ev.stopPropagation();
    }
  }, true);
  window.addEventListener('auxclick', function (ev) {
    if (ev.button === 1) {
      ev.preventDefault();
      ev.stopPropagation();
    }
  }, true);
  window.addEventListener('click', function (ev) {
    if (Date.now() < suppressClickUntil) {
      ev.preventDefault();
      ev.stopPropagation();
    }
  }, true);
  document.addEventListener('selectstart', function (ev) {
    if (drag) {
      ev.preventDefault();
      ev.stopPropagation();
    }
  }, true);
  window.addEventListener('wheel', function (ev) {
    if (ev.ctrlKey || ev.metaKey) {
      ev.preventDefault();
      ev.stopPropagation();
      post('wheel', ev, { deltaY: ev.deltaY, deltaMode: ev.deltaMode });
    }
  }, { passive: false, capture: true });
  window.addEventListener('blur', function () {
    if (pan) {
      post('pan-end', {}, { pointerId: pan.pointerId });
      pan = null;
    }
    if (drag) {
      post('card-drag-end', {}, { pointerId: drag.pointerId });
      drag = null;
    }
  });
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
  const bridge = options.bridge === true || options.annotate === true;
  const annotate = options.annotate === true;
  let out = String(html || '');
  if (bridge) out = injectScript(out, BRIDGE_SCRIPT, 'data-tmf-design-bridge');
  if (annotate) out = injectAnnotationScript(out);
  return out;
}

module.exports = { ANNOTATE_SCRIPT, BRIDGE_SCRIPT, injectAnnotationScript, injectDesignScripts };
