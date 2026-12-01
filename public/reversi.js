// Reversi — the server checks moves and flips discs; this page draws the board.
const params = new URLSearchParams(location.search);
const roomCode = params.get('room');
const myName = (params.get('name') || 'Player').slice(0, 30);
const backLink = document.getElementById('back-link');
if (roomCode) backLink.href = `index.html?room=${encodeURIComponent(roomCode)}&name=${encodeURIComponent(myName)}`;

const boardEl = document.getElementById('board');
const statusEl = document.getElementById('status');
const playersEl = document.getElementById('players');
const lobbyEl = document.getElementById('lobby');
const startBtn = document.getElementById('start-btn');
const leaderboardEl = document.getElementById('leaderboard');
const COLOR_NAME = { b: 'Black', w: 'White' };

let ws = null;
let myId = null;
let state = null;
let timerTick = null;

function send(m) { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m)); }
function me() { return state && state.players.find((p) => p.id === myId); }
function byColor(c) { return state && state.players.find((p) => p.color === c); }
function who(c) { const p = byColor(c); return p ? (p.id === myId ? 'You' : p.name) : COLOR_NAME[c]; }

function setStatus(text, withTimer) {
  statusEl.textContent = text;
  clearInterval(timerTick);
  if (withTimer && state && state.turnEndsAt) {
    const t = document.createElement('span'); t.className = 'timer'; statusEl.appendChild(t);
    const tick = () => { t.textContent = `⏱ ${Math.max(0, Math.ceil((state.turnEndsAt - Date.now()) / 1000))}s`; };
    tick(); timerTick = setInterval(tick, 500);
  }
}

function renderBoard(prev) {
  boardEl.textContent = '';
  const mine = me();
  const myTurn = state.phase === 'playing' && mine && mine.color === state.turn;
  const legal = new Set(myTurn ? state.moves.map(([r, c]) => `${r},${c}`) : []);
  const flipped = new Set(state.last ? state.last.flips.map(([r, c]) => `${r},${c}`) : []);
  const isNew = state.last && (!prev || !prev.last || prev.last.r !== state.last.r || prev.last.c !== state.last.c || prev.last.color !== state.last.color);
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      const v = state.board[r][c];
      const cell = document.createElement('button');
      cell.type = 'button';
      cell.className = 'cell';
      cell.setAttribute('role', 'gridcell');
      cell.setAttribute('aria-label', `Row ${r + 1}, column ${c + 1}: ${v ? COLOR_NAME[v] : legal.has(`${r},${c}`) ? 'you can play here' : 'empty'}`);
      if (v) {
        const d = document.createElement('div');
        d.className = `disc-${v}`;
        if (isNew && flipped.has(`${r},${c}`)) d.classList.add('flip');
        if (isNew && state.last.r === r && state.last.c === c) d.classList.add('place');
        cell.appendChild(d);
      }
      if (state.last && state.last.r === r && state.last.c === c) cell.classList.add('last');
      if (legal.has(`${r},${c}`)) {
        cell.classList.add('legal');
        cell.addEventListener('click', () => send({ type: 'rv-move', r, c }));
      } else cell.tabIndex = -1;
      boardEl.appendChild(cell);
    }
  }
}

function renderPlayers() {
  playersEl.textContent = '';
  for (const p of state.players) {
    const d = document.createElement('div');
    d.className = 'pl' + (state.phase === 'playing' && state.turn === p.color ? ' turn' : '') + (p.left ? ' left' : '');
    const disc = document.createElement('span'); disc.className = `disc ${p.color || ''}`;
    if (!p.color) disc.style.background = '#556';
    const nm = document.createElement('span'); nm.textContent = p.name + (p.id === myId ? ' (you)' : '');
    const cnt = document.createElement('span'); cnt.className = 'cnt';
    cnt.textContent = p.color && state.phase !== 'lobby' ? state.count[p.color] : (p.wins ? `🏆${p.wins}` : '');
    d.append(disc, nm, cnt);
    playersEl.appendChild(d);
  }
  if (state.watching && state.watching.length) {
    const w = document.createElement('div'); w.className = 'watchers'; w.textContent = `👀 Watching: ${state.watching.join(', ')}`;
    playersEl.appendChild(w);
  }
}

function render(prev) {
  renderPlayers();
  renderBoard(prev);
  lobbyEl.classList.toggle('hidden', state.phase === 'playing');
  startBtn.textContent = state.phase === 'over' ? 'Play again' : 'Start game';
  const hasBot = state.players.some((p) => p.bot);
  botBtn.textContent = hasBot ? '✖ Remove the bot' : '🤖 Play vs Valk Bot';
  botBtn.classList.toggle('hidden', !hasBot && state.players.length >= 2);
  const mine = me();
  if (state.phase === 'lobby') {
    setStatus(state.players.length < 2 ? 'Waiting for a second player… invite the room, or play the bot!' : hasBot ? 'Ready to play Valk Bot (practice — doesn’t count on the board). Press Start!' : 'Ready — press Start!');
  } else if (state.phase === 'playing') {
    let t = '';
    if (state.passed) t = `${who(state.passed)} had no moves and passed. `;
    if (state.last && state.last.auto) t += 'Time ran out, so Valk played a move. ';
    t += mine && mine.color === state.turn ? `🟢 Your turn (${COLOR_NAME[state.turn]})` : `${who(state.turn)}'s turn (${COLOR_NAME[state.turn]})`;
    setStatus(t, true);
  } else {
    const { b, w } = state.count;
    if (!state.winner) setStatus(`🤝 It's a draw, ${b}–${w}!`);
    else {
      const wp = byColor(state.winner);
      setStatus(wp && wp.id === myId ? `🎉 You win ${Math.max(b, w)}–${Math.min(b, w)}!` : `🏆 ${wp ? wp.name : COLOR_NAME[state.winner]} wins ${Math.max(b, w)}–${Math.min(b, w)}!`);
    }
  }
}

startBtn.addEventListener('click', () => send({ type: 'rv-start' }));
const botBtn = document.getElementById('bot-btn');
botBtn.addEventListener('click', () => send({ type: state && state.players.some((p) => p.bot) ? 'rv-remove-bot' : 'rv-add-bot' }));
document.getElementById('invite-btn').addEventListener('click', (e) => {
  send({ type: 'game-invite', game: 'reversi', code: roomCode, name: myName });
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
  if (!roomCode) { setStatus('Open Reversi from a chat room to play with friends.'); startBtn.disabled = true; return; }
  const sock = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}`);
  ws = sock;
  sock.addEventListener('open', () => sock.send(JSON.stringify({ type: 'rv-join', code: roomCode, name: myName, accountToken: localStorage.getItem('valk-account-token') })));
  sock.addEventListener('message', (ev) => {
    if (ws !== sock) return;
    let d;
    try { d = JSON.parse(ev.data); } catch { return; }
    switch (d.type) {
      case 'rv-init': myId = d.id; send({ type: 'rv-leaderboard' }); break;
      case 'rv-state': {
        const prev = state; state = d; render(prev);
        if (d.phase === 'over' && prev && prev.phase === 'playing') send({ type: 'rv-leaderboard' });
        break;
      }
      case 'rv-leaderboard-result': renderLeaderboard(d.scores || []); break;
      case 'rv-error': setStatus(d.message || 'Something went wrong'); break;
      case 'rv-full': setStatus('This game is full right now.'); startBtn.disabled = true; break;
      case 'rv-join-error': setStatus(d.message || "Couldn't join"); startBtn.disabled = true; break;
      default: break;
    }
  });
  sock.addEventListener('close', () => { if (ws !== sock) return; ws = null; setTimeout(connect, 1500); });
}
window.addEventListener('beforeunload', () => send({ type: 'rv-leave' }));
window.__reversi = { get state() { return state; }, get myId() { return myId; } };
connect();
