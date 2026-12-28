'use strict';

/*
 * Dedicated vertical scrollbar control for detached sub-windows.
 * Native scrollbars stay hidden; this control renders a wider, always clear
 * track + draggable thumb and mirrors the scroller's scrollTop. It never
 * moves the scroller on its own — content updates only refresh the thumb.
 */
(function () {
  const YAH = (window.YAH = window.YAH || {});

  function attachScrollControl(scroller, control) {
    if (!scroller || !control) return null;
    const track = control.querySelector('.scroll-control-track');
    const thumb = control.querySelector('.scroll-control-thumb');
    if (!track || !thumb) return null;
    let drag = null;
    let frame = 0;
    let metrics = null;

    function measure() {
      const style = getComputedStyle(scroller);
      const view = scroller.clientHeight;
      const content = scroller.scrollHeight;
      const scrollable = view > 0 && content > view + 1 && /(auto|scroll)/.test(style.overflowY);
      control.classList.toggle('is-scrollable', scrollable);
      if (!scrollable) {
        metrics = null;
        control.setAttribute('aria-hidden', 'true');
        return;
      }
      control.removeAttribute('aria-hidden');
      const trackH = Math.max(1, track.clientHeight);
      const maxScroll = Math.max(1, content - view);
      const thumbH = Math.min(trackH, Math.max(36, Math.round((view / content) * trackH)));
      const range = Math.max(1, trackH - thumbH);
      const top = Math.round((Math.min(maxScroll, Math.max(0, scroller.scrollTop)) / maxScroll) * range);
      thumb.style.height = `${thumbH}px`;
      thumb.style.top = `${top}px`;
      metrics = { trackH, thumbH, range, maxScroll, rangeTop: track.getBoundingClientRect().top };
      control.setAttribute('aria-valuemin', '0');
      control.setAttribute('aria-valuemax', String(maxScroll));
      control.setAttribute('aria-valuenow', String(Math.round(scroller.scrollTop)));
      control.setAttribute('aria-valuetext', `${Math.round((scroller.scrollTop / maxScroll) * 100)}%`);
    }

    function schedule() {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        measure();
      });
    }

    function jumpToPointer(clientY) {
      if (!metrics) return;
      const offset = clientY - metrics.rangeTop - metrics.thumbH / 2;
      const ratio = Math.max(0, Math.min(1, offset / metrics.range));
      scroller.scrollTop = Math.round(ratio * metrics.maxScroll);
    }

    control.addEventListener('pointerdown', ev => {
      if (ev.button !== 0) return;
      ev.preventDefault();
      ev.stopPropagation();
      measure();
      if (!metrics) return;
      if (ev.target !== thumb) jumpToPointer(ev.clientY);
      drag = {
        pointerId: ev.pointerId,
        startY: ev.clientY,
        startTop: scroller.scrollTop,
        range: metrics.range,
        maxScroll: metrics.maxScroll,
      };
      control.classList.add('dragging');
      try { control.setPointerCapture(ev.pointerId); } catch (_) {}
    });

    control.addEventListener('pointermove', ev => {
      if (!drag || ev.pointerId !== drag.pointerId) return;
      ev.preventDefault();
      const dy = ev.clientY - drag.startY;
      scroller.scrollTop = Math.round(drag.startTop + (dy / drag.range) * drag.maxScroll);
    });

    function endDrag(ev) {
      if (!drag) return;
      if (ev && ev.pointerId !== undefined && ev.pointerId !== drag.pointerId) return;
      drag = null;
      control.classList.remove('dragging');
    }
    control.addEventListener('pointerup', endDrag);
    control.addEventListener('pointercancel', endDrag);
    control.addEventListener('lostpointercapture', endDrag);

    control.addEventListener('wheel', ev => {
      const unit = ev.deltaMode === 1 ? 16 : ev.deltaMode === 2 ? scroller.clientHeight : 1;
      scroller.scrollTop += ev.deltaY * unit;
      schedule();
      ev.preventDefault();
    }, { passive: false });

    control.addEventListener('keydown', ev => {
      const page = Math.max(48, Math.round(scroller.clientHeight * 0.85));
      let next = null;
      if (ev.key === 'ArrowDown') next = scroller.scrollTop + 36;
      else if (ev.key === 'ArrowUp') next = scroller.scrollTop - 36;
      else if (ev.key === 'PageDown') next = scroller.scrollTop + page;
      else if (ev.key === 'PageUp') next = scroller.scrollTop - page;
      else if (ev.key === 'Home') next = 0;
      else if (ev.key === 'End') next = scroller.scrollHeight;
      if (next == null) return;
      ev.preventDefault();
      scroller.scrollTop = next;
      schedule();
    });

    scroller.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    const observer = new MutationObserver(schedule);
    observer.observe(scroller, { childList: true, subtree: true, characterData: true });
    if (typeof ResizeObserver === 'function') {
      const resizeObserver = new ResizeObserver(schedule);
      resizeObserver.observe(scroller);
      resizeObserver.observe(track);
    }
    schedule();

    return { refresh: schedule, measure };
  }

  function attachAll() {
    const pairs = [
      ['subrail', 'rail-scroll'],
      ['subcontent', 'content-scroll'],
    ];
    const attached = [];
    for (const [scrollerId, controlId] of pairs) {
      const scroller = document.getElementById(scrollerId);
      const control = document.getElementById(controlId);
      if (!scroller || !control) continue;
      const api = attachScrollControl(scroller, control);
      if (api) attached.push({ scroller, control, ...api });
    }
    return attached;
  }

  YAH.scrollWidget = { attachScrollControl, attachAll };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', attachAll);
  else attachAll();
})();
