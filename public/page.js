// Shows a published Page Builder page to everyone: /p/<id>. Move-to-page buttons go to the other page.
// /p on its own lists every published page.
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const BASE_W = 1000; // same as the builder: font sizes are "px on a 1000-px-wide page"
  const cache = {};
  let current = null;

  const okImage = (u) => typeof u === 'string' && (/^\/uploads\/[\w.-]+$/.test(u) || /^https:\/\/[^\s"'()<>\\]+$/.test(u));
  const cssUrl = (u) => (okImage(u) ? `url("${u}")` : 'none');
  function hexA(hex, a) {
    const n = parseInt((/^#[0-9a-fA-F]{6}$/.test(hex) ? hex : '#2a2a3a').slice(1), 16);
    return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a == null ? 1 : a})`;
  }
  function draw() {
    const stage = $('stage');
    const data = current.data || {};
    stage.innerHTML = '';
    stage.style.backgroundColor = data.bg || '#0b0b12';
    stage.style.backgroundImage = cssUrl(data.bgImage);
    stage.style.backgroundSize = data.bgFit === 'contain' ? 'contain' : 'cover';
    const scale = (stage.clientWidth || BASE_W) / BASE_W;
    for (const e of data.elements || []) {
      const d = document.createElement('div');
      d.className = `el ${e.type}${e.hidden ? ' hidden-el' : ''}`;
      d.dataset.id = e.id;
      Object.assign(d.style, {
        left: `${e.x}%`, top: `${e.y}%`, width: `${e.w}%`, height: `${e.h}%`,
        backgroundColor: hexA(e.color, e.opacity),
        backgroundImage: cssUrl(e.image),
        backgroundSize: e.imageFit === 'contain' ? 'contain' : 'cover',
        borderRadius: `${e.radius}%`,
        color: e.textColor,
        fontSize: `${e.fontSize * scale}px`,
      });
      if (e.type === 'clock' && window.ValkClock) window.ValkClock.setUp(d, e);
      else d.textContent = e.text || ''; // never HTML
      if (e.type === 'nav') { d.setAttribute('role', 'link'); d.tabIndex = 0; if (e.text) d.setAttribute('aria-label', e.text); }
      stage.appendChild(d);
    }
    document.title = `${current.name} · Valk`;
  }

  async function fetchPage(id) {
    if (cache[id]) return cache[id];
    const res = await fetch(`/api/pages/${encodeURIComponent(id)}`);
    if (!res.ok) return null;
    return (cache[id] = await res.json());
  }
  let toastTimer = null;
  function toast(msg) {
    $('toast').textContent = msg;
    $('toast').hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { $('toast').hidden = true; }, 2500);
  }

  async function show(id, push) {
    const p = await fetchPage(id);
    if (!p) {
      if (!current) { showList("That page isn't published (or it was taken down)."); return; }
      toast("That page isn't published yet.");
      return;
    }
    current = p;
    $('list').hidden = true;
    $('view').hidden = false;
    draw();
    const st = $('stage');
    st.classList.remove('fade'); void st.offsetWidth; st.classList.add('fade');
    if (push) history.pushState({ id }, '', `/p/${encodeURIComponent(id)}`);
  }

  async function showList(note) {
    $('view').hidden = true;
    $('list').hidden = false;
    document.title = 'Valk pages';
    const { pages } = await fetch('/api/pages').then((r) => r.json()).catch(() => ({ pages: [] }));
    const ul = $('list-items');
    ul.innerHTML = '';
    for (const p of pages) {
      const li = document.createElement('li');
      const a = document.createElement('a');
      a.href = `/p/${encodeURIComponent(p.id)}`;
      a.textContent = p.name;
      li.appendChild(a);
      ul.appendChild(li);
    }
    $('list-empty').hidden = pages.length > 0;
    if (note) toast(note);
  }

  function go(el) {
    const e = current && (current.data.elements || []).find((x) => x.id === el.dataset.id);
    if (e && e.target) show(e.target, true);
  }
  $('stage').addEventListener('click', (ev) => { const d = ev.target.closest('.el.nav'); if (d) go(d); });
  $('stage').addEventListener('keydown', (ev) => {
    const d = ev.target.closest && ev.target.closest('.el.nav');
    if (d && (ev.key === 'Enter' || ev.key === ' ')) { ev.preventDefault(); go(d); }
  });
  window.addEventListener('resize', () => { if (current && !$('view').hidden) draw(); });
  window.addEventListener('popstate', () => start());

  function start() {
    const m = location.pathname.match(/^\/p\/([\w-]+)/);
    const id = m ? m[1] : new URLSearchParams(location.search).get('id');
    if (id) show(id, false); else showList();
  }
  start();
})();
