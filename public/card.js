// 💌 Holiday Card Maker: a scene drawn in code + your words + draggable emoji stickers → PNG.
const params = new URLSearchParams(location.search);
const roomCode = params.get('room');
const myName = params.get('name');
const roomPin = params.get('pin') || '';
if (roomCode && myName) document.getElementById('back-link').href = `index.html?room=${encodeURIComponent(roomCode)}&name=${encodeURIComponent(myName)}`;

const canvas = document.getElementById('card');
const ctx = canvas.getContext('2d');
const W = canvas.width; const H = canvas.height;
const $ = (id) => document.getElementById(id);

// Seeded random so a scene looks the same every redraw.
function rng(seed) { let s = seed; return () => { s = (s * 16807) % 2147483647; return (s - 1) / 2147483646; }; }

function sky(top, bottom) { const g = ctx.createLinearGradient(0, 0, 0, H); g.addColorStop(0, top); g.addColorStop(1, bottom); ctx.fillStyle = g; ctx.fillRect(0, 0, W, H); }
function snowflakes(n, seed, alpha = 0.8) {
  const r = rng(seed); ctx.fillStyle = `rgba(255,255,255,${alpha})`;
  for (let i = 0; i < n; i++) { ctx.beginPath(); ctx.arc(r() * W, r() * H, 1 + r() * 3, 0, Math.PI * 2); ctx.fill(); }
}
function hills(color, y, amp, seed) {
  const r = rng(seed); ctx.fillStyle = color; ctx.beginPath(); ctx.moveTo(0, H);
  const ph = r() * 6;
  for (let x = 0; x <= W; x += 10) ctx.lineTo(x, y + Math.sin(x / 140 + ph) * amp + Math.sin(x / 47 + ph * 2) * amp * 0.25);
  ctx.lineTo(W, H); ctx.closePath(); ctx.fill();
}
function pine(x, y, h, color = '#1f6f43') {
  ctx.fillStyle = '#5b3a1e'; ctx.fillRect(x - h * 0.05, y - h * 0.12, h * 0.1, h * 0.14);
  ctx.fillStyle = color;
  for (let i = 0; i < 3; i++) {
    const ty = y - h * 0.12 - i * h * 0.25; const w = h * (0.42 - i * 0.1);
    ctx.beginPath(); ctx.moveTo(x - w, ty); ctx.lineTo(x + w, ty); ctx.lineTo(x, ty - h * 0.42); ctx.closePath(); ctx.fill();
  }
}
function house(x, y, w, h, wall, roof, seed) {
  const r = rng(seed);
  ctx.fillStyle = wall; ctx.fillRect(x, y - h, w, h);
  ctx.fillStyle = roof; ctx.beginPath(); ctx.moveTo(x - 8, y - h); ctx.lineTo(x + w + 8, y - h); ctx.lineTo(x + w / 2, y - h - w * 0.55); ctx.closePath(); ctx.fill();
  ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.moveTo(x - 8, y - h); ctx.lineTo(x + w + 8, y - h); ctx.lineTo(x + w + 2, y - h - 7); ctx.lineTo(x - 2, y - h - 7); ctx.closePath(); ctx.fill();
  for (let i = 0; i < 2; i++) { ctx.fillStyle = r() < 0.85 ? '#ffd36b' : '#2b3a55'; ctx.fillRect(x + w * (0.15 + i * 0.45), y - h * 0.7, w * 0.25, h * 0.28); }
  ctx.fillStyle = '#6b3e1f'; ctx.fillRect(x + w * 0.4, y - h * 0.38, w * 0.2, h * 0.38);
}

const SCENES = {
  village: { label: '🏘️ Snowy village', ink: '#ffffff', draw() {
    sky('#0b1636', '#2a4a7a');
    ctx.fillStyle = '#fff6d5'; ctx.beginPath(); ctx.arc(650, 110, 52, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#0b1636'; ctx.beginPath(); ctx.arc(672, 98, 46, 0, Math.PI * 2); ctx.fill();
    snowflakes(70, 3, 0.7);
    hills('#c9dcf2', 430, 20, 5);
    const r = rng(9);
    for (let i = 0; i < 6; i++) house(40 + i * 125 + r() * 20, 470 + r() * 10, 80 + r() * 20, 60 + r() * 25, ['#b23a48', '#3d5a80', '#e9c46a', '#2a9d8f'][i % 4], '#41293a', i + 11);
    for (let i = 0; i < 5; i++) pine(100 + i * 160, 500, 90, '#14532d');
    hills('#f3f8ff', 505, 10, 8);
  } },
  tree: { label: '🎄 Christmas tree', ink: '#fff6d5', draw() {
    sky('#3b0d1c', '#7a1f2e');
    snowflakes(40, 7, 0.35);
    ctx.fillStyle = '#4a1422'; ctx.fillRect(0, 470, W, 90);
    pine(400, 470, 320, '#1e7a46');
    const r = rng(21); const cols = ['#ffd166', '#ef476f', '#4cc9f0', '#ffffff', '#c77dff'];
    for (let i = 0; i < 26; i++) {
      const ty = 190 + r() * 250; const spread = (ty - 150) * 0.4;
      ctx.fillStyle = cols[i % cols.length]; ctx.beginPath(); ctx.arc(400 + (r() - 0.5) * 2 * spread * 0.9, ty, 7 + r() * 4, 0, Math.PI * 2); ctx.fill();
    }
    ctx.save(); ctx.translate(400, 140); ctx.fillStyle = '#ffd166'; ctx.shadowColor = '#ffd166'; ctx.shadowBlur = 25; ctx.beginPath();
    for (let i = 0; i < 10; i++) { const a = -Math.PI / 2 + i * Math.PI / 5; const rr = i % 2 ? 14 : 34; ctx.lineTo(Math.cos(a) * rr, Math.sin(a) * rr); }
    ctx.closePath(); ctx.fill(); ctx.restore();
    const gifts = [[250, '#ef476f', '#ffd166'], [310, '#4cc9f0', '#ffffff'], [500, '#ffd166', '#ef476f'], [560, '#8ac926', '#ffffff']];
    for (const [x, box, rib] of gifts) { ctx.fillStyle = box; ctx.fillRect(x - 28, 452, 56, 46); ctx.fillStyle = rib; ctx.fillRect(x - 5, 452, 10, 46); ctx.fillRect(x - 28, 470, 56, 9); }
  } },
  snowman: { label: '⛄ Snowman', ink: '#0b2545', draw() {
    sky('#9ad0f5', '#e3f2ff');
    ctx.fillStyle = '#fff7c2'; ctx.beginPath(); ctx.arc(120, 100, 50, 0, Math.PI * 2); ctx.fill();
    hills('#ffffff', 400, 26, 4);
    for (let i = 0; i < 4; i++) pine(560 + i * 70, 410 + (i % 2) * 12, 130, '#2d6a4f');
    const x = 300; const ground = 490;
    ctx.fillStyle = '#ffffff'; ctx.strokeStyle = '#c9d8ea'; ctx.lineWidth = 3;
    for (const [dy, rr] of [[-70, 70], [-185, 52], [-268, 38]]) { ctx.beginPath(); ctx.arc(x, ground + dy, rr, 0, Math.PI * 2); ctx.fill(); ctx.stroke(); }
    ctx.fillStyle = '#1b1b1f'; ctx.fillRect(x - 40, ground - 312, 80, 10); ctx.fillRect(x - 26, ground - 360, 52, 50);
    ctx.fillStyle = '#d62828'; ctx.fillRect(x - 26, ground - 322, 52, 10);
    ctx.fillStyle = '#1b1b1f'; ctx.beginPath(); ctx.arc(x - 13, ground - 278, 4.5, 0, Math.PI * 2); ctx.arc(x + 13, ground - 278, 4.5, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#f77f00'; ctx.beginPath(); ctx.moveTo(x, ground - 268); ctx.lineTo(x + 34, ground - 262); ctx.lineTo(x, ground - 258); ctx.closePath(); ctx.fill();
    for (const dy of [-200, -175, -150]) { ctx.fillStyle = '#1b1b1f'; ctx.beginPath(); ctx.arc(x, ground + dy, 5, 0, Math.PI * 2); ctx.fill(); }
    ctx.fillStyle = '#d62828'; ctx.fillRect(x - 44, ground - 236, 88, 14); ctx.fillRect(x + 18, ground - 236, 16, 46);
    ctx.strokeStyle = '#6b3e1f'; ctx.lineWidth = 6; ctx.lineCap = 'round';
    ctx.beginPath(); ctx.moveTo(x - 48, ground - 190); ctx.lineTo(x - 120, ground - 240); ctx.moveTo(x + 48, ground - 190); ctx.lineTo(x + 118, ground - 236); ctx.stroke();
    snowflakes(50, 12, 0.9);
  } },
  fireworks: { label: '🎆 New Year fireworks', ink: '#ffffff', draw() {
    sky('#05030f', '#1a1440');
    const r = rng(33); const cols = ['#ff595e', '#ffca3a', '#8ac926', '#4cc9f0', '#ff70a6', '#c77dff'];
    ctx.globalCompositeOperation = 'lighter';
    for (let b = 0; b < 6; b++) {
      const cx = 90 + r() * 620; const cy = 70 + r() * 220; const col = cols[b % cols.length]; const n = 40; const R = 50 + r() * 50;
      for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2;
        ctx.strokeStyle = col; ctx.lineWidth = 2.5; ctx.globalAlpha = 0.85;
        ctx.beginPath(); ctx.moveTo(cx + Math.cos(a) * R * 0.25, cy + Math.sin(a) * R * 0.25); ctx.lineTo(cx + Math.cos(a) * R, cy + Math.sin(a) * R); ctx.stroke();
        ctx.fillStyle = col; ctx.beginPath(); ctx.arc(cx + Math.cos(a) * R * 1.1, cy + Math.sin(a) * R * 1.1, 2.5, 0, Math.PI * 2); ctx.fill();
      }
    }
    ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over';
    ctx.fillStyle = '#0d0a24';
    const r2 = rng(40);
    for (let x = 0; x < W; x += 40 + r2() * 30) { const h = 60 + r2() * 120; ctx.fillRect(x, H - h, 36 + r2() * 20, h); }
    ctx.fillStyle = '#ffd36b';
    for (let i = 0; i < 90; i++) ctx.fillRect(r2() * W, H - r2() * 150, 4, 5);
  } },
};

const STICKERS = ['🎅', '🤶', '🦌', '⛄', '🎄', '🎁', '⭐', '❄️', '🔔', '🕯️', '🍪', '🥛', '🧦', '🎀', '🐧', '🍭', '🎆', '🥳', '💖', '🐶', '🐱'];
const state = { scene: 'village', stickers: [] };
try { const saved = JSON.parse(localStorage.getItem('valk-card') || 'null'); if (saved && SCENES[saved.scene]) Object.assign(state, saved); } catch (err) { /* ignore */ }

function titleText() { const sel = $('title-select'); return sel.value === 'custom' ? ($('title-custom').value.trim() || 'Happy Holidays!') : sel.value; }
function fitFont(text, maxW, start, weight = 900) {
  let size = start;
  do { ctx.font = `${weight} ${size}px "Trebuchet MS", "Segoe UI", sans-serif`; size -= 2; } while (ctx.measureText(text).width > maxW && size > 18);
}
function render() {
  ctx.save();
  SCENES[state.scene].draw();
  ctx.restore();
  const ink = SCENES[state.scene].ink;
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  const title = titleText();
  fitFont(title, W - 80, 72);
  ctx.lineWidth = 8; ctx.strokeStyle = ink === '#0b2545' ? 'rgba(255,255,255,0.85)' : 'rgba(0,0,0,0.45)'; ctx.lineJoin = 'round';
  ctx.strokeText(title, W / 2, 62); ctx.fillStyle = ink; ctx.fillText(title, W / 2, 62);
  const msg = $('message-input').value.trim();
  if (msg) {
    fitFont(msg, W - 100, 30, 700);
    const tw = Math.min(W - 60, ctx.measureText(msg).width + 40);
    ctx.fillStyle = 'rgba(0,0,0,0.45)'; roundRect(W / 2 - tw / 2, H - 62, tw, 46, 23); ctx.fill();
    ctx.fillStyle = '#ffffff'; ctx.fillText(msg, W / 2, H - 39);
  }
  ctx.textBaseline = 'middle';
  for (const s of state.stickers) { ctx.font = `${s.size}px "Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif`; ctx.fillText(s.emoji, s.x, s.y); }
  try { localStorage.setItem('valk-card', JSON.stringify(state)); } catch (err) { /* ignore */ }
}
function roundRect(x, y, w, h, r) { ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath(); }

// scene chips
for (const [id, sc] of Object.entries(SCENES)) {
  const b = document.createElement('button'); b.type = 'button'; b.textContent = sc.label; b.setAttribute('role', 'radio'); b.dataset.id = id;
  b.addEventListener('click', () => {
    state.scene = id;
    const sel = $('title-select');
    if (id === 'fireworks' && sel.value === 'Merry Christmas!') sel.value = 'Happy New Year!';
    else if (id !== 'fireworks' && sel.value === 'Happy New Year!') sel.value = 'Merry Christmas!';
    paintChips(); render();
  });
  $('scenes').appendChild(b);
}
function paintChips() { for (const b of $('scenes').children) b.setAttribute('aria-checked', String(b.dataset.id === state.scene)); }
// sticker chips
for (const e of STICKERS) {
  const b = document.createElement('button'); b.type = 'button'; b.textContent = e; b.setAttribute('aria-label', `Add ${e} sticker`);
  b.addEventListener('click', () => {
    if (state.stickers.length >= 30) return;
    state.stickers.push({ emoji: e, x: 120 + Math.random() * (W - 240), y: 150 + Math.random() * (H - 260), size: 56 + Math.round(Math.random() * 24) });
    render();
  });
  $('stickers').appendChild(b);
}
$('clear-stickers').addEventListener('click', () => { state.stickers = []; render(); });
$('title-select').addEventListener('change', () => { $('title-custom').classList.toggle('hidden', $('title-select').value !== 'custom'); render(); });
$('title-custom').addEventListener('input', render);
$('message-input').addEventListener('input', render);

// drag stickers; tap the same sticker twice quickly to remove it
let drag = null; let lastTap = { i: -1, at: 0 };
function toCanvas(e) { const r = canvas.getBoundingClientRect(); return { x: (e.clientX - r.left) * (W / r.width), y: (e.clientY - r.top) * (H / r.height) }; }
canvas.addEventListener('pointerdown', (e) => {
  const p = toCanvas(e);
  for (let i = state.stickers.length - 1; i >= 0; i--) {
    const s = state.stickers[i];
    if (Math.abs(p.x - s.x) < s.size * 0.55 && Math.abs(p.y - s.y) < s.size * 0.55) {
      if (lastTap.i === i && Date.now() - lastTap.at < 400) { state.stickers.splice(i, 1); lastTap = { i: -1, at: 0 }; render(); return; }
      lastTap = { i, at: Date.now() };
      state.stickers.push(state.stickers.splice(i, 1)[0]); // bring to front
      drag = { s: state.stickers[state.stickers.length - 1], dx: s.x - p.x, dy: s.y - p.y };
      lastTap.i = state.stickers.length - 1;
      try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* synthetic pointer */ }
      return;
    }
  }
});
canvas.addEventListener('pointermove', (e) => { if (!drag) return; const p = toCanvas(e); drag.s.x = Math.max(0, Math.min(W, p.x + drag.dx)); drag.s.y = Math.max(0, Math.min(H, p.y + drag.dy)); render(); });
const endDrag = () => { drag = null; };
canvas.addEventListener('pointerup', endDrag); canvas.addEventListener('pointercancel', endDrag);

function toBlob() { return new Promise((res) => canvas.toBlob(res, 'image/png')); }
$('download-btn').addEventListener('click', () => {
  const a = document.createElement('a'); a.href = canvas.toDataURL('image/png'); a.download = `valk-card-${Date.now()}.png`; a.click();
});
const sendBtn = $('send-btn');
if (!roomCode || !myName) { sendBtn.disabled = true; $('status').textContent = 'Open the card maker from a chat room to send it there.'; }
sendBtn.addEventListener('click', async () => {
  if (!roomCode || !myName) return;
  sendBtn.disabled = true; const original = sendBtn.textContent;
  try {
    const blob = await toBlob();
    const fd = new FormData(); fd.append('file', blob, `valk-card-${Date.now()}.png`);
    const up = await fetch('/upload', { method: 'POST', body: fd });
    const upData = await up.json();
    if (!up.ok || !upData.url) throw new Error('upload');
    const headers = { 'Content-Type': 'application/json' };
    const token = localStorage.getItem('valk-account-token'); if (token) headers.Authorization = `Bearer ${token}`;
    const post = await fetch('/post-media', { method: 'POST', headers, body: JSON.stringify({ code: roomCode, name: myName, pin: roomPin, mediaUrl: upData.url, mediaType: 'image', caption: '💌 A holiday card for the room!' }) });
    if (!post.ok) throw new Error('post');
    sendBtn.textContent = '✅ Sent!'; $('status').textContent = 'Your card is in the chat 💌';
  } catch (err) {
    sendBtn.textContent = '❌ Couldn’t send'; $('status').textContent = 'Something went wrong sending the card — try again.';
  } finally { setTimeout(() => { sendBtn.textContent = original; sendBtn.disabled = false; }, 1800); }
});

window.__card = { state, render, get png() { return canvas.toDataURL('image/png').length; } };
paintChips();
render();
