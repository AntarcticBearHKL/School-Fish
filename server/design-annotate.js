'use strict';

// Script injected into a design preview iframe while the review window is
// blocking. It lets the user select text inside the generated HTML and tell
// the parent window about the selection (text, CSS selector and viewport rect)
// so the parent can attach an annotation to the review feedback.
const ANNOTATE_SCRIPT = `(function () {
  if (window.__sfhDesignAnnotate) return;
  window.__sfhDesignAnnotate = true;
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
        source: 'sfh-design-annotation',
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
    if (ev && ev.data && ev.data.type === 'sfh-design-clear-selection') {
      try { window.getSelection().removeAllRanges(); } catch (_) {}
    }
  });
})();`;

function injectAnnotationScript(html) {
  const source = String(html || '');
  const tag = `<script data-sfh-design-annotate>${ANNOTATE_SCRIPT}<\/script>`;
  const lower = source.toLowerCase();
  const index = lower.lastIndexOf('</body>');
  if (index >= 0) return `${source.slice(0, index)}${tag}${source.slice(index)}`;
  const htmlIndex = lower.lastIndexOf('</html>');
  if (htmlIndex >= 0) return `${source.slice(0, htmlIndex)}${tag}${source.slice(htmlIndex)}`;
  return `${source}${tag}`;
}

module.exports = { ANNOTATE_SCRIPT, injectAnnotationScript };
