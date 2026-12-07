// Page Builder "Clock" GUI: shows the exact time, ticking every second, in the viewer's own time zone.
// Shared by builder.js (editor + Test) and page.js (published pages).
(() => {
  'use strict';
  function format(e, now = new Date()) {
    const opts = { hour: 'numeric', minute: '2-digit', hour12: e.clockFormat !== '24' };
    if (e.clockSeconds !== false) opts.second = '2-digit';
    if (e.clockFormat === '24') opts.hour = '2-digit';
    let s = now.toLocaleTimeString([], opts);
    if (e.clockDate) s = `${now.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })}\n${s}`;
    return e.text ? `${e.text}\n${s}` : s;
  }
  // Every clock on the page keeps its settings on the element (data-clock), so one timer updates them all.
  function setUp(div, e) {
    div.dataset.clock = JSON.stringify({ text: e.text || '', clockFormat: e.clockFormat, clockSeconds: e.clockSeconds, clockDate: e.clockDate });
    const label = document.createElement('span');
    label.className = 'clock-text';
    label.textContent = format(e);
    div.prepend(label);
  }
  function tick() {
    const now = new Date();
    for (const div of document.querySelectorAll('.el.clock[data-clock]')) {
      let e;
      try { e = JSON.parse(div.dataset.clock); } catch { continue; }
      const label = div.querySelector('.clock-text');
      const t = format(e, now);
      if (label && label.textContent !== t) label.textContent = t;
    }
  }
  // line the ticks up with the real second changing
  setTimeout(() => { tick(); setInterval(tick, 1000); }, 1000 - (Date.now() % 1000));
  window.ValkClock = { format, setUp, tick };
})();
