// Skyline Stack — tap to drop each sliding block onto the tower. The overhang is sliced off and
// falls away; the part that's left is the next block's size. Perfect drops keep it whole.
const params = new URLSearchParams(location.search);
const roomCode = params.get('room');
const myName = (params.get('name') || 'Player').slice(0, 30);
const backLink = document.getElementById('back-link');
if (roomCode) backLink.href = `index.html?room=${encodeURIComponent(roomCode)}&name=${encodeURIComponent(myName)}`;

const canvas = document.getElementById('scene');
const scoreEl = document.getElementById('score');
const comboEl = document.getElementById('combo');
const overlay = document.getElementById('overlay');
const overlayText = document.getElementById('overlay-text');
const playBtn = document.getElementById('play-btn');
const leaderboardEl = document.getElementById('leaderboard');
const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const BOX_H = 0.5;
const START = 3;
const PERFECT = 0.12;

const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
const scene = new THREE.Scene();
const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 100);
scene.add(new THREE.AmbientLight(0xffffff, 0.55));
const sun = new THREE.DirectionalLight(0xffffff, 0.75);
sun.position.set(6, 12, 4);
scene.add(sun);

function resize() {
  const w = window.innerWidth; const h = window.innerHeight;
  renderer.setSize(w, h, false);
  const view = w < 600 ? 7.5 : 6.5;
  const aspect = w / h;
  camera.left = -view * aspect; camera.right = view * aspect; camera.top = view; camera.bottom = -view;
  camera.updateProjectionMatrix();
}
window.addEventListener('resize', resize);
resize();

let stack = [];      // { mesh, x, z, w, d }
let falling = [];    // { mesh, vy, spin }
let moving = null;   // { mesh, axis, dir, w, d, x, z }
let level = 0;
let combo = 0;
let state = 'menu';  // menu | playing | over
let camY = 0;
let best = 0;
try { best = +localStorage.getItem('valk-stack-best') || 0; } catch { /* ignore */ }

function colorFor(i) { return new THREE.Color().setHSL(((i * 0.035) + 0.55) % 1, 0.65, 0.58); }
function bg(i) { const c = new THREE.Color().setHSL(((i * 0.035) + 0.55 + 0.5) % 1, 0.35, 0.16); scene.background = c; document.body.style.background = `#${c.getHexString()}`; }
function makeBox(w, d, i) {
  const m = new THREE.Mesh(new THREE.BoxGeometry(w, BOX_H, d), new THREE.MeshLambertMaterial({ color: colorFor(i) }));
  scene.add(m);
  return m;
}

let audio = null;
function blip(n, perfect) {
  try {
    audio = audio || new (window.AudioContext || window.webkitAudioContext)();
    const o = audio.createOscillator(); const g = audio.createGain();
    o.type = perfect ? 'triangle' : 'sine';
    o.frequency.value = 220 * Math.pow(2, (Math.min(n, 36) % 24) / 12) * (perfect ? 2 : 1);
    g.gain.setValueAtTime(0.18, audio.currentTime); g.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + 0.25);
    o.connect(g); g.connect(audio.destination); o.start(); o.stop(audio.currentTime + 0.26);
  } catch { /* no sound */ }
}

function reset() {
  for (const s of stack) scene.remove(s.mesh);
  for (const f of falling) scene.remove(f.mesh);
  if (moving) scene.remove(moving.mesh);
  stack = []; falling = []; moving = null; level = 0; combo = 0; camY = 0;
  const base = makeBox(START, START, 0);
  base.position.set(0, 0, 0);
  stack.push({ mesh: base, x: 0, z: 0, w: START, d: START });
  bg(0);
  scoreEl.textContent = '0';
  comboEl.textContent = '';
}

function spawnNext() {
  const top = stack[stack.length - 1];
  level++;
  const axis = level % 2 ? 'x' : 'z';
  const mesh = makeBox(top.w, top.d, level);
  const startOff = 5.5;
  moving = { mesh, axis, dir: 1, w: top.w, d: top.d, x: axis === 'x' ? -startOff : top.x, z: axis === 'z' ? -startOff : top.z, speed: Math.min(7.5, 3 + level * 0.12) };
  mesh.position.set(moving.x, level * BOX_H, moving.z);
  bg(level);
}

function drop() {
  if (state !== 'playing' || !moving) return;
  const top = stack[stack.length - 1];
  const m = moving;
  const axis = m.axis;
  const size = axis === 'x' ? m.w : m.d;
  let delta = axis === 'x' ? m.x - top.x : m.z - top.z;
  const overlap = size - Math.abs(delta);
  if (overlap <= 0) { gameOver(); return; }
  let perfect = false;
  if (Math.abs(delta) < PERFECT) { delta = 0; perfect = true; }
  scene.remove(m.mesh);
  let w = m.w; let d = m.d; let x = m.x; let z = m.z;
  if (perfect) {
    x = top.x; z = top.z;
    combo++;
    if (combo >= 3) { // a streak of perfects grows the block back a little
      if (axis === 'x') w = Math.min(START, w + 0.2); else d = Math.min(START, d + 0.2);
    }
  } else {
    combo = 0;
    const cut = size - overlap;
    if (axis === 'x') {
      w = overlap; x = top.x + delta / 2;
      const fx = x + (delta > 0 ? 1 : -1) * (overlap / 2 + cut / 2);
      addFalling(cut, m.d, fx, level * BOX_H, m.z, level);
    } else {
      d = overlap; z = top.z + delta / 2;
      const fz = z + (delta > 0 ? 1 : -1) * (overlap / 2 + cut / 2);
      addFalling(m.w, cut, m.x, level * BOX_H, fz, level);
    }
  }
  const mesh = makeBox(w, d, level);
  mesh.position.set(x, level * BOX_H, z);
  stack.push({ mesh, x, z, w, d });
  moving = null;
  scoreEl.textContent = String(level);
  comboEl.textContent = perfect ? (combo >= 3 ? `✨ Perfect ×${combo}! Block grows` : combo > 1 ? `Perfect ×${combo}!` : 'Perfect!') : '';
  blip(level, perfect);
  if (navigator.vibrate && perfect) navigator.vibrate(15);
  spawnNext();
}

function addFalling(w, d, x, y, z, i) {
  const mesh = makeBox(w, d, i);
  mesh.position.set(x, y, z);
  falling.push({ mesh, vy: 0, spin: (Math.random() - 0.5) * 3 });
}

function gameOver() {
  state = 'over';
  if (moving) { falling.push({ mesh: moving.mesh, vy: 0, spin: 2 }); moving = null; }
  const score = stack.length - 1;
  const newBest = score > best;
  if (newBest) { best = score; try { localStorage.setItem('valk-stack-best', String(best)); } catch { /* ignore */ } }
  if (score > 0) send({ type: 'arcade-submit-score', score });
  setTimeout(() => {
    overlay.classList.remove('hidden');
    overlay.querySelector('h1').textContent = newBest ? `🎉 New best: ${score}!` : `🏙️ Tower of ${score}`;
    overlayText.textContent = `Your best: ${best}. Tap Play to build again!`;
    playBtn.textContent = 'Play again';
  }, 700);
}

function start() {
  overlay.classList.add('hidden');
  reset();
  state = 'playing';
  spawnNext();
}

let last = performance.now();
function frame(now) {
  const dt = Math.min(0.05, (now - last) / 1000);
  last = now;
  if (moving && state === 'playing') {
    const key = moving.axis;
    moving[key] += moving.dir * moving.speed * dt;
    if (moving[key] > 5.5) { moving[key] = 5.5; moving.dir = -1; }
    if (moving[key] < -5.5) { moving[key] = -5.5; moving.dir = 1; }
    moving.mesh.position.set(moving.x, level * BOX_H, moving.z);
  }
  for (const f of falling) {
    f.vy -= 18 * dt;
    f.mesh.position.y += f.vy * dt;
    if (!reduceMotion) { f.mesh.rotation.x += f.spin * dt; f.mesh.rotation.z += f.spin * 0.6 * dt; }
  }
  falling = falling.filter((f) => { if (f.mesh.position.y < camY - 30) { scene.remove(f.mesh); return false; } return true; });
  const targetY = Math.max(0, (stack.length - 1) * BOX_H - 1.5);
  camY += (targetY - camY) * Math.min(1, dt * 4);
  camera.position.set(8, 8 + camY, 8);
  camera.lookAt(0, camY, 0);
  renderer.render(scene, camera);
  requestAnimationFrame(frame);
}

function onTap(e) {
  if (e.target.closest && (e.target.closest('button') || e.target.closest('a'))) return;
  if (state === 'playing') { e.preventDefault(); drop(); }
}
window.addEventListener('pointerdown', onTap);
window.addEventListener('keydown', (e) => {
  if (e.code !== 'Space' && e.key !== 'Enter') return;
  e.preventDefault();
  if (state === 'playing') drop(); else if (!overlay.classList.contains('hidden')) start();
});
playBtn.addEventListener('click', start);
document.getElementById('invite-btn').addEventListener('click', (e) => {
  send({ type: 'game-invite', game: 'stack', code: roomCode, name: myName });
  const b = e.currentTarget; b.disabled = true; b.textContent = '📣 Challenge sent!';
  setTimeout(() => { b.disabled = false; b.textContent = '📣 Challenge the chat room'; }, 30000);
});

// room leaderboard over the shared arcade protocol
let ws = null;
function send(m) { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m)); }
function renderLeaderboard(scores) {
  leaderboardEl.textContent = '';
  if (!scores.length) { const li = document.createElement('li'); li.className = 'muted'; li.textContent = 'No towers yet — be the first!'; leaderboardEl.appendChild(li); return; }
  for (const s of scores) {
    const li = document.createElement('li'); li.append(s.name);
    const m = document.createElement('span'); m.className = 'pts'; m.textContent = `${s.score} floors`;
    li.appendChild(m); leaderboardEl.appendChild(li);
  }
}
function connect() {
  if (!roomCode) { leaderboardEl.innerHTML = '<li class="muted">Open from a chat room to compete with friends.</li>'; return; }
  const sock = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}`);
  ws = sock;
  sock.addEventListener('open', () => sock.send(JSON.stringify({ type: 'arcade-join', code: roomCode, name: myName, game: 'stack', accountToken: localStorage.getItem('valk-account-token') })));
  sock.addEventListener('message', (ev) => {
    let d; try { d = JSON.parse(ev.data); } catch { return; }
    if (d.type === 'arcade-leaderboard') renderLeaderboard(d.scores || []);
  });
  sock.addEventListener('close', () => { if (ws !== sock) return; ws = null; setTimeout(connect, 2000); });
}
window.addEventListener('beforeunload', () => send({ type: 'arcade-leave' }));
window.__stack = { drop, start, get state() { return state; }, get moving() { return moving; }, get top() { return stack[stack.length - 1]; }, get level() { return level; } };

reset();
requestAnimationFrame(frame);
connect();
