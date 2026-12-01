// 🎁 Gift Catch: catch falling presents with a sled, dodge the coal. Room leaderboard over the
// shared arcade protocol (game 'giftcatch').
const params = new URLSearchParams(location.search);
const roomCode = params.get('room');
const myName = (params.get('name') || 'Player').slice(0, 30);
const backLink = document.getElementById('back-link');
if (roomCode) backLink.href = `index.html?room=${encodeURIComponent(roomCode)}&name=${encodeURIComponent(myName)}`;

const canvas = document.getElementById('scene');
const ctx = canvas.getContext('2d');
const scoreEl = document.getElementById('score');
const comboEl = document.getElementById('combo');
const livesEl = document.getElementById('lives');
const overlay = document.getElementById('overlay');
const overlayText = document.getElementById('overlay-text');
const playBtn = document.getElementById('play-btn');
const leaderboardEl = document.getElementById('leaderboard');

// 🔊 Tiny sounds made with WebAudio (no files): jingle for a present, sparkle for a star, thud for coal.
let audio = null;
let muted = false;
try { muted = localStorage.getItem('valk-giftcatch-muted') === '1'; } catch (err) { /* ignore */ }
const muteBtn = document.getElementById('mute-btn');
function paintMute() { muteBtn.textContent = muted ? '🔇' : '🔊'; muteBtn.setAttribute('aria-label', muted ? 'Sound off' : 'Sound on'); }
paintMute();
muteBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  muted = !muted; paintMute();
  try { localStorage.setItem('valk-giftcatch-muted', muted ? '1' : '0'); } catch (err) { /* ignore */ }
});
function tone(freq, start, dur, type = 'sine', vol = 0.12, slide = 0) {
  if (muted) return;
  if (!audio) { try { audio = new (window.AudioContext || window.webkitAudioContext)(); } catch (err) { return; } }
  const t0 = audio.currentTime + start;
  const o = audio.createOscillator(); const g = audio.createGain();
  o.type = type; o.frequency.setValueAtTime(freq, t0);
  if (slide) o.frequency.exponentialRampToValueAtTime(Math.max(30, freq + slide), t0 + dur);
  g.gain.setValueAtTime(vol, t0); g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  o.connect(g).connect(audio.destination); o.start(t0); o.stop(t0 + dur + 0.02);
}
const sfx = {
  gift() { tone(1318, 0, 0.12, 'triangle', 0.1); tone(1760, 0.05, 0.14, 'triangle', 0.08); },
  star() { [1047, 1319, 1568, 2093].forEach((f, i) => tone(f, i * 0.05, 0.16, 'sine', 0.09)); },
  coal() { tone(140, 0, 0.25, 'square', 0.12, -80); },
  over() { [523, 440, 349, 262].forEach((f, i) => tone(f, i * 0.13, 0.22, 'triangle', 0.1)); },
};

let W = 0; let H = 0; let dpr = 1;
function resize() {
  dpr = Math.min(2, window.devicePixelRatio || 1);
  W = window.innerWidth; H = window.innerHeight;
  canvas.width = W * dpr; canvas.height = H * dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}
window.addEventListener('resize', resize);
resize();

const GIFT_COLORS = [['#e63946', '#ffd166'], ['#2a9d8f', '#ffffff'], ['#457b9d', '#ffd166'], ['#9b5de5', '#f1faee'], ['#f77f00', '#ffffff']];
const flakes = Array.from({ length: 60 }, () => ({ x: Math.random(), y: Math.random(), r: 1 + Math.random() * 2.2, s: 0.02 + Math.random() * 0.05 }));
let state = 'menu';
let score = 0; let lives = 3; let combo = 0; let t = 0;
let sledX = 0.5; let targetX = 0.5;
let items = []; let pops = [];
let spawnIn = 0;
const keys = { left: false, right: false };

function sledW() { return Math.max(80, Math.min(140, W * 0.22)); }
function sledY() { return H - Math.max(70, H * 0.12); }

function reset() {
  score = 0; lives = 3; combo = 0; t = 0; items = []; pops = []; spawnIn = 0.6;
  sledX = 0.5; targetX = 0.5;
  hud();
}
function hud() {
  scoreEl.textContent = String(score);
  livesEl.textContent = state === 'playing' ? '❤️'.repeat(lives) + '🖤'.repeat(3 - lives) : '';
  comboEl.textContent = combo >= 5 ? `🔥 ${combo} in a row!` : '';
}
function start() {
  reset();
  state = 'playing';
  overlay.classList.add('hidden');
  hud();
}
function gameOver() {
  state = 'over';
  overlayText.innerHTML = '';
  overlayText.append(`You caught ${score} point${score === 1 ? '' : 's'} of presents! 🎁`);
  playBtn.textContent = 'Play again';
  overlay.classList.remove('hidden');
  hud();
  sfx.over();
  if (score > 0) send({ type: 'arcade-submit-score', score });
}

function spawn() {
  const level = Math.min(1, t / 90); // gets harder over 90 seconds
  const r = Math.random();
  const kind = r < 0.2 + level * 0.15 ? 'coal' : r < 0.28 + level * 0.15 ? 'star' : 'gift';
  const size = kind === 'star' ? 30 : kind === 'coal' ? 30 : 34 + Math.random() * 10;
  items.push({
    kind, size,
    x: 0.06 + Math.random() * 0.88,
    y: -40,
    vy: (140 + level * 220 + Math.random() * 60) * (kind === 'star' ? 1.15 : 1),
    spin: (Math.random() - 0.5) * 2, rot: 0,
    colors: GIFT_COLORS[Math.floor(Math.random() * GIFT_COLORS.length)],
  });
  spawnIn = Math.max(0.28, 0.9 - level * 0.55) * (0.7 + Math.random() * 0.6);
}

function update(dt) {
  for (const f of flakes) { f.y += f.s * dt; f.x += Math.sin((t + f.r) * 0.8) * 0.0004; if (f.y > 1) { f.y = 0; f.x = Math.random(); } }
  if (state !== 'playing') return;
  t += dt;
  if (keys.left) targetX -= dt * 1.1;
  if (keys.right) targetX += dt * 1.1;
  const half = sledW() / 2 / W;
  targetX = Math.max(half, Math.min(1 - half, targetX));
  sledX += (targetX - sledX) * Math.min(1, dt * 18);
  spawnIn -= dt;
  if (spawnIn <= 0) spawn();
  const sy = sledY(); const sw = sledW(); const sx = sledX * W;
  for (const it of items) {
    it.y += it.vy * dt; it.rot += it.spin * dt;
    const ix = it.x * W;
    if (!it.done && it.y + it.size / 2 >= sy && it.y - it.size / 2 <= sy + 18 && Math.abs(ix - sx) < sw / 2 + it.size * 0.3) {
      it.done = true;
      if (it.kind === 'coal') {
        lives -= 1; combo = 0; if (lives > 0) sfx.coal();
        pops.push({ x: ix, y: sy, text: '💥 coal!', color: '#ff6b6b', life: 1 });
        if (navigator.vibrate) navigator.vibrate(80);
        if (lives <= 0) { hud(); gameOver(); return; }
      } else {
        combo += 1;
        const pts = (it.kind === 'star' ? 5 : 1) + (combo >= 10 ? 1 : 0);
        score += pts;
        if (it.kind === 'star') sfx.star(); else sfx.gift();
        pops.push({ x: ix, y: sy, text: `+${pts}`, color: it.kind === 'star' ? '#ffd166' : '#ffffff', life: 1 });
      }
      hud();
    } else if (!it.done && it.y - it.size > H) {
      it.done = true;
      if (it.kind !== 'coal') { combo = 0; hud(); }
    }
  }
  items = items.filter((it) => !it.done);
  for (const p of pops) { p.life -= dt * 1.4; p.y -= dt * 60; }
  pops = pops.filter((p) => p.life > 0);
}

function drawGift(it) {
  const s = it.size; const [box, ribbon] = it.colors;
  ctx.fillStyle = box; ctx.fillRect(-s / 2, -s / 2 + 4, s, s - 4);
  ctx.fillStyle = 'rgba(0,0,0,0.18)'; ctx.fillRect(-s / 2, -s / 2 + 4, s, 7);
  ctx.fillStyle = ribbon; ctx.fillRect(-4, -s / 2 + 4, 8, s - 4); ctx.fillRect(-s / 2, -2, s, 7);
  ctx.beginPath(); ctx.ellipse(-7, -s / 2 + 2, 7, 5, -0.5, 0, Math.PI * 2); ctx.ellipse(7, -s / 2 + 2, 7, 5, 0.5, 0, Math.PI * 2); ctx.fill();
}
function drawStar(it) {
  const R = it.size / 2; const r = R * 0.45;
  ctx.beginPath();
  for (let i = 0; i < 10; i++) { const a = -Math.PI / 2 + i * Math.PI / 5; const rr = i % 2 ? r : R; ctx.lineTo(Math.cos(a) * rr, Math.sin(a) * rr); }
  ctx.closePath(); ctx.fillStyle = '#ffd166'; ctx.shadowColor = '#ffd166'; ctx.shadowBlur = 16; ctx.fill(); ctx.shadowBlur = 0;
}
function drawCoal(it) {
  const s = it.size / 2;
  ctx.beginPath();
  for (let i = 0; i < 8; i++) { const a = i * Math.PI / 4; const rr = s * (0.8 + ((i * 37) % 5) / 20); ctx.lineTo(Math.cos(a) * rr, Math.sin(a) * rr); }
  ctx.closePath(); ctx.fillStyle = '#1b1b1f'; ctx.fill(); ctx.strokeStyle = '#ff5a3c'; ctx.lineWidth = 2; ctx.stroke();
  ctx.fillStyle = 'rgba(255,255,255,0.25)'; ctx.beginPath(); ctx.arc(-s * 0.3, -s * 0.3, s * 0.18, 0, Math.PI * 2); ctx.fill();
}
function drawSled() {
  const sw = sledW(); const x = sledX * W; const y = sledY();
  ctx.save(); ctx.translate(x, y);
  // runners
  ctx.strokeStyle = '#ffd166'; ctx.lineWidth = 5; ctx.lineCap = 'round';
  ctx.beginPath(); ctx.moveTo(-sw / 2, 26); ctx.lineTo(sw / 2 - 6, 26); ctx.quadraticCurveTo(sw / 2 + 14, 26, sw / 2 + 10, 8); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(-sw / 3, 26); ctx.lineTo(-sw / 3, 16); ctx.moveTo(sw / 3, 26); ctx.lineTo(sw / 3, 16); ctx.stroke();
  // body
  const g = ctx.createLinearGradient(0, 0, 0, 18); g.addColorStop(0, '#e63946'); g.addColorStop(1, '#9d0208');
  ctx.fillStyle = g;
  ctx.beginPath(); ctx.moveTo(-sw / 2, 0); ctx.lineTo(sw / 2, 0); ctx.lineTo(sw / 2 - 8, 18); ctx.lineTo(-sw / 2 + 4, 18); ctx.closePath(); ctx.fill();
  ctx.fillStyle = '#ffd166'; ctx.fillRect(-sw / 2, -3, sw, 4);
  ctx.restore();
}
function draw() {
  const g = ctx.createLinearGradient(0, 0, 0, H); g.addColorStop(0, '#0a1428'); g.addColorStop(1, '#1f3d63');
  ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
  // snowy ground
  ctx.fillStyle = '#e8f1ff'; ctx.beginPath(); ctx.moveTo(0, H);
  for (let x = 0; x <= W; x += 20) ctx.lineTo(x, sledY() + 34 + Math.sin(x * 0.02) * 6);
  ctx.lineTo(W, H); ctx.closePath(); ctx.fill();
  ctx.fillStyle = '#fff';
  for (const f of flakes) { ctx.globalAlpha = 0.5; ctx.beginPath(); ctx.arc(f.x * W, f.y * H, f.r, 0, Math.PI * 2); ctx.fill(); }
  ctx.globalAlpha = 1;
  for (const it of items) {
    ctx.save(); ctx.translate(it.x * W, it.y); ctx.rotate(it.rot * 0.4);
    if (it.kind === 'gift') drawGift(it); else if (it.kind === 'star') drawStar(it); else drawCoal(it);
    ctx.restore();
  }
  drawSled();
  ctx.textAlign = 'center'; ctx.font = 'bold 20px sans-serif';
  for (const p of pops) { ctx.globalAlpha = Math.max(0, p.life); ctx.fillStyle = p.color; ctx.fillText(p.text, p.x, p.y); }
  ctx.globalAlpha = 1;
}
let last = performance.now();
function frame(now) {
  const dt = Math.min(0.05, (now - last) / 1000); last = now;
  update(dt); draw();
  requestAnimationFrame(frame);
}

function pointerTo(e) { if (state === 'playing') targetX = e.clientX / W; }
canvas.addEventListener('pointerdown', pointerTo);
canvas.addEventListener('pointermove', (e) => { if (e.pointerType !== 'mouse' || e.buttons || state === 'playing') pointerTo(e); });
window.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowLeft' || e.key === 'a') keys.left = true;
  if (e.key === 'ArrowRight' || e.key === 'd') keys.right = true;
  if ((e.code === 'Space' || e.key === 'Enter') && state !== 'playing' && !overlay.classList.contains('hidden')) { e.preventDefault(); start(); }
});
window.addEventListener('keyup', (e) => {
  if (e.key === 'ArrowLeft' || e.key === 'a') keys.left = false;
  if (e.key === 'ArrowRight' || e.key === 'd') keys.right = false;
});
playBtn.addEventListener('click', start);
document.getElementById('invite-btn').addEventListener('click', (e) => {
  send({ type: 'game-invite', game: 'giftcatch', code: roomCode, name: myName });
  const b = e.currentTarget; b.disabled = true; b.textContent = '📣 Challenge sent!';
  setTimeout(() => { b.disabled = false; b.textContent = '📣 Challenge the chat room'; }, 30000);
});

// room leaderboard over the shared arcade protocol
let ws = null;
function send(m) { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m)); }
function renderLeaderboard(scores) {
  leaderboardEl.textContent = '';
  if (!scores.length) { const li = document.createElement('li'); li.className = 'muted'; li.textContent = 'No scores yet — be the first!'; leaderboardEl.appendChild(li); return; }
  for (const s of scores) {
    const li = document.createElement('li'); li.append(s.name);
    const m = document.createElement('span'); m.className = 'pts'; m.textContent = `${s.score} pts`;
    li.appendChild(m); leaderboardEl.appendChild(li);
  }
}
function connect() {
  if (!roomCode) { leaderboardEl.innerHTML = '<li class="muted">Open from a chat room to compete with friends.</li>'; return; }
  const sock = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}`);
  ws = sock;
  sock.addEventListener('open', () => sock.send(JSON.stringify({ type: 'arcade-join', code: roomCode, name: myName, game: 'giftcatch', accountToken: localStorage.getItem('valk-account-token') })));
  sock.addEventListener('message', (ev) => {
    let d; try { d = JSON.parse(ev.data); } catch { return; }
    if (d.type === 'arcade-leaderboard') renderLeaderboard(d.scores || []);
  });
  sock.addEventListener('close', () => { if (ws !== sock) return; ws = null; setTimeout(connect, 2000); });
}
window.addEventListener('beforeunload', () => send({ type: 'arcade-leave' }));
window.__gift = { start, get state() { return state; }, get score() { return score; }, get lives() { return lives; }, get items() { return items.length; }, moveTo(x) { targetX = x; }, get sledX() { return sledX; } };

reset();
requestAnimationFrame(frame);
connect();
