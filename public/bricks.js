// Brick Blaster — bounce the ball off your paddle to break every brick. Some bricks take 2–3 hits,
// and broken bricks sometimes drop a power-up: wider paddle, multi-ball, slow ball or extra life.
const params = new URLSearchParams(location.search);
const roomCode = params.get('room');
const myName = (params.get('name') || 'Player').slice(0, 30);
const backLink = document.getElementById('back-link');
if (roomCode) backLink.href = `index.html?room=${encodeURIComponent(roomCode)}&name=${encodeURIComponent(myName)}`;
const $ = (id) => document.getElementById(id);
const canvas = $('game');
const ctx = canvas.getContext('2d');
const DPR = Math.min(2, window.devicePixelRatio || 1);
let Wd = 0, Ht = 0;
function resize() { Wd = window.innerWidth; Ht = window.innerHeight; canvas.width = Wd * DPR; canvas.height = Ht * DPR; ctx.setTransform(DPR, 0, 0, DPR, 0, 0); layoutBricks(); }
const COLS = 10;
const HUES = [340, 20, 45, 140, 195, 265];
const POWERS = [['wide', '↔️', '#5ee7ff'], ['multi', '⚪', '#ffffff'], ['slow', '🐢', '#4ade80'], ['life', '❤️', '#fb7185']];

let bricks = [], balls = [], drops = [], paddle, score = 0, lives = 3, level = 1, state = 'menu', wideUntil = 0, slowUntil = 0, launched = false;
let best = 0; try { best = +localStorage.getItem('valk-bricks-best') || 0; } catch { /* ignore */ }

function brickArea() { const top = 70, side = Math.max(8, Wd * 0.04); const bw = (Wd - side * 2) / COLS; return { top, side, bw, bh: Math.max(16, Math.min(26, bw * 0.42)) }; }
function buildLevel(n) {
  bricks = [];
  const rows = Math.min(4 + n, 9);
  const pattern = n % 4;
  for (let r = 0; r < rows; r++) for (let c = 0; c < COLS; c++) {
    if (pattern === 1 && (r + c) % 2) continue;            // checkerboard
    if (pattern === 2 && Math.abs(c - 4.5) < r * 0.6 - 1) continue; // V shape
    if (pattern === 3 && (c === 0 || c === COLS - 1) && r % 2) continue;
    const hp = n >= 3 && r < 2 ? 3 : n >= 2 && r < 3 ? 2 : 1;
    bricks.push({ r, c, hp, max: hp, alive: true });
  }
  layoutBricks();
}
function layoutBricks() {
  if (!bricks.length) return;
  const a = brickArea();
  for (const b of bricks) { b.x = a.side + b.c * a.bw + 2; b.y = a.top + b.r * (a.bh + 4); b.w = a.bw - 4; b.h = a.bh; }
}
function paddleW() { return Math.max(70, Math.min(150, Wd * 0.2)) * (Date.now() < wideUntil ? 1.6 : 1); }
function newBall(stuck = true) { return { x: paddle.x, y: Ht - 60, vx: 0, vy: 0, r: 7, stuck }; }
function speed() { return Math.min(Ht * 0.95, 380 + level * 40) * (Date.now() < slowUntil ? 0.65 : 1); }
function launch() { for (const b of balls) if (b.stuck) { b.stuck = false; const a = -Math.PI / 2 + (Math.random() - 0.5) * 0.6; b.vx = Math.cos(a) * speed(); b.vy = Math.sin(a) * speed(); } launched = true; }
function updateHud() { $('score').textContent = score; $('level').textContent = `Level ${level}`; $('lives').textContent = '❤️'.repeat(Math.max(0, lives)); }

function start() {
  score = 0; lives = 3; level = 1; drops = [];
  paddle = { x: Wd / 2, y: Ht - 42 };
  buildLevel(level);
  balls = [newBall()];
  launched = false;
  state = 'playing';
  $('overlay').classList.add('hidden');
  updateHud();
}
function nextLevel() {
  level++; buildLevel(level); balls = [newBall()]; drops = []; launched = false; updateHud();
}
function loseLife() {
  lives--; updateHud();
  if (lives <= 0) { gameOver(); return; }
  balls = [newBall()]; launched = false;
}
function gameOver() {
  state = 'over';
  if (score > best) { best = score; try { localStorage.setItem('valk-bricks-best', String(best)); } catch { /* ignore */ } }
  if (score > 0) send({ type: 'arcade-submit-score', score: Math.min(100000, score) });
  $('overlay').classList.remove('hidden');
  $('overlay').querySelector('h1').textContent = score >= best && score > 0 ? `🎉 New best: ${score}!` : `Game over — ${score}`;
  $('overlay-text').textContent = `You reached level ${level}. Your best: ${best}.`;
  $('play-btn').textContent = 'Play again';
}

let audio = null;
function beep(f) { try { audio = audio || new (window.AudioContext || window.webkitAudioContext)(); const o = audio.createOscillator(); const g = audio.createGain(); o.type = 'square'; o.frequency.value = f; g.gain.setValueAtTime(0.05, audio.currentTime); g.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + 0.08); o.connect(g); g.connect(audio.destination); o.start(); o.stop(audio.currentTime + 0.09); } catch { /* no sound */ } }

function step(dt) {
  const pw = paddleW();
  paddle.x = Math.max(pw / 2, Math.min(Wd - pw / 2, paddle.x));
  for (const b of balls) {
    if (b.stuck) { b.x = paddle.x; b.y = paddle.y - 14; continue; }
    // keep the speed in line with slow-ball on/off
    const sp = Math.hypot(b.vx, b.vy) || 1; const want = speed(); b.vx *= want / sp; b.vy *= want / sp;
    b.x += b.vx * dt; b.y += b.vy * dt;
    if (b.x < b.r) { b.x = b.r; b.vx = Math.abs(b.vx); }
    if (b.x > Wd - b.r) { b.x = Wd - b.r; b.vx = -Math.abs(b.vx); }
    if (b.y < 50 + b.r) { b.y = 50 + b.r; b.vy = Math.abs(b.vy); }
    // paddle: bounce angle depends on where it hits
    if (b.vy > 0 && b.y + b.r >= paddle.y - 6 && b.y < paddle.y + 8 && Math.abs(b.x - paddle.x) < pw / 2 + b.r) {
      const hit = (b.x - paddle.x) / (pw / 2);
      const a = -Math.PI / 2 + hit * 1.05;
      const s = Math.hypot(b.vx, b.vy);
      b.vx = Math.cos(a) * s; b.vy = Math.sin(a) * s; b.y = paddle.y - 7 - b.r;
      beep(330);
    }
    // bricks
    for (const k of bricks) {
      if (!k.alive) continue;
      const nx = Math.max(k.x, Math.min(b.x, k.x + k.w)); const ny = Math.max(k.y, Math.min(b.y, k.y + k.h));
      if ((b.x - nx) ** 2 + (b.y - ny) ** 2 > b.r * b.r) continue;
      const overlapX = Math.min(b.x + b.r - k.x, k.x + k.w - (b.x - b.r));
      const overlapY = Math.min(b.y + b.r - k.y, k.y + k.h - (b.y - b.r));
      if (overlapX < overlapY) b.vx = -b.vx; else b.vy = -b.vy;
      k.hp--;
      score += 10 * level;
      beep(520 + k.r * 40);
      if (k.hp <= 0) {
        k.alive = false; score += 20;
        if (Math.random() < 0.14) { const [kind, icon, color] = POWERS[Math.floor(Math.random() * POWERS.length)]; drops.push({ x: k.x + k.w / 2, y: k.y + k.h / 2, kind, icon, color }); }
      }
      updateHud();
      break;
    }
  }
  balls = balls.filter((b) => b.y < Ht + 20);
  if (!balls.length) loseLife();
  for (const d of drops) {
    d.y += 160 * dt;
    if (d.y > paddle.y - 10 && d.y < paddle.y + 12 && Math.abs(d.x - paddle.x) < paddleW() / 2 + 10) {
      d.caught = true;
      if (d.kind === 'wide') wideUntil = Date.now() + 12000;
      if (d.kind === 'slow') slowUntil = Date.now() + 10000;
      if (d.kind === 'life') { lives = Math.min(5, lives + 1); updateHud(); }
      if (d.kind === 'multi') { const extra = []; for (const b of balls.slice(0, 2)) for (const s of [-1, 1]) { const a = Math.atan2(b.vy, b.vx) + s * 0.4; const sp = Math.hypot(b.vx, b.vy) || speed(); extra.push({ x: b.x, y: b.y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, r: b.r, stuck: false }); } balls.push(...extra); }
      beep(880);
    }
  }
  drops = drops.filter((d) => !d.caught && d.y < Ht + 20);
  if (state === 'playing' && bricks.every((k) => !k.alive)) { score += 100 * level; nextLevel(); }
}

function draw() {
  ctx.clearRect(0, 0, Wd, Ht);
  const g = ctx.createLinearGradient(0, 0, 0, Ht); g.addColorStop(0, '#14143a'); g.addColorStop(1, '#0a0a1a'); ctx.fillStyle = g; ctx.fillRect(0, 0, Wd, Ht);
  for (const k of bricks) {
    if (!k.alive) continue;
    const hue = HUES[k.r % HUES.length];
    ctx.fillStyle = `hsl(${hue}, 80%, ${45 + (k.hp / k.max) * 15}%)`;
    ctx.beginPath(); ctx.roundRect ? ctx.roundRect(k.x, k.y, k.w, k.h, 5) : ctx.rect(k.x, k.y, k.w, k.h); ctx.fill();
    ctx.fillStyle = 'rgba(255,255,255,0.25)'; ctx.fillRect(k.x + 3, k.y + 2, k.w - 6, 3);
    if (k.hp > 1) { ctx.fillStyle = 'rgba(0,0,0,0.35)'; ctx.font = 'bold 12px sans-serif'; ctx.textAlign = 'center'; ctx.fillText(String(k.hp), k.x + k.w / 2, k.y + k.h / 2 + 4); }
  }
  if (paddle) {
    const pw = paddleW();
    const pg = ctx.createLinearGradient(paddle.x - pw / 2, 0, paddle.x + pw / 2, 0); pg.addColorStop(0, '#5ee7ff'); pg.addColorStop(1, '#c084fc');
    ctx.fillStyle = pg; ctx.beginPath(); ctx.roundRect ? ctx.roundRect(paddle.x - pw / 2, paddle.y - 6, pw, 12, 6) : ctx.rect(paddle.x - pw / 2, paddle.y - 6, pw, 12); ctx.fill();
  }
  for (const b of balls) { ctx.fillStyle = '#fff'; ctx.shadowColor = '#fff'; ctx.shadowBlur = 10; ctx.beginPath(); ctx.arc(b.x, b.y, b.r, 0, Math.PI * 2); ctx.fill(); ctx.shadowBlur = 0; }
  for (const d of drops) { ctx.font = '22px sans-serif'; ctx.textAlign = 'center'; ctx.fillText(d.icon, d.x, d.y + 8); }
  if (state === 'playing' && !launched) { ctx.fillStyle = 'rgba(255,255,255,0.8)'; ctx.font = 'bold 16px sans-serif'; ctx.textAlign = 'center'; ctx.fillText('Tap or press Space to launch', Wd / 2, Ht * 0.62); }
}

let last = performance.now();
const keys = {};
function frame(now) {
  const dt = Math.min(0.033, (now - last) / 1000); last = now;
  if (state === 'playing') {
    if (keys.ArrowLeft) paddle.x -= 700 * dt;
    if (keys.ArrowRight) paddle.x += 700 * dt;
    // a few small sub-steps so a fast ball can't skip through a brick
    for (let i = 0; i < 3 && state === 'playing'; i++) step(dt / 3);
  }
  draw();
  requestAnimationFrame(frame);
}
function pointerX(e) { return e.touches ? e.touches[0].clientX : e.clientX; }
canvas.addEventListener('pointermove', (e) => { if (state === 'playing') paddle.x = e.clientX; });
canvas.addEventListener('pointerdown', (e) => { if (state === 'playing') { paddle.x = e.clientX; if (!launched) launch(); } });
canvas.addEventListener('touchmove', (e) => { if (state === 'playing') { paddle.x = pointerX(e); e.preventDefault(); } }, { passive: false });
document.addEventListener('keydown', (e) => {
  keys[e.key] = true;
  if (e.code === 'Space' || e.key === 'Enter') { e.preventDefault(); if (state === 'playing') { if (!launched) launch(); } else start(); }
});
document.addEventListener('keyup', (e) => { keys[e.key] = false; });
$('play-btn').addEventListener('click', start);
window.addEventListener('resize', resize);

// room leaderboard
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
  sock.addEventListener('open', () => sock.send(JSON.stringify({ type: 'arcade-join', code: roomCode, name: myName, game: 'bricks', accountToken: localStorage.getItem('valk-account-token') })));
  sock.addEventListener('message', (ev) => { let d; try { d = JSON.parse(ev.data); } catch { return; } if (d.type === 'arcade-leaderboard') renderLeaderboard(d.scores || []); });
  sock.addEventListener('close', () => { if (ws !== sock) return; ws = null; setTimeout(connect, 2000); });
}
window.addEventListener('beforeunload', () => send({ type: 'arcade-leave' }));
window.__bricks = { start, launch, get state() { return state; }, get score() { return score; }, get level() { return level; }, get bricksLeft() { return bricks.filter((k) => k.alive).length; },
  clearAll() { for (const k of bricks) k.alive = false; }, loseAll() { lives = 1; balls = []; } };
resize();
requestAnimationFrame((t) => { last = t; frame(t); });
connect();
