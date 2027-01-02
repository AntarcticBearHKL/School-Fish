'use strict';

// Script injected into a design preview iframe. The browser panel enables or
// disables it with a postMessage while a design_review is active.
//
// Interactions while enabled:
//   - Ctrl/Cmd + left drag starts a freehand drawing (brush). After the first
//     stroke the page enters persistent drawing mode: keep drawing with plain
//     left drag, type a comment in the popup, Enter adds one screenshot +
//     strokes annotation. Esc cancels the drawing session.
//   - Ctrl/Cmd + right click: open an input at the pointer; Enter adds a
//     standalone requirement.
//   - Ctrl/Cmd + Enter: commit the current drawing/requirement if any and send
//     every queued requirement/annotation back to the paused Block.
const ANNOTATE_SCRIPT = `(function () {
  if (window.__tmfDesignAnnotate) return;
  window.__tmfDesignAnnotate = true;

  var active = false;
  var mode = '';
  var strokes = [];
  var currentStroke = null;
  var pending = null;
  var committing = false;
  var commitTimer = 0;
  var seq = 0;
  var suppressClickUntil = 0;
  var FONT = '"Alibaba PuHuiTi 3","Segoe UI","PingFang SC","Microsoft YaHei",system-ui,sans-serif';
  var dpr = 1;
  var cssW = 1;
  var cssH = 1;
  var canvas = null;
  var ctx = null;

  var styleEl = document.createElement('style');
  styleEl.textContent = 'html.__tmf-drawing, html.__tmf-drawing * { cursor: crosshair !important; } html.__tmf-drawing .__tmf-pop, html.__tmf-drawing .__tmf-pop * { cursor: default !important; } html.__tmf-drawing .__tmf-pop input { cursor: text !important; }';
  (document.head || document.documentElement).appendChild(styleEl);

  canvas = document.createElement('canvas');
  canvas.setAttribute('aria-hidden', 'true');
  canvas.style.cssText = 'position:fixed;left:0;top:0;z-index:2147483645;pointer-events:none;display:block';
  (document.documentElement || document.body).appendChild(canvas);

  var popEl = document.createElement('div');
  popEl.className = '__tmf-pop';
  popEl.style.cssText = 'position:fixed;z-index:2147483647;display:none;width:280px;max-width:calc(100vw - 24px);box-sizing:border-box;padding:10px;border:1px solid #e5e7eb;border-radius:12px;background:#fff;box-shadow:0 14px 40px rgba(15,23,42,0.22),0 10px 30px rgba(15,23,42,0.16),0 2px 8px rgba(15,23,42,0.08);font-family:' + FONT + ';text-align:left;line-height:normal;letter-spacing:normal;color:#1f2937';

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

  popEl.appendChild(inputEl);
  popEl.appendChild(hintEl);
  (document.documentElement || document.body).appendChild(popEl);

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
  function round4(value) {
    return Math.round(value * 10000) / 10000;
  }
  function clamp01(value) {
    var n = Number(value);
    return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0;
  }
  function resizeCanvas() {
    cssW = Math.max(1, Number(window.innerWidth) || 1);
    cssH = Math.max(1, Number(window.innerHeight) || 1);
    dpr = Math.max(1, Math.min(2, Number(window.devicePixelRatio) || 1));
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
    canvas.style.width = cssW + 'px';
    canvas.style.height = cssH + 'px';
    ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.strokeStyle = '#e05a3a';
      ctx.fillStyle = '#e05a3a';
      ctx.lineWidth = 3;
    }
    redrawCanvas();
  }
  function drawStrokeObject(stroke) {
    if (!ctx || !stroke || !Array.isArray(stroke.points) || !stroke.points.length) return;
    if (stroke.points.length === 1) {
      var p0 = stroke.points[0];
      ctx.beginPath();
      ctx.arc(p0[0] * cssW, p0[1] * cssH, 2.4, 0, Math.PI * 2);
      ctx.fill();
      return;
    }
    ctx.beginPath();
    ctx.moveTo(stroke.points[0][0] * cssW, stroke.points[0][1] * cssH);
    for (var i = 1; i < stroke.points.length; i += 1) {
      ctx.lineTo(stroke.points[i][0] * cssW, stroke.points[i][1] * cssH);
    }
    ctx.stroke();
  }
  function redrawCanvas() {
    if (!ctx) return;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.restore();
    if (ctx.setTransform) ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = '#e05a3a';
    ctx.fillStyle = '#e05a3a';
    ctx.lineWidth = 3;
    for (var i = 0; i < strokes.length; i += 1) drawStrokeObject(strokes[i]);
  }
  function clearStrokes() {
    strokes = [];
    currentStroke = null;
    if (ctx) {
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.restore();
    }
    document.documentElement.classList.remove('__tmf-drawing');
  }
  function hidePopup() {
    popEl.style.display = 'none';
    inputEl.value = '';
  }
  function placePopup(left, top) {
    popEl.style.left = '0px';
    popEl.style.top = '0px';
    popEl.style.display = 'block';
    var w = popEl.offsetWidth || 280;
    var h = popEl.offsetHeight || 90;
    var maxLeft = Math.max(8, window.innerWidth - w - 8);
    var maxTop = Math.max(8, window.innerHeight - h - 8);
    popEl.style.left = Math.round(Math.min(maxLeft, Math.max(8, left))) + 'px';
    popEl.style.top = Math.round(Math.min(maxTop, Math.max(8, top))) + 'px';
  }
  function finishSession() {
    if (commitTimer) { clearTimeout(commitTimer); commitTimer = 0; }
    mode = '';
    pending = null;
    committing = false;
    hidePopup();
    clearStrokes();
  }
  function cancelCurrent() {
    finishSession();
  }
  function showDrawPopup(x, y) {
    inputEl.placeholder = 'Write a comment\\u2026';
    hintEl.textContent = 'Drawing mode \\u00B7 keep drawing \\u00B7 Enter to add \\u00B7 Esc to cancel';
    inputEl.value = '';
    placePopup((Number(x) || 0) + 14, (Number(y) || 0) + 14);
    setTimeout(function () { try { inputEl.focus(); } catch (_) {} }, 0);
  }
  function showRequirePopup(x, y) {
    mode = 'require';
    pending = { kind: 'require', id: nextId('q') };
    inputEl.placeholder = 'Add a requirement\\u2026';
    hintEl.textContent = 'Enter to add \\u00B7 Ctrl+Enter to send all \\u00B7 Esc to cancel';
    inputEl.value = '';
    placePopup((Number(x) || 0) + 8, (Number(y) || 0) + 8);
    setTimeout(function () { try { inputEl.focus(); } catch (_) {} }, 0);
  }
  function drawingRect() {
    var minX = Infinity;
    var minY = Infinity;
    var maxX = -Infinity;
    var maxY = -Infinity;
    for (var i = 0; i < strokes.length; i += 1) {
      var points = strokes[i].points || [];
      for (var j = 0; j < points.length; j += 1) {
        var x = points[j][0] * cssW;
        var y = points[j][1] * cssH;
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
    if (!Number.isFinite(minX) || !Number.isFinite(minY) || !Number.isFinite(maxX) || !Number.isFinite(maxY)) return null;
    var pad = 16;
    var x = Math.max(0, Math.floor(minX - pad));
    var y = Math.max(0, Math.floor(minY - pad));
    var right = Math.min(cssW, Math.ceil(maxX + pad));
    var bottom = Math.min(cssH, Math.ceil(maxY + pad));
    return {
      x: x,
      y: y,
      width: Math.max(1, right - x),
      height: Math.max(1, bottom - y)
    };
  }
  function beginStroke(ev) {
    suppressClickUntil = Date.now() + 300;
    currentStroke = { pointerId: ev.pointerId, points: [[clamp01(ev.clientX / cssW), clamp01(ev.clientY / cssH)]] };
    strokes.push(currentStroke);
    if (currentStroke.points.length === 1) {
      var p = currentStroke.points[0];
      if (ctx) {
        ctx.beginPath();
        ctx.arc(p[0] * cssW, p[1] * cssH, 2.4, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    try { (document.documentElement || document.body).setPointerCapture(ev.pointerId); } catch (_) {}
  }
  function extendStroke(ev) {
    if (!currentStroke || ev.pointerId !== currentStroke.pointerId) return;
    var prev = currentStroke.points[currentStroke.points.length - 1];
    var next = [clamp01(ev.clientX / cssW), clamp01(ev.clientY / cssH)];
    currentStroke.points.push(next);
    if (ctx) {
      ctx.beginPath();
      ctx.moveTo(prev[0] * cssW, prev[1] * cssH);
      ctx.lineTo(next[0] * cssW, next[1] * cssH);
      ctx.stroke();
    }
  }
  function endStroke(ev) {
    if (!currentStroke || ev.pointerId !== currentStroke.pointerId) return;
    extendStroke(ev);
    currentStroke = null;
    if (mode === 'draw' && popEl.style.display === 'none') {
      showDrawPopup(ev.clientX, ev.clientY);
    } else {
      setTimeout(function () { try { inputEl.focus(); } catch (_) {} }, 0);
    }
  }
  function commitCurrent(thenSend) {
    if (!mode || !pending || committing) return false;
    var text = String(inputEl.value || '').trim();
    if (mode === 'draw') {
      if (!strokes.length) { finishSession(); return false; }
      var rect = drawingRect();
      var payloadStrokes = strokes.map(function (stroke) {
        return (stroke.points || []).map(function (p) { return [round4(p[0]), round4(p[1])]; });
      });
      var id = pending.id;
      hidePopup();
      committing = true;
      post({
        type: 'draw-commit',
        id: id,
        strokes: payloadStrokes,
        rect: rect || { x: 0, y: 0, width: cssW, height: cssH },
        comment: text.slice(0, 2000),
        thenSend: !!thenSend
      });
      if (commitTimer) clearTimeout(commitTimer);
      commitTimer = setTimeout(function () {
        if (committing && pending && pending.id === id) finishSession();
      }, 8000);
      return true;
    }
    if (mode === 'require') {
      if (!text) { inputEl.focus(); return false; }
      post({ type: 'requirement', text: text.slice(0, 4000), thenSend: !!thenSend });
      hidePopup();
      mode = '';
      pending = null;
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
      return;
    }
    if (data.type === 'tmf-draw-done') {
      if (committing && pending && String(data.id || '') === String(pending.id || '')) finishSession();
    }
  });

  window.addEventListener('pointerdown', function (ev) {
    if (ev.button !== 0 || isInsidePop(ev.target) || !active) return;
    var wantsDraw = ev.ctrlKey || ev.metaKey || mode === 'draw';
    if (!wantsDraw) {
      if (mode === 'require') cancelCurrent();
      return;
    }
    if (committing) {
      ev.preventDefault();
      ev.stopPropagation();
      return;
    }
    if (mode === 'require') cancelCurrent();
    if (mode !== 'draw') {
      mode = 'draw';
      strokes = [];
      pending = { kind: 'draw', id: nextId('d') };
      document.documentElement.classList.add('__tmf-drawing');
      resizeCanvas();
    }
    ev.preventDefault();
    ev.stopPropagation();
    beginStroke(ev);
  }, true);

  window.addEventListener('pointermove', function (ev) {
    if (!currentStroke || ev.pointerId !== currentStroke.pointerId) return;
    ev.preventDefault();
    ev.stopPropagation();
    extendStroke(ev);
  }, true);

  window.addEventListener('pointerup', function (ev) {
    if (!currentStroke || ev.pointerId !== currentStroke.pointerId) return;
    ev.preventDefault();
    ev.stopPropagation();
    endStroke(ev);
  }, true);

  window.addEventListener('pointercancel', function (ev) {
    if (currentStroke && ev.pointerId === currentStroke.pointerId) currentStroke = null;
  }, true);

  window.addEventListener('contextmenu', function (ev) {
    if (!active || !(ev.ctrlKey || ev.metaKey)) return;
    ev.preventDefault();
    ev.stopPropagation();
    if (mode === 'draw' || committing) return;
    cancelCurrent();
    showRequirePopup(ev.clientX, ev.clientY);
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
      if (mode === 'draw') {
        if (!committing) commitCurrent(true);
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
    if (ev.key === 'Escape' && (mode || committing || currentStroke)) {
      ev.preventDefault();
      ev.stopPropagation();
      if (!committing) cancelCurrent();
      return;
    }
    if (ev.key === 'Enter' && mode === 'draw' && !committing && !isInsidePop(ev.target) && !ev.shiftKey && !ev.altKey && !ev.ctrlKey && !ev.metaKey) {
      ev.preventDefault();
      ev.stopPropagation();
      commitCurrent(false);
    }
  }, true);

  window.addEventListener('click', function (ev) {
    if (Date.now() < suppressClickUntil) {
      ev.preventDefault();
      ev.stopPropagation();
    }
  }, true);
  window.addEventListener('mousedown', function (ev) {
    if (!active || ev.button !== 0 || isInsidePop(ev.target)) return;
    if ((ev.ctrlKey || ev.metaKey) || mode === 'draw') {
      ev.preventDefault();
      ev.stopPropagation();
    }
  }, true);
  window.addEventListener('resize', function () { resizeCanvas(); });
  resizeCanvas();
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
