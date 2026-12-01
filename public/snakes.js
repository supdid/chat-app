// Snakes & Ladders — the server rolls and moves; this page draws the board and animates tokens.
const params = new URLSearchParams(location.search);
const roomCode = params.get('room');
const myName = (params.get('name') || 'Player').slice(0, 30);
const backLink = document.getElementById('back-link');
if (roomCode) backLink.href = `index.html?room=${encodeURIComponent(roomCode)}&name=${encodeURIComponent(myName)}`;

const SVG = 'http://www.w3.org/2000/svg';
const board = document.getElementById('board');
const statusEl = document.getElementById('status');
const playersEl = document.getElementById('players');
const rollBtn = document.getElementById('roll-btn');
const startBtn = document.getElementById('start-btn');
const lobbyEl = document.getElementById('lobby');
const dieEl = document.getElementById('die');
const leaderboardEl = document.getElementById('leaderboard');
const DIE_FACES = ['⚀', '⚁', '⚂', '⚃', '⚄', '⚅'];
const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

let ws = null;
let myId = null;
let jumps = {};
let state = null;
let timerTick = null;
const shown = new Map(); // player id -> square currently drawn (animated toward the real one)
let animating = false;
const tokenEls = new Map();

function send(m) { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m)); }
function el(tag, attrs = {}, parent = board) { const e = document.createElementNS(SVG, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); if (parent) parent.appendChild(e); return e; }
// square 1 is bottom-left; rows snake back and forth. Square 0 = the start zone under the board.
function xy(n) {
  if (n <= 0) return [0.5, 10.45];
  const row = Math.floor((n - 1) / 10);
  const i = (n - 1) % 10;
  const col = row % 2 === 0 ? i : 9 - i;
  return [col + 0.5, 9 - row + 0.5];
}

function drawBoard() {
  board.textContent = '';
  for (let n = 1; n <= 100; n++) {
    const [x, y] = xy(n);
    el('rect', { class: (Math.floor((n - 1) / 10) + n) % 2 ? 'sq-a' : 'sq-b', x: x - 0.5, y: y - 0.5, width: 1, height: 1 });
    const t = el('text', { class: 'num' + (jumps[n] ? ' hot' : ''), x: x - 0.44, y: y - 0.26 });
    t.textContent = n;
  }
  el('rect', { class: 'start-zone', x: 0, y: 10.05, width: 10, height: 0.8, rx: 0.15 });
  const st = el('text', { class: 'start-label', x: 9.9, y: 10.55, 'text-anchor': 'end' });
  st.textContent = 'START →  🏁 100';
  const snakeColors = ['#2f9e44', '#e8590c', '#7048e8', '#c2255c', '#1c7ed6', '#2b8a3e', '#f08c00', '#862e9c'];
  let si = 0;
  for (const [fromS, toS] of Object.entries(jumps)) {
    const from = Number(fromS); const to = Number(toS);
    const [x1, y1] = xy(from); const [x2, y2] = xy(to);
    if (to > from) {
      // ladder: two rails with rungs
      const dx = x2 - x1; const dy = y2 - y1; const len = Math.hypot(dx, dy);
      const nx = -dy / len * 0.16; const ny = dx / len * 0.16;
      el('line', { class: 'rail', x1: x1 + nx, y1: y1 + ny, x2: x2 + nx, y2: y2 + ny });
      el('line', { class: 'rail', x1: x1 - nx, y1: y1 - ny, x2: x2 - nx, y2: y2 - ny });
      const rungs = Math.max(2, Math.round(len / 0.38));
      for (let k = 1; k < rungs; k++) {
        const t = k / rungs;
        el('line', { class: 'rung', x1: x1 + dx * t + nx, y1: y1 + dy * t + ny, x2: x1 + dx * t - nx, y2: y1 + dy * t - ny });
      }
    } else {
      // snake: a wiggly curve from head (from) to tail (to)
      const color = snakeColors[si++ % snakeColors.length];
      const dx = x2 - x1; const dy = y2 - y1; const len = Math.hypot(dx, dy);
      const nx = -dy / len; const ny = dx / len;
      const waves = Math.max(2, Math.round(len / 1.2));
      let d = `M ${x1} ${y1}`;
      for (let k = 1; k <= waves * 2; k++) {
        const t = k / (waves * 2); const tc = (k - 0.5) / (waves * 2);
        const amp = (k % 2 ? 0.45 : -0.45) * (1 - t * 0.5);
        d += ` Q ${x1 + dx * tc + nx * amp} ${y1 + dy * tc + ny * amp} ${x1 + dx * t} ${y1 + dy * t}`;
      }
      el('path', { class: 'snake-body', d, stroke: color });
      el('path', { class: 'snake-belly', d, stroke: '#fff' });
      el('circle', { cx: x1, cy: y1, r: 0.16, fill: color });
      el('circle', { class: 'snake-eye', cx: x1 - 0.06, cy: y1 - 0.04, r: 0.035 });
      el('circle', { class: 'snake-eye', cx: x1 + 0.06, cy: y1 - 0.04, r: 0.035 });
    }
  }
  tokenEls.clear();
}

function placeTokens() {
  if (!state) return;
  const ids = new Set(state.players.map((p) => p.id));
  for (const [id, t] of tokenEls) if (!ids.has(id)) { t.remove(); tokenEls.delete(id); }
  // tokens sharing a square fan out a little
  const bySq = new Map();
  state.players.forEach((p, i) => {
    const sq = shown.has(p.id) ? shown.get(p.id) : p.pos;
    const list = bySq.get(sq) || []; list.push(i); bySq.set(sq, list);
  });
  state.players.forEach((p, i) => {
    let t = tokenEls.get(p.id);
    if (!t) { t = el('circle', { class: 'token' + (p.id === myId ? ' me' : ''), r: 0.24 }); tokenEls.set(p.id, t); }
    board.appendChild(t); // keep tokens on top
    const sq = shown.has(p.id) ? shown.get(p.id) : p.pos;
    const [x, y] = xy(sq);
    const group = bySq.get(sq);
    const k = group.indexOf(i);
    const off = group.length > 1 ? (k - (group.length - 1) / 2) * (sq === 0 ? 0.55 : 0.22) : 0;
    t.setAttribute('cx', x + off + (sq === 0 ? 1.2 : 0));
    t.setAttribute('cy', y + (group.length > 1 && sq !== 0 ? (k % 2 ? 0.12 : -0.12) : 0));
    t.setAttribute('fill', p.color || '#ccc');
    t.style.opacity = p.left ? 0.35 : 1;
  });
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
// Walk a token square by square to where it landed, then slide along the ladder/snake.
async function animateMove(last) {
  const id = last.by;
  if (reduceMotion) { shown.delete(id); placeTokens(); return; }
  animating = true;
  let cur = last.from;
  const path = [];
  if (!last.bounce) for (let n = last.from + 1; n <= last.landed; n++) path.push(n);
  else { for (let n = last.from + 1; n <= 100; n++) path.push(n); for (let n = 99; n >= last.landed; n--) path.push(n); }
  for (const n of path) { cur = n; shown.set(id, cur); placeTokens(); await sleep(170); }
  if (last.via) { await sleep(200); shown.set(id, last.to); placeTokens(); await sleep(350); }
  shown.delete(id);
  placeTokens();
  animating = false;
}

function setStatus(text, withTimer) {
  statusEl.textContent = text;
  clearInterval(timerTick);
  if (withTimer && state && state.turnEndsAt) {
    const t = document.createElement('span'); t.className = 'timer'; statusEl.appendChild(t);
    const tick = () => { t.textContent = `⏱ ${Math.max(0, Math.ceil((state.turnEndsAt - Date.now()) / 1000))}s`; };
    tick(); timerTick = setInterval(tick, 500);
  }
}
function nameOf(id) { const p = state && state.players.find((x) => x.id === id); return p ? (p.id === myId ? 'You' : p.name) : 'Someone'; }

function renderPlayers() {
  playersEl.textContent = '';
  for (const p of state.players) {
    const d = document.createElement('div');
    d.className = 'pl' + (state.phase === 'playing' && state.turn === p.id ? ' turn' : '') + (p.left ? ' left' : '');
    d.style.color = p.color || '#8fb39a';
    const tok = document.createElement('span'); tok.className = 'tok';
    const nm = document.createElement('span'); nm.className = 'nm'; nm.textContent = p.name + (p.id === myId ? ' (you)' : '');
    const sq = document.createElement('span'); sq.className = 'sq'; sq.textContent = state.phase === 'lobby' ? (p.wins ? `🏆${p.wins}` : '') : `${p.pos || 'start'}${p.wins ? ` · 🏆${p.wins}` : ''}`;
    d.append(tok, nm, sq);
    playersEl.appendChild(d);
  }
  if (state.watching && state.watching.length) {
    const w = document.createElement('div'); w.className = 'watchers'; w.textContent = `👀 Watching: ${state.watching.join(', ')}`;
    playersEl.appendChild(w);
  }
}

function describe(last) {
  const who = nameOf(last.by);
  let t = `${who} rolled a ${last.die}`;
  if (last.bounce) t += ' — bounced back off 100';
  if (last.via === 'ladder') t += ` — 🪜 climbed a ladder to ${last.to}!`;
  else if (last.via === 'snake') t += ` — 🐍 slid down a snake to ${last.to}!`;
  else t += ` → ${last.to}`;
  if (last.auto) t += ' (rolled automatically)';
  return t;
}

function render(prev) {
  renderPlayers();
  const myTurn = state.phase === 'playing' && state.turn === myId;
  rollBtn.disabled = !myTurn;
  rollBtn.textContent = myTurn ? '🎲 Roll the dice!' : 'Roll the dice';
  lobbyEl.classList.toggle('hidden', state.phase === 'playing');
  startBtn.textContent = state.phase === 'over' ? 'Play again' : 'Start game';
  const bots = state.players.filter((p) => p.bot).length;
  botBtn.classList.toggle('hidden', state.players.length >= 4);
  botBtn.textContent = bots ? '🤖 Add another bot' : '🤖 Add Valk Bot';
  botRemoveBtn.classList.toggle('hidden', !bots);
  if (state.phase === 'lobby') {
    setStatus(state.players.length < 2 ? 'Waiting for another player… invite the room, or add Valk Bot!' : `${state.players.length} players ready${bots ? ' (bot games are practice)' : ''} — press Start!`);
  } else if (state.phase === 'playing') {
    const lastLine = state.last ? `${describe(state.last)}. ` : '';
    setStatus(`${lastLine}${myTurn ? '🟢 Your turn!' : `${nameOf(state.turn)}'s turn`}`, true);
  } else {
    const w = state.players.find((p) => p.id === state.winner);
    setStatus(w ? (w.id === myId ? '🎉 You reached 100 — you win!' : `🏆 ${w.name} wins!`) : 'Game over');
  }
  const newRoll = state.last && (!prev || !prev.last || prev.last.n !== state.last.n);
  if (newRoll) {
    dieEl.classList.remove('rolling'); void dieEl.offsetWidth; dieEl.classList.add('rolling');
    dieEl.textContent = DIE_FACES[state.last.die - 1];
    shown.set(state.last.by, state.last.from);
    placeTokens();
    animateMove(state.last);
  } else if (!animating) placeTokens();
}

rollBtn.addEventListener('click', () => { rollBtn.disabled = true; send({ type: 'sl-roll' }); });
document.addEventListener('keydown', (e) => { if ((e.code === 'Space' || e.key === 'Enter') && !rollBtn.disabled && document.activeElement === document.body) { e.preventDefault(); rollBtn.click(); } });
startBtn.addEventListener('click', () => send({ type: 'sl-start' }));
const botBtn = document.getElementById('bot-btn');
const botRemoveBtn = document.getElementById('bot-remove-btn');
botBtn.addEventListener('click', () => send({ type: 'sl-add-bot' }));
botRemoveBtn.addEventListener('click', () => send({ type: 'sl-remove-bot' }));
document.getElementById('invite-btn').addEventListener('click', (e) => {
  send({ type: 'game-invite', game: 'snakes', code: roomCode, name: myName });
  const b = e.currentTarget; b.disabled = true; b.textContent = '📣 Invite sent!';
  setTimeout(() => { b.disabled = false; b.textContent = '📣 Invite the chat room'; }, 30000);
});

function renderLeaderboard(scores) {
  leaderboardEl.textContent = '';
  if (!scores.length) { const li = document.createElement('li'); li.className = 'muted'; li.textContent = 'No winners yet — be the first!'; leaderboardEl.appendChild(li); return; }
  for (const s of scores) {
    const li = document.createElement('li'); li.append(s.name);
    const m = document.createElement('span'); m.className = 'pts'; m.textContent = `${s.score} win${s.score === 1 ? '' : 's'}`;
    li.appendChild(m); leaderboardEl.appendChild(li);
  }
}

function connect() {
  if (!roomCode) { setStatus('Open Snakes & Ladders from a chat room to play with friends.'); startBtn.disabled = true; return; }
  const sock = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}`);
  ws = sock;
  sock.addEventListener('open', () => sock.send(JSON.stringify({ type: 'sl-join', code: roomCode, name: myName, accountToken: localStorage.getItem('valk-account-token') })));
  sock.addEventListener('message', (ev) => {
    if (ws !== sock) return;
    let d;
    try { d = JSON.parse(ev.data); } catch { return; }
    switch (d.type) {
      case 'sl-init':
        myId = d.id; jumps = d.jumps || {}; drawBoard();
        send({ type: 'sl-leaderboard' });
        break;
      case 'sl-state': {
        const prev = state; state = d;
        if (prev && prev.phase !== 'playing' && d.phase === 'playing') { shown.clear(); }
        render(prev);
        if (d.phase === 'over' && prev && prev.phase === 'playing') send({ type: 'sl-leaderboard' });
        break;
      }
      case 'sl-leaderboard-result': renderLeaderboard(d.scores || []); break;
      case 'sl-error': setStatus(d.message || 'Something went wrong'); break;
      case 'sl-full': setStatus('This game is full right now.'); startBtn.disabled = true; break;
      case 'sl-join-error': setStatus(d.message || "Couldn't join"); startBtn.disabled = true; break;
      default: break;
    }
  });
  sock.addEventListener('close', () => { if (ws !== sock) return; ws = null; setTimeout(connect, 1500); });
}
window.addEventListener('beforeunload', () => send({ type: 'sl-leave' }));
window.__snakes = { get state() { return state; }, get myId() { return myId; } };
connect();
