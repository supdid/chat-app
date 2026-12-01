// Dots & Boxes — the server owns the board and whose turn it is; this page draws it and sends
// the line you tap. Lines: h[r][c] joins dot (r,c)→(r,c+1); v[r][c] joins (r,c)→(r+1,c).
const params = new URLSearchParams(location.search);
const roomCode = params.get('room');
const myName = (params.get('name') || 'Player').slice(0, 30);
const backLink = document.getElementById('back-link');
if (roomCode) backLink.href = `index.html?room=${encodeURIComponent(roomCode)}&name=${encodeURIComponent(myName)}`;

const SVG = 'http://www.w3.org/2000/svg';
const board = document.getElementById('board');
const statusEl = document.getElementById('status');
const scoresEl = document.getElementById('scores');
const lobbyEl = document.getElementById('lobby');
const startBtn = document.getElementById('start-btn');
const sizeSelect = document.getElementById('size-select');
const leaderboardEl = document.getElementById('leaderboard');

let ws = null;
let myId = null;
let state = null;
let timerTick = null;

function send(m) { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m)); }
function el(tag, attrs = {}) { const e = document.createElementNS(SVG, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); return e; }
function playerById(id) { return state && state.players.find((p) => p.id === id); }

function setStatus(text, withTimer) {
  statusEl.textContent = text;
  clearInterval(timerTick);
  if (withTimer && state && state.turnEndsAt) {
    const t = document.createElement('span');
    t.className = 'timer';
    statusEl.appendChild(t);
    const tick = () => { t.textContent = `⏱ ${Math.max(0, Math.ceil((state.turnEndsAt - Date.now()) / 1000))}s`; };
    tick();
    timerTick = setInterval(tick, 500);
  }
}

function renderScores() {
  scoresEl.textContent = '';
  for (const p of state.players) {
    const s = document.createElement('div');
    s.className = 'score' + (state.phase === 'playing' && state.turn === p.id ? ' turn' : '') + (p.left ? ' left' : '');
    s.style.color = p.color || '#8b93b8';
    const dot = document.createElement('span'); dot.className = 'dot';
    const name = document.createElement('span'); name.className = 'name'; name.textContent = p.name + (p.id === myId ? ' (you)' : '');
    const pts = document.createElement('span'); pts.className = 'pts';
    pts.textContent = state.phase === 'lobby' ? (p.wins ? `🏆${p.wins}` : '') : `${p.score}${p.wins ? ` · 🏆${p.wins}` : ''}`;
    s.append(dot, name, pts);
    scoresEl.appendChild(s);
  }
  if (state.watching && state.watching.length) {
    const w = document.createElement('div');
    w.className = 'watchers';
    w.textContent = `👀 Watching: ${state.watching.join(', ')}`;
    scoresEl.appendChild(w);
  }
}

function renderBoard() {
  const n = state.size;
  const pad = 0.5;
  board.setAttribute('viewBox', `${-pad} ${-pad} ${n + 2 * pad} ${n + 2 * pad}`);
  board.textContent = '';
  const myTurn = state.phase === 'playing' && state.turn === myId;
  board.classList.toggle('my-turn', myTurn);
  const colorOf = (id) => (playerById(id) || {}).color || '#888';
  // claimed boxes
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      const owner = state.boxes[r] && state.boxes[r][c];
      if (!owner) continue;
      board.appendChild(el('rect', { class: 'box', x: c + 0.06, y: r + 0.06, width: 0.88, height: 0.88, rx: 0.08, fill: colorOf(owner) }));
      const p = playerById(owner);
      const t = el('text', { class: 'box-label', x: c + 0.5, y: r + 0.5 });
      t.textContent = p ? p.name.slice(0, 1).toUpperCase() : '';
      board.appendChild(t);
    }
  }
  // lines
  const addLine = (kind, r, c, x1, y1, x2, y2) => {
    const grid = kind === 'h' ? state.h : state.v;
    const owner = grid[r] && grid[r][c];
    if (owner) {
      const last = state.last && state.last.kind === kind && state.last.r === r && state.last.c === c;
      board.appendChild(el('line', { class: 'line-drawn' + (last ? ' line-last' : ''), x1, y1, x2, y2, stroke: colorOf(owner) }));
      return;
    }
    const hit = el('line', { class: 'line-hit', x1, y1, x2, y2, tabindex: myTurn ? 0 : -1, 'aria-label': `${kind === 'h' ? 'Horizontal' : 'Vertical'} line ${r + 1},${c + 1}` });
    const shown = el('line', { class: 'line-empty', x1, y1, x2, y2 });
    const play = (e) => { e.preventDefault(); if (state.phase === 'playing' && state.turn === myId) send({ type: 'dab-move', kind, r, c }); };
    hit.addEventListener('pointerdown', play);
    hit.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') play(e); });
    board.append(hit, shown);
  };
  if (state.phase !== 'lobby') {
    for (let r = 0; r <= n; r++) for (let c = 0; c < n; c++) addLine('h', r, c, c, r, c + 1, r);
    for (let r = 0; r < n; r++) for (let c = 0; c <= n; c++) addLine('v', r, c, c, r, c, r + 1);
  }
  for (let r = 0; r <= n; r++) for (let c = 0; c <= n; c++) board.appendChild(el('circle', { class: 'dotc', cx: c, cy: r, r: 0.09 }));
}

function render() {
  if (!state) return;
  renderScores();
  renderBoard();
  const seated = state.players.some((p) => p.id === myId);
  lobbyEl.classList.toggle('hidden', state.phase === 'playing');
  startBtn.textContent = state.phase === 'over' ? 'Play again' : 'Start game';
  const bots = state.players.filter((p) => p.bot).length;
  botBtn.classList.toggle('hidden', state.players.length >= 4);
  botBtn.textContent = bots ? '🤖 Add another bot' : '🤖 Add Valk Bot';
  botRemoveBtn.classList.toggle('hidden', !bots);
  if (state.phase === 'lobby') {
    const count = state.players.length;
    setStatus(count < 2 ? 'Waiting for another player… invite the room, or add Valk Bot!' : `${count} players ready${bots ? ' (bot games are practice)' : ''} — press Start!`);
  } else if (state.phase === 'playing') {
    const t = playerById(state.turn);
    if (state.turn === myId) setStatus('🟢 Your turn — tap a line', true);
    else setStatus(`${t ? t.name : 'Someone'}'s turn${seated ? '' : ' (you’re watching)'}`, true);
  } else {
    const winners = state.winners.map(playerById).filter(Boolean);
    if (winners.length === 1) setStatus(winners[0].id === myId ? '🎉 You win!' : `🏆 ${winners[0].name} wins!`);
    else if (winners.length > 1) setStatus(`🤝 It's a tie between ${winners.map((w) => w.name).join(' & ')}!`);
    else setStatus('Game over');
  }
}

startBtn.addEventListener('click', () => send({ type: 'dab-start', size: sizeSelect.value }));
const botBtn = document.getElementById('bot-btn');
const botRemoveBtn = document.getElementById('bot-remove-btn');
botBtn.addEventListener('click', () => send({ type: 'dab-add-bot' }));
botRemoveBtn.addEventListener('click', () => send({ type: 'dab-remove-bot' }));
document.getElementById('invite-btn').addEventListener('click', (e) => {
  send({ type: 'game-invite', game: 'dots', code: roomCode, name: myName });
  const b = e.currentTarget;
  b.disabled = true;
  b.textContent = '📣 Invite sent!';
  setTimeout(() => { b.disabled = false; b.textContent = '📣 Invite the chat room'; }, 30000);
});

function renderLeaderboard(scores) {
  leaderboardEl.textContent = '';
  if (!scores.length) {
    const li = document.createElement('li');
    li.className = 'muted';
    li.textContent = 'No games won yet — be the first!';
    leaderboardEl.appendChild(li);
    return;
  }
  for (const s of scores) {
    const li = document.createElement('li');
    li.append(s.name);
    const m = document.createElement('span');
    m.className = 'pts';
    m.textContent = `${s.score} win${s.score === 1 ? '' : 's'}`;
    li.appendChild(m);
    leaderboardEl.appendChild(li);
  }
}

let lastPhase = null;
function connect() {
  if (!roomCode) {
    setStatus('Open Dots & Boxes from a chat room to play with friends.');
    startBtn.disabled = true;
    return;
  }
  const sock = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}`);
  ws = sock;
  sock.addEventListener('open', () => sock.send(JSON.stringify({ type: 'dab-join', code: roomCode, name: myName, accountToken: localStorage.getItem('valk-account-token') })));
  sock.addEventListener('message', (ev) => {
    if (ws !== sock) return;
    let d;
    try { d = JSON.parse(ev.data); } catch { return; }
    switch (d.type) {
      case 'dab-init':
        myId = d.id;
        send({ type: 'dab-leaderboard' });
        break;
      case 'dab-state':
        state = d;
        render();
        if (d.phase === 'over' && lastPhase === 'playing') send({ type: 'dab-leaderboard' });
        lastPhase = d.phase;
        break;
      case 'dab-leaderboard-result':
        renderLeaderboard(d.scores || []);
        break;
      case 'dab-error':
        setStatus(d.message || 'Something went wrong');
        break;
      case 'dab-full':
        setStatus('This game is full right now.');
        startBtn.disabled = true;
        break;
      case 'dab-join-error':
        setStatus(d.message || "Couldn't join");
        startBtn.disabled = true;
        break;
      default:
        break;
    }
  });
  sock.addEventListener('close', () => {
    if (ws !== sock) return;
    ws = null;
    setTimeout(connect, 1500);
  });
}
window.addEventListener('beforeunload', () => send({ type: 'dab-leave' }));
window.__dots = { get state() { return state; }, get myId() { return myId; }, send };
connect();
