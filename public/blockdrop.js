// Block Drop — a falling-blocks puzzle. 10×20 well, 7 four-square shapes, a ghost piece shows
// where it will land, rows clear when full, and it speeds up every 10 lines.
const params = new URLSearchParams(location.search);
const roomCode = params.get('room');
const myName = (params.get('name') || 'Player').slice(0, 30);
const backLink = document.getElementById('back-link');
if (roomCode) backLink.href = `index.html?room=${encodeURIComponent(roomCode)}&name=${encodeURIComponent(myName)}`;

const W = 10, H = 20;
const canvas = document.getElementById('well');
const ctx = canvas.getContext('2d');
const nextCtx = document.getElementById('next').getContext('2d');
const $ = (id) => document.getElementById(id);
const COLORS = { I: '#5ee7ff', O: '#ffd84d', T: '#c084fc', S: '#4ade80', Z: '#fb7185', J: '#60a5fa', L: '#fb923c' };
const SHAPES = {
  I: [[0, 1], [1, 1], [2, 1], [3, 1]], O: [[1, 0], [2, 0], [1, 1], [2, 1]], T: [[1, 0], [0, 1], [1, 1], [2, 1]],
  S: [[1, 0], [2, 0], [0, 1], [1, 1]], Z: [[0, 0], [1, 0], [1, 1], [2, 1]], J: [[0, 0], [0, 1], [1, 1], [2, 1]], L: [[2, 0], [0, 1], [1, 1], [2, 1]],
};
const LINE_POINTS = [0, 100, 300, 500, 800];

let grid, piece, nextType, bag, score, lines, level, dropTimer, state = 'menu', lastTime = 0;
let best = 0;
try { best = +localStorage.getItem('valk-blockdrop-best') || 0; } catch { /* ignore */ }
$('best').textContent = best;

function newBag() { const b = Object.keys(SHAPES); for (let i = b.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [b[i], b[j]] = [b[j], b[i]]; } return b; }
function takeType() { if (!bag.length) bag = newBag(); return bag.pop(); }
function cellsOf(p) {
  // rotate the shape's cells around its 4×4 box (I) or 3×3 box (others); O doesn't turn
  const size = p.type === 'I' ? 4 : 3;
  return SHAPES[p.type].map(([x, y]) => {
    let rx = x, ry = y;
    if (p.type !== 'O') for (let i = 0; i < p.rot; i++) { const t = rx; rx = size - 1 - ry; ry = t; }
    return [p.x + rx, p.y + ry];
  });
}
function fits(p) { return cellsOf(p).every(([x, y]) => x >= 0 && x < W && y < H && (y < 0 || !grid[y][x])); }
function spawn() {
  piece = { type: nextType || takeType(), rot: 0, x: 3, y: -1 };
  nextType = takeType();
  drawNext();
  if (!fits(piece)) { piece.y = -2; if (!fits(piece)) gameOver(); }
}
function lock() {
  for (const [x, y] of cellsOf(piece)) { if (y < 0) { gameOver(); return; } grid[y][x] = piece.type; }
  let cleared = 0;
  for (let y = H - 1; y >= 0; y--) {
    if (grid[y].every(Boolean)) { grid.splice(y, 1); grid.unshift(Array(W).fill(null)); cleared++; y++; }
  }
  if (cleared) {
    lines += cleared;
    score += LINE_POINTS[cleared] * level;
    level = 1 + Math.floor(lines / 10);
    flash = { rows: cleared, t: 1 };
    blip(cleared);
  }
  updateHud();
  spawn();
}
let flash = null;
function move(dx) { const p = { ...piece, x: piece.x + dx }; if (fits(p)) piece = p; }
function rotate() {
  for (const kick of [0, -1, 1, -2, 2]) { const p = { ...piece, rot: (piece.rot + 1) % 4, x: piece.x + kick }; if (fits(p)) { piece = p; return; } }
}
function softDrop() { const p = { ...piece, y: piece.y + 1 }; if (fits(p)) { piece = p; score += 1; updateHud(); } else lock(); dropTimer = 0; }
function hardDrop() { let n = 0; while (fits({ ...piece, y: piece.y + 1 })) { piece.y++; n++; } score += n * 2; updateHud(); lock(); dropTimer = 0; }
function ghostY() { let p = { ...piece }; while (fits({ ...p, y: p.y + 1 })) p.y++; return p.y; }
function speedMs() { return Math.max(70, 800 - (level - 1) * 70); }

function updateHud() { $('score').textContent = score; $('lines').textContent = lines; $('level').textContent = level; }
function drawCell(c, x, y, size, color, alpha = 1) {
  c.globalAlpha = alpha;
  c.fillStyle = color;
  c.fillRect(x * size + 1, y * size + 1, size - 2, size - 2);
  c.fillStyle = 'rgba(255,255,255,0.25)';
  c.fillRect(x * size + 1, y * size + 1, size - 2, 4);
  c.globalAlpha = 1;
}
function draw() {
  const s = canvas.width / W;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.strokeStyle = 'rgba(255,255,255,0.04)';
  for (let x = 1; x < W; x++) { ctx.beginPath(); ctx.moveTo(x * s, 0); ctx.lineTo(x * s, canvas.height); ctx.stroke(); }
  for (let y = 1; y < H; y++) { ctx.beginPath(); ctx.moveTo(0, y * s); ctx.lineTo(canvas.width, y * s); ctx.stroke(); }
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (grid[y][x]) drawCell(ctx, x, y, s, COLORS[grid[y][x]]);
  if (piece && state === 'playing') {
    const gy = ghostY() - piece.y;
    for (const [x, y] of cellsOf(piece)) if (y + gy >= 0) drawCell(ctx, x, y + gy, s, COLORS[piece.type], 0.22);
    for (const [x, y] of cellsOf(piece)) if (y >= 0) drawCell(ctx, x, y, s, COLORS[piece.type]);
  }
  if (flash && flash.t > 0) { ctx.fillStyle = `rgba(255,255,255,${flash.t * 0.25})`; ctx.fillRect(0, 0, canvas.width, canvas.height); }
}
function drawNext() {
  nextCtx.clearRect(0, 0, 100, 80);
  const p = { type: nextType, rot: 0, x: 0, y: 0 };
  const cells = cellsOf(p);
  const minX = Math.min(...cells.map((c) => c[0])), maxX = Math.max(...cells.map((c) => c[0]));
  const minY = Math.min(...cells.map((c) => c[1])), maxY = Math.max(...cells.map((c) => c[1]));
  const size = 20; const ox = (100 - (maxX - minX + 1) * size) / 2 / size - minX; const oy = (80 - (maxY - minY + 1) * size) / 2 / size - minY;
  for (const [x, y] of cells) drawCell(nextCtx, x + ox, y + oy, size, COLORS[nextType]);
}

let audio = null;
function blip(n) {
  try {
    audio = audio || new (window.AudioContext || window.webkitAudioContext)();
    for (let i = 0; i < n; i++) {
      const o = audio.createOscillator(); const g = audio.createGain();
      o.frequency.value = 440 * Math.pow(2, (i * 4) / 12);
      g.gain.setValueAtTime(0.12, audio.currentTime + i * 0.06); g.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + i * 0.06 + 0.2);
      o.connect(g); g.connect(audio.destination); o.start(audio.currentTime + i * 0.06); o.stop(audio.currentTime + i * 0.06 + 0.22);
    }
  } catch { /* no sound */ }
}

function start() {
  grid = Array.from({ length: H }, () => Array(W).fill(null));
  bag = []; nextType = null; score = 0; lines = 0; level = 1; dropTimer = 0;
  updateHud();
  spawn();
  state = 'playing';
  $('overlay').classList.add('hidden');
  $('pause-btn').textContent = '⏸ Pause';
}
function gameOver() {
  state = 'over';
  if (score > best) { best = score; try { localStorage.setItem('valk-blockdrop-best', String(best)); } catch { /* ignore */ } $('best').textContent = best; }
  if (score > 0) send({ type: 'arcade-submit-score', score: Math.min(100000, score) });
  $('overlay').classList.remove('hidden');
  $('overlay').querySelector('h1').textContent = score >= best && score > 0 ? `🎉 New best: ${score}!` : `Game over — ${score}`;
  $('overlay-text').textContent = `${lines} line${lines === 1 ? '' : 's'} cleared. Your best: ${best}.`;
  $('play-btn').textContent = 'Play again';
}
function togglePause() {
  if (state === 'playing') { state = 'paused'; $('pause-btn').textContent = '▶ Resume'; }
  else if (state === 'paused') { state = 'playing'; $('pause-btn').textContent = '⏸ Pause'; lastTime = performance.now(); }
}

function frame(now) {
  const dt = now - lastTime; lastTime = now;
  if (state === 'playing') {
    dropTimer += dt;
    if (dropTimer >= speedMs()) { dropTimer = 0; const p = { ...piece, y: piece.y + 1 }; if (fits(p)) piece = p; else lock(); }
  }
  if (flash) { flash.t -= dt / 300; if (flash.t <= 0) flash = null; }
  if (grid) draw();
  requestAnimationFrame(frame);
}

const ACTIONS = { left: () => move(-1), right: () => move(1), rotate, down: softDrop, drop: hardDrop };
document.addEventListener('keydown', (e) => {
  if (e.key === 'p' || e.key === 'P' || e.key === 'Escape') { togglePause(); return; }
  if (state !== 'playing') { if ((e.key === 'Enter' || e.code === 'Space') && state !== 'paused') { e.preventDefault(); start(); } return; }
  const map = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'rotate', ArrowDown: 'down', ' ': 'drop', x: 'rotate', X: 'rotate' };
  const act = map[e.key];
  if (act) { e.preventDefault(); ACTIONS[act](); }
});
// touch buttons (hold left/right/down to repeat)
for (const b of document.querySelectorAll('#touch button')) {
  let rep = null;
  const act = b.dataset.act;
  b.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    if (state !== 'playing') return;
    ACTIONS[act]();
    if (act === 'left' || act === 'right' || act === 'down') { clearInterval(rep); rep = setInterval(() => { if (state === 'playing') ACTIONS[act](); }, 110); }
  });
  for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) b.addEventListener(ev, () => clearInterval(rep));
}
// swipes on the well: tap = rotate, swipe left/right = move, swipe down = drop
let touchStart = null;
canvas.addEventListener('touchstart', (e) => { const t = e.touches[0]; touchStart = { x: t.clientX, y: t.clientY, at: Date.now() }; }, { passive: true });
canvas.addEventListener('touchend', (e) => {
  if (!touchStart || state !== 'playing') return;
  const t = e.changedTouches[0]; const dx = t.clientX - touchStart.x; const dy = t.clientY - touchStart.y;
  if (Math.abs(dx) < 12 && Math.abs(dy) < 12) rotate();
  else if (Math.abs(dx) > Math.abs(dy)) { const steps = Math.max(1, Math.round(Math.abs(dx) / 28)); for (let i = 0; i < steps; i++) move(Math.sign(dx)); }
  else if (dy > 40) hardDrop();
  touchStart = null;
});
$('play-btn').addEventListener('click', start);
$('pause-btn').addEventListener('click', togglePause);
document.addEventListener('visibilitychange', () => { if (document.hidden && state === 'playing') togglePause(); });

// room leaderboard over the shared arcade protocol
let ws = null;
function send(m) { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m)); }
function renderLeaderboard(scores) {
  const el = $('leaderboard'); el.textContent = '';
  if (!scores.length) { const li = document.createElement('li'); li.className = 'muted'; li.textContent = 'No scores yet — be the first!'; el.appendChild(li); return; }
  for (const s of scores) { const li = document.createElement('li'); li.append(s.name); const m = document.createElement('span'); m.className = 'pts'; m.textContent = s.score; li.appendChild(m); el.appendChild(li); }
}
function connect() {
  if (!roomCode) { $('leaderboard').innerHTML = '<li class="muted">Open from a chat room to compete with friends.</li>'; return; }
  const sock = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}`);
  ws = sock;
  sock.addEventListener('open', () => sock.send(JSON.stringify({ type: 'arcade-join', code: roomCode, name: myName, game: 'blockdrop', accountToken: localStorage.getItem('valk-account-token') })));
  sock.addEventListener('message', (ev) => { let d; try { d = JSON.parse(ev.data); } catch { return; } if (d.type === 'arcade-leaderboard') renderLeaderboard(d.scores || []); });
  sock.addEventListener('close', () => { if (ws !== sock) return; ws = null; setTimeout(connect, 2000); });
}
window.addEventListener('beforeunload', () => send({ type: 'arcade-leave' }));
window.__blockdrop = { start, act: (a) => ACTIONS[a](), get state() { return state; }, get score() { return score; }, get lines() { return lines; },
  forcePiece(type) { piece = { type, rot: 0, x: 3, y: -1 }; },
  get piece() { return piece && { ...piece }; },
  fillTestRows(n) { for (let y = H - n; y < H; y++) for (let x = 0; x < W; x++) grid[y][x] = x === 0 ? null : 'Z'; } };
grid = Array.from({ length: H }, () => Array(W).fill(null));
requestAnimationFrame((t) => { lastTime = t; frame(t); });
connect();
