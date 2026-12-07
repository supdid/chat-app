// Valk Page Builder - only for devs and admins (the server checks every request).
// A page is a dark 16:9 canvas. You insert "GUIs" (frames): colour them, fill them with a picture, put
// text on them, and "Move to page" buttons that go to another page. Positions and sizes are kept in % of
// the page, so it looks the same at any size. ▶ Test hides all the editing outlines and makes the buttons work.
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const TOKEN = localStorage.getItem('valk-account-token') || localStorage.getItem('valk-admin-key') || '';
  const BASE_W = 1000; // font sizes are "px on a 1000-px-wide page" and scale with it

  let pages = [];          // [{id, name}]
  let page = null;         // {id, name, data: {bg, bgImage, bgFit, elements: []}}
  let selId = null;
  let undoStack = [], redoStack = [];
  let saveTimer = null, saving = false, dirty = false;

  async function api(method, url, body) {
    const res = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${TOKEN}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error || `Request failed (${res.status})`);
    return json;
  }

  // ---- who can use it ----
  async function boot() {
    let me = { allowed: false };
    if (TOKEN) { try { me = await api('GET', '/api/builder/me'); } catch { /* not allowed */ } }
    if (!me.allowed) {
      $('gate-msg').textContent = TOKEN
        ? 'The page builder is only for Valk devs and admins.'
        : 'Sign in to Valk first (with a dev or admin account), then come back here.';
      return;
    }
    $('gate').hidden = true;
    $('app').hidden = false;
    await loadPages();
    const want = new URLSearchParams(location.search).get('page');
    if (!pages.length) await createPage('Page 1');
    else await openPage(pages.find((p) => p.id === want) ? want : pages[0].id);
  }

  // ---- pages ----
  async function loadPages() {
    pages = (await api('GET', '/api/builder/pages')).pages;
    renderPageSelect();
  }
  function renderPageSelect() {
    const sel = $('page-select');
    sel.innerHTML = '';
    for (const p of pages) {
      const o = document.createElement('option');
      o.value = p.id;
      o.textContent = p.name;
      sel.appendChild(o);
    }
    if (page) sel.value = page.id;
  }
  async function openPage(id) {
    await flushSave();
    page = await api('GET', `/api/builder/pages/${encodeURIComponent(id)}`);
    page.data.elements = page.data.elements || [];
    selId = null;
    undoStack = []; redoStack = [];
    history.replaceState(null, '', `?page=${encodeURIComponent(id)}`);
    renderPageSelect();
    render();
    renderPublishButton();
  }
  async function createPage(name) {
    await flushSave();
    const p = await api('POST', '/api/builder/pages', { name });
    pages.push({ id: p.id, name: p.name });
    await openPage(p.id);
    return p;
  }

  // ---- saving (a moment after each change) ----
  function changed() {
    dirty = true;
    $('save-state').textContent = 'Unsaved…';
    $('save-state').classList.remove('bad');
    clearTimeout(saveTimer);
    saveTimer = setTimeout(save, 700);
  }
  async function save() {
    if (!page || saving || !dirty) return;
    saving = true;
    dirty = false;
    $('save-state').textContent = 'Saving…';
    try {
      await api('PUT', `/api/builder/pages/${encodeURIComponent(page.id)}`, { name: page.name, data: page.data });
      $('save-state').textContent = 'Saved';
    } catch (err) {
      dirty = true;
      $('save-state').textContent = 'Not saved!';
      $('save-state').classList.add('bad');
      $('save-state').title = err.message;
    }
    saving = false;
    if (dirty) { clearTimeout(saveTimer); saveTimer = setTimeout(save, 1500); }
  }
  async function flushSave() {
    clearTimeout(saveTimer);
    while (saving) await new Promise((r) => setTimeout(r, 50));
    if (dirty) await save();
  }
  window.addEventListener('beforeunload', (e) => { if (dirty || saving) { e.preventDefault(); e.returnValue = ''; } });

  // ---- undo ----
  function snapshot() {
    undoStack.push(JSON.stringify(page.data));
    if (undoStack.length > 60) undoStack.shift();
    redoStack = [];
  }
  function undo() {
    if (!undoStack.length) return;
    redoStack.push(JSON.stringify(page.data));
    page.data = JSON.parse(undoStack.pop());
    if (!page.data.elements.some((e) => e.id === selId)) selId = null;
    render(); changed();
  }
  function redo() {
    if (!redoStack.length) return;
    undoStack.push(JSON.stringify(page.data));
    page.data = JSON.parse(redoStack.pop());
    render(); changed();
  }

  // ---- drawing a page (the editor and the test view use the same drawing) ----
  const okImage = (u) => typeof u === 'string' && (/^\/uploads\/[\w.-]+$/.test(u) || /^https:\/\/[^\s"'()<>\\]+$/.test(u));
  const cssUrl = (u) => (okImage(u) ? `url("${u}")` : 'none');
  function drawPage(stage, data, editing) {
    stage.innerHTML = '';
    stage.style.backgroundColor = data.bg || '#0b0b12';
    stage.style.backgroundImage = cssUrl(data.bgImage);
    stage.style.backgroundSize = data.bgFit === 'contain' ? 'contain' : 'cover';
    const scale = (stage.clientWidth || BASE_W) / BASE_W;
    for (const e of data.elements) {
      const d = document.createElement('div');
      d.className = `el ${e.type}${e.hidden ? ' hidden-el' : ''}${editing && e.id === selId ? ' sel' : ''}`;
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
      else d.textContent = e.text || '';
      if (editing && e.type === 'nav') {
        const tag = document.createElement('span');
        tag.className = 'tag';
        const t = pages.find((p) => p.id === e.target);
        tag.textContent = `➜ ${t ? t.name : 'no page picked'}`;
        d.appendChild(tag);
      }
      if (editing && e.id === selId) {
        for (const h of ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']) {
          const hd = document.createElement('div');
          hd.className = `handle ${h}`;
          hd.dataset.handle = h;
          d.appendChild(hd);
        }
      }
      stage.appendChild(d);
    }
  }
  function hexA(hex, a) {
    const n = parseInt((hex || '#2a2a3a').slice(1), 16);
    return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a == null ? 1 : a})`;
  }
  function render() {
    if (!page) return;
    drawPage($('stage'), page.data, true);
    $('bg-color').value = page.data.bg || '#0b0b12';
    renderPanel();
    $('undo').disabled = !undoStack.length;
    $('redo').disabled = !redoStack.length;
  }
  window.addEventListener('resize', () => {
    render();
    if (!$('test-view').hidden && testPage) drawPage($('test-stage'), testPage.data, false);
  });

  // ---- inserting ----
  const newId = () => Math.random().toString(36).slice(2, 10);
  function insert(over) {
    snapshot();
    const n = page.data.elements.length;
    const e = Object.assign({
      id: newId(), type: 'frame', x: 35 + (n % 6) * 2, y: 30 + (n % 6) * 2, w: 30, h: 30,
      color: '#2d2d44', opacity: 1, radius: 0, image: '', imageFit: 'cover', text: '', textColor: '#ffffff', fontSize: 28,
      target: '', hidden: false,
    }, over);
    page.data.elements.push(e);
    selId = e.id;
    render(); changed();
    return e;
  }
  $('add-frame').onclick = () => insert({});
  $('add-text').onclick = () => insert({ w: 40, h: 12, opacity: 0, text: 'Your text here', fontSize: 40 });
  $('add-clock').onclick = () => insert({ type: 'clock', x: 35, y: 8, w: 30, h: 14, color: '#000000', opacity: 0.45, radius: 12,
    fontSize: 48, clockFormat: '12', clockSeconds: true, clockDate: false });
  $('add-nav').onclick = () => {
    const other = pages.find((p) => p.id !== page.id);
    insert({ type: 'nav', x: 70, y: 80, w: 24, h: 11, color: '#5b3df5', radius: 18, text: 'Next page ➜', fontSize: 30,
      target: other ? other.id : '' });
  };
  $('add-image').onclick = async () => {
    const url = await pickImage();
    if (url) insert({ image: url, opacity: 1, color: '#000000', w: 40, h: 40 });
  };

  // a picture: upload one from this computer, or paste a link
  function pickImage() {
    return new Promise((resolve) => {
      const f = $('file');
      f.value = '';
      f.onchange = async () => {
        const file = f.files[0];
        if (!file) return resolve('');
        $('save-state').textContent = 'Uploading…';
        try {
          const fd = new FormData();
          fd.append('file', file);
          const res = await fetch('/upload', { method: 'POST', body: fd });
          const j = await res.json();
          if (!res.ok || !j.url || j.mediaType !== 'image') throw new Error(j.error || 'That file is not a picture');
          $('save-state').textContent = 'Uploaded';
          resolve(j.url);
        } catch (err) {
          alert(`Couldn't upload: ${err.message}`);
          $('save-state').textContent = '';
          resolve('');
        }
      };
      // (cancel = maybe they'd rather paste a link)
      f.oncancel = () => {
        const u = prompt('Or paste a picture link (https://...)', '');
        resolve(u && okImage(u.trim()) ? u.trim() : '');
      };
      f.click();
    });
  }

  $('bg-color').oninput = (ev) => { if (!page) return; page.data.bg = ev.target.value; drawPage($('stage'), page.data, true); changed(); };
  $('bg-color').onchange = () => {};
  $('bg-color').onfocus = () => snapshot();
  $('bg-image').onclick = async () => {
    const url = await pickImage();
    if (url) { snapshot(); page.data.bgImage = url; render(); changed(); }
  };
  $('bg-clear').onclick = () => { snapshot(); page.data.bgImage = ''; render(); changed(); };

  // ---- the properties panel ----
  const sel = () => page && page.data.elements.find((e) => e.id === selId);
  function renderPanel() {
    const e = sel();
    $('panel-empty').hidden = !!e;
    $('panel-props').hidden = !e;
    if (!e) return;
    $('prop-title').textContent = e.type === 'nav' ? '➜ Move to page button' : e.type === 'clock' ? '🕒 Clock' : (e.image ? '🖼 Picture frame' : '▭ Frame');
    $('p-text-label').textContent = e.type === 'clock' ? 'Words above the time (optional)' : 'Text';
    $('clock-props').hidden = e.type !== 'clock';
    if (e.type === 'clock') {
      $('p-clock-format').value = e.clockFormat === '24' ? '24' : '12';
      $('p-clock-seconds').checked = e.clockSeconds !== false;
      $('p-clock-date').checked = !!e.clockDate;
    }
    $('p-color').value = e.color;
    $('p-opacity').value = e.opacity;
    $('p-radius').value = e.radius;
    $('p-fit').value = e.imageFit;
    $('p-image-clear').disabled = !e.image;
    if (document.activeElement !== $('p-text')) $('p-text').value = e.text;
    $('p-text-color').value = e.textColor;
    $('p-font').value = e.fontSize;
    $('p-hidden').checked = e.hidden;
    for (const k of ['x', 'y', 'w', 'h']) if (document.activeElement !== $(`p-${k}`)) $(`p-${k}`).value = Math.round(e[k] * 10) / 10;
    $('nav-props').hidden = e.type !== 'nav';
    if (e.type === 'nav') {
      const t = $('p-target');
      t.innerHTML = '';
      const none = new Option('(pick a page)', '');
      t.appendChild(none);
      for (const p of pages) if (p.id !== page.id) t.appendChild(new Option(p.name, p.id));
      t.appendChild(new Option('＋ Make a new page…', '__new'));
      t.value = pages.some((p) => p.id === e.target) ? e.target : '';
      $('p-go').disabled = !pages.some((p) => p.id === e.target);
    }
  }
  // change a property: snapshot once per "edit session" (focus), redraw, save
  function bindProp(id, key, conv, live) {
    const input = $(id);
    input.addEventListener('focus', () => snapshot());
    input.addEventListener(live ? 'input' : 'change', () => {
      const e = sel();
      if (!e) return;
      e[key] = conv(input);
      drawPage($('stage'), page.data, true);
      changed();
    });
  }
  bindProp('p-color', 'color', (i) => i.value, true);
  bindProp('p-opacity', 'opacity', (i) => Number(i.value), true);
  bindProp('p-radius', 'radius', (i) => Number(i.value), true);
  bindProp('p-fit', 'imageFit', (i) => i.value);
  bindProp('p-text', 'text', (i) => i.value, true);
  bindProp('p-clock-format', 'clockFormat', (i) => i.value);
  bindProp('p-clock-seconds', 'clockSeconds', (i) => i.checked);
  bindProp('p-clock-date', 'clockDate', (i) => i.checked);
  bindProp('p-text-color', 'textColor', (i) => i.value, true);
  bindProp('p-font', 'fontSize', (i) => Math.max(6, Math.min(160, Number(i.value) || 20)), true);
  bindProp('p-hidden', 'hidden', (i) => i.checked);
  for (const k of ['x', 'y', 'w', 'h']) bindProp(`p-${k}`, k, (i) => Number(i.value) || 0, true);
  $('p-image').onclick = async () => {
    const e = sel();
    const url = e && await pickImage();
    if (url) { snapshot(); e.image = url; render(); changed(); }
  };
  $('p-image-clear').onclick = () => { const e = sel(); if (e) { snapshot(); e.image = ''; render(); changed(); } };
  $('p-target').onchange = async () => {
    const e = sel();
    if (!e) return;
    let v = $('p-target').value;
    if (v === '__new') {
      const name = prompt('Name for the new page:', `Page ${pages.length + 1}`);
      if (!name) { renderPanel(); return; }
      const keep = page.id, elId = e.id;
      snapshot();
      await flushSave();
      const p = await api('POST', '/api/builder/pages', { name });
      pages.push({ id: p.id, name: p.name });
      e.target = p.id;
      changed();
      await flushSave();
      renderPageSelect();
      if (page.id === keep) { selId = elId; render(); }
      return;
    }
    snapshot();
    e.target = v;
    render(); changed();
  };
  $('p-go').onclick = () => { const e = sel(); if (e && e.target) openPage(e.target); };
  $('p-front').onclick = () => reorder(1);
  $('p-back').onclick = () => reorder(-1);
  function reorder(dir) {
    const list = page.data.elements;
    const i = list.findIndex((e) => e.id === selId);
    if (i < 0) return;
    snapshot();
    const [e] = list.splice(i, 1);
    if (dir > 0) list.push(e); else list.unshift(e);
    render(); changed();
  }
  $('p-dup').onclick = duplicate;
  $('p-del').onclick = removeSel;
  function duplicate() {
    const e = sel();
    if (!e) return;
    insert(Object.assign({}, e, { id: newId(), x: e.x + 2, y: e.y + 2 }));
  }
  function removeSel() {
    const list = page.data.elements;
    const i = list.findIndex((e) => e.id === selId);
    if (i < 0) return;
    snapshot();
    list.splice(i, 1);
    selId = null;
    render(); changed();
  }

  // ---- moving and resizing with the mouse (or a finger) ----
  let drag = null;
  $('stage').addEventListener('pointerdown', (ev) => {
    const elDiv = ev.target.closest('.el');
    if (!elDiv) { if (selId) { selId = null; render(); } return; }
    ev.preventDefault();
    const id = elDiv.dataset.id;
    if (selId !== id) { selId = id; render(); }
    const e = sel();
    const rect = $('stage').getBoundingClientRect();
    drag = { handle: ev.target.dataset.handle || null, sx: ev.clientX, sy: ev.clientY, rect,
      start: { x: e.x, y: e.y, w: e.w, h: e.h }, snapped: false };
    $('stage').setPointerCapture(ev.pointerId);
  });
  $('stage').addEventListener('pointermove', (ev) => {
    if (!drag) return;
    const e = sel();
    if (!e) return;
    const dx = ((ev.clientX - drag.sx) / drag.rect.width) * 100;
    const dy = ((ev.clientY - drag.sy) / drag.rect.height) * 100;
    if (!drag.snapped) {
      if (Math.abs(ev.clientX - drag.sx) + Math.abs(ev.clientY - drag.sy) < 3) return;
      snapshot();
      drag.snapped = true;
    }
    const s = drag.start;
    const snap = (v) => (ev.altKey ? v : Math.round(v * 2) / 2); // half-% grid (hold Alt for free)
    const h = drag.handle;
    if (!h) {
      e.x = snap(s.x + dx); e.y = snap(s.y + dy);
    } else {
      let { x, y, w, hh } = { x: s.x, y: s.y, w: s.w, hh: s.h };
      if (h.includes('e')) w = s.w + dx;
      if (h.includes('s')) hh = s.h + dy;
      if (h.includes('w')) { w = s.w - dx; x = s.x + dx; }
      if (h.includes('n')) { hh = s.h - dy; y = s.y + dy; }
      // (Shift: keep the shape)
      if (ev.shiftKey && h.length === 2) {
        const ratio = s.w / s.h;
        if (Math.abs(w / ratio) > Math.abs(hh)) hh = w / ratio; else w = hh * ratio;
        if (h.includes('w')) x = s.x + s.w - w;
        if (h.includes('n')) y = s.y + s.h - hh;
      }
      if (w < 1) { if (h.includes('w')) x -= 1 - w; w = 1; }
      if (hh < 1) { if (h.includes('n')) y -= 1 - hh; hh = 1; }
      e.x = snap(x); e.y = snap(y); e.w = snap(w); e.h = snap(hh);
    }
    drawPage($('stage'), page.data, true);
    renderPanel();
  });
  const endDrag = () => { if (drag && drag.snapped) changed(); drag = null; };
  $('stage').addEventListener('pointerup', endDrag);
  $('stage').addEventListener('pointercancel', endDrag);

  // ---- keys ----
  document.addEventListener('keydown', (ev) => {
    if (!$('test-view').hidden) { if (ev.key === 'Escape') stopTest(); return; }
    if (!$('pub-modal').hidden) { if (ev.key === 'Escape') $('pub-modal').hidden = true; return; }
    const typing = /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName);
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'z' && !typing) { ev.preventDefault(); ev.shiftKey ? redo() : undo(); return; }
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'y' && !typing) { ev.preventDefault(); redo(); return; }
    if (typing) return;
    const e = sel();
    if (!e) return;
    if (ev.key === 'Delete' || ev.key === 'Backspace') { ev.preventDefault(); removeSel(); }
    else if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'd') { ev.preventDefault(); duplicate(); }
    else if (ev.key.startsWith('Arrow')) {
      ev.preventDefault();
      const step = ev.shiftKey ? 5 : 0.5;
      snapshot();
      if (ev.key === 'ArrowLeft') e.x -= step; if (ev.key === 'ArrowRight') e.x += step;
      if (ev.key === 'ArrowUp') e.y -= step; if (ev.key === 'ArrowDown') e.y += step;
      render(); changed();
    } else if (ev.key === 'Escape') { selId = null; render(); }
  });
  $('undo').onclick = undo;
  $('redo').onclick = redo;

  // ---- the page bar ----
  $('page-select').onchange = (ev) => openPage(ev.target.value);
  $('new-page').onclick = async () => {
    const name = prompt('Name for the new page:', `Page ${pages.length + 1}`);
    if (name) await createPage(name.trim().slice(0, 60));
  };
  $('rename-page').onclick = () => {
    const name = prompt('New name for this page:', page.name);
    if (!name) return;
    page.name = name.trim().slice(0, 60) || page.name;
    const p = pages.find((x) => x.id === page.id);
    if (p) p.name = page.name;
    renderPageSelect(); render(); changed();
  };
  $('delete-page').onclick = async () => {
    if (!confirm(`Delete "${page.name}"? This can't be undone.`)) return;
    clearTimeout(saveTimer); dirty = false;
    await api('DELETE', `/api/builder/pages/${encodeURIComponent(page.id)}`);
    pages = pages.filter((p) => p.id !== page.id);
    page = null;
    if (!pages.length) await createPage('Page 1'); else await openPage(pages[0].id);
  };

  // ---- ▶ Test: the page as a visitor sees it; Move to page buttons work ----
  let testPage = null;
  const testCache = {};
  async function showTest(id) {
    try {
      testPage = id === page.id ? page : (testCache[id] || await api('GET', `/api/builder/pages/${encodeURIComponent(id)}`));
    } catch {
      return;
    }
    testCache[id] = testPage;
    const st = $('test-stage');
    drawPage(st, testPage.data, false);
    st.classList.remove('fade'); void st.offsetWidth; st.classList.add('fade');
  }
  $('test').onclick = async () => {
    await flushSave();
    for (const k of Object.keys(testCache)) delete testCache[k];
    $('test-view').hidden = false;
    $('app').hidden = true;        // (nothing from the editor shows through)
    await showTest(page.id);
  };
  function stopTest() { $('test-view').hidden = true; $('app').hidden = false; testPage = null; render(); }
  $('exit-test').onclick = stopTest;
  $('test-stage').addEventListener('click', (ev) => {
    const d = ev.target.closest('.el.nav');
    if (!d || !testPage) return;
    const e = testPage.data.elements.find((x) => x.id === d.dataset.id);
    if (e && e.target) showTest(e.target);
  });

  // ---- 🌐 Publish: a copy of the page as it is now goes live at /p/<id> for everyone ----
  // (edits after that stay private until you publish again)
  const pageInfo = () => pages.find((p) => p.id === page.id) || {};
  const liveUrl = () => `${location.origin}/p/${page.id}`;
  function renderPublishButton() {
    const info = pageInfo();
    const b = $('publish');
    b.classList.toggle('published', !!info.publishedAt);
    b.innerHTML = info.publishedAt ? '<span class="live-dot"></span>Live' : '🌐 Publish';
    b.title = info.publishedAt ? 'This page is live for everyone - click to update it or get the link' : 'Let everyone see this page';
  }
  function openPublish(note) {
    const info = pageInfo();
    const live = !!info.publishedAt;
    $('pub-title').textContent = live ? `"${page.name}" is live` : `Publish "${page.name}"`;
    $('pub-msg').textContent = note || (live
      ? `Everyone can see it at this link. It shows the page as it was on ${new Date(info.publishedAt).toLocaleString()}. Made changes since? Press Update to put them live.`
      : 'Everyone with the link will be able to see this page (they can\'t change it). Changes you make later stay private until you publish again.');
    $('pub-link-row').hidden = !live;
    $('pub-link').value = liveUrl();
    $('pub-open').href = `/p/${page.id}`;
    $('pub-unpublish').hidden = !live;
    $('pub-go').textContent = live ? '🌐 Update live page' : '🌐 Publish';
    $('pub-warn').hidden = true;
    $('pub-linked').hidden = true;
    $('pub-modal').hidden = false;
  }
  async function publish(linked) {
    await flushSave();
    if (dirty) { alert("The page didn't save, so it can't be published yet."); return; }
    const r = await api('POST', `/api/builder/pages/${encodeURIComponent(page.id)}/publish`, { linked });
    const now = Date.now();
    for (const p of r.published) { const info = pages.find((x) => x.id === p.id); if (info) info.publishedAt = now; }
    renderPublishButton();
    openPublish(linked && r.published.length > 1
      ? `Done! This page and ${r.published.length - 1} linked page${r.published.length > 2 ? 's are' : ' is'} live for everyone.`
      : 'Done! Everyone can see it at this link:');
    if (r.unpublishedLinks.length) {
      const names = r.unpublishedLinks.map((p) => `"${p.name}"`).join(', ');
      $('pub-warn').textContent = `Heads up: its Move to page buttons go to ${names}, which ${r.unpublishedLinks.length > 1 ? "aren't" : "isn't"} published, so those buttons won't work for visitors.`;
      $('pub-warn').hidden = false;
      $('pub-linked').hidden = false;
    }
  }
  $('publish').onclick = () => openPublish();
  $('pub-go').onclick = () => publish(false).catch((err) => alert(`Couldn't publish: ${err.message}`));
  $('pub-linked').onclick = () => publish(true).catch((err) => alert(`Couldn't publish: ${err.message}`));
  $('pub-close').onclick = () => { $('pub-modal').hidden = true; };
  $('pub-modal').addEventListener('click', (ev) => { if (ev.target === $('pub-modal')) $('pub-modal').hidden = true; });
  $('pub-copy').onclick = async () => {
    try { await navigator.clipboard.writeText(liveUrl()); $('pub-copy').textContent = 'Copied!'; }
    catch { $('pub-link').select(); }
    setTimeout(() => { $('pub-copy').textContent = 'Copy'; }, 1500);
  };
  $('pub-unpublish').onclick = async () => {
    if (!confirm(`Take "${page.name}" down? Nobody else will be able to see it until you publish it again.`)) return;
    try {
      await api('POST', `/api/builder/pages/${encodeURIComponent(page.id)}/unpublish`);
      pageInfo().publishedAt = null;
      renderPublishButton();
      $('pub-modal').hidden = true;
    } catch (err) { alert(`Couldn't take it down: ${err.message}`); }
  };

  boot().catch((err) => { $('gate-msg').textContent = `Something went wrong: ${err.message}`; });
})();
