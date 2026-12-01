// Checkers — the server checks every step (compulsory captures, multi-jumps, kings); this page
// lets you pick a piece and shows where it can go.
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
const botBtn = document.getElementById('bot-btn');
const leaderboardEl = document.getElementById('leaderboard');
const NAME = { r: 'Red', b: 'Black' };

let ws = null;
let myId = null;
let st = null;
let selected = null; // [r, c]
let timerTick = null;

function send(m) { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m)); }
function me() { return st && st.players.find((p) => p.id === myId); }
function who(color) { const p = st.players.find((x) => x.color === color); return p ? (p.id === myId ? 'You' : p.name) : NAME[color]; }
function setStatus(text, withTimer) {
  statusEl.textContent = text;
  clearInterval(timerTick);
  if (withTimer && st && st.turnEndsAt) {
    const t = document.createElement('span'); t.className = 'timer'; statusEl.appendChild(t);
    const tick = () => { t.textContent = `⏱ ${Math.max(0, Math.ceil((st.turnEndsAt - Date.now()) / 1000))}s`; };
    tick(); timerTick = setInterval(tick, 500);
  }
}

function render() {
  const mine = me();
  const myTurn = st.phase === 'playing' && mine && mine.color === st.turn;
  // My color plays from the bottom: flip the board for black.
  const flip = mine && mine.color === 'b';
  const movesFrom = new Map();
  if (myTurn) for (const mv of st.moves) { const k = `${mv.from[0]},${mv.from[1]}`; if (!movesFrom.has(k)) movesFrom.set(k, []); movesFrom.get(k).push(mv); }
  if (st.mustFrom) selected = st.mustFrom;
  if (selected && !movesFrom.has(`${selected[0]},${selected[1]}`)) selected = null;
  const targets = new Set(selected ? movesFrom.get(`${selected[0]},${selected[1]}`).map((m) => `${m.to[0]},${m.to[1]}`) : []);
  boardEl.textContent = '';
  for (let vr = 0; vr < 8; vr++) {
    for (let vc = 0; vc < 8; vc++) {
      const r = flip ? 7 - vr : vr; const c = flip ? 7 - vc : vc;
      const sq = document.createElement('button');
      sq.type = 'button';
      sq.className = `sq ${(r + c) % 2 ? 'dark' : 'light'}`;
      sq.setAttribute('role', 'gridcell');
      const p = st.board[r * 8 + c];
      if (st.last && ((st.last.from[0] === r && st.last.from[1] === c) || (st.last.to[0] === r && st.last.to[1] === c))) sq.classList.add('last');
      if (p) {
        const d = document.createElement('div');
        d.className = `piece ${p.c}`;
        if (p.k) d.textContent = '👑';
        if (movesFrom.has(`${r},${c}`)) d.classList.add('movable');
        if (selected && selected[0] === r && selected[1] === c) d.classList.add('selected');
        sq.appendChild(d);
      }
      sq.setAttribute('aria-label', `${'ABCDEFGH'[c]}${8 - r}${p ? ` ${NAME[p.c]}${p.k ? ' king' : ''}` : ''}`);
      if (targets.has(`${r},${c}`)) {
        sq.classList.add('target');
        sq.addEventListener('click', () => { send({ type: 'ck-move', from: selected, to: [r, c] }); selected = null; });
      } else if (movesFrom.has(`${r},${c}`)) {
        sq.addEventListener('click', () => { selected = [r, c]; render(); });
      }
      boardEl.appendChild(sq);
    }
  }
  playersEl.textContent = '';
  for (const p of st.players) {
    const d = document.createElement('div');
    d.className = 'pl' + (st.phase === 'playing' && st.turn === p.color ? ' turn' : '');
    const disc = document.createElement('span'); disc.className = `disc ${p.color || ''}`;
    if (!p.color) disc.style.background = '#665';
    const nm = document.createElement('span'); nm.textContent = p.name + (p.id === myId ? ' (you)' : '');
    const cnt = document.createElement('b'); cnt.textContent = p.color && st.phase !== 'lobby' ? st.count[p.color] : (p.wins ? `🏆${p.wins}` : '');
    d.append(disc, nm, cnt);
    playersEl.appendChild(d);
  }
  if (st.watching && st.watching.length) { const w = document.createElement('div'); w.className = 'watchers'; w.textContent = `👀 Watching: ${st.watching.join(', ')}`; playersEl.appendChild(w); }
  lobbyEl.classList.toggle('hidden', st.phase === 'playing');
  startBtn.textContent = st.phase === 'over' ? 'Play again' : 'Start game';
  botBtn.textContent = st.hasBot ? '✖ Remove the bot' : '🤖 Play vs Valk Bot';
  botBtn.classList.toggle('hidden', !st.hasBot && st.players.length >= 2);
  if (st.phase === 'lobby') setStatus(st.players.length < 2 ? 'Waiting for a second player… invite the room, or play Valk Bot!' : st.hasBot ? 'Ready to play Valk Bot (practice) — press Start!' : 'Ready — press Start!');
  else if (st.phase === 'playing') {
    let t = '';
    if (st.last && st.last.cap) t = `${who(st.last.color)} captured a piece! `;
    if (st.mustFrom && myTurn) t += 'Keep jumping! ';
    t += myTurn ? `🟢 Your turn (${NAME[mine.color]})` : `${who(st.turn)}'s turn`;
    setStatus(t, true);
  } else if (st.winner === 'draw') setStatus('🤝 Draw — 40 moves each with no capture.');
  else setStatus(mine && mine.color === st.winner ? '🎉 You win!' : `🏆 ${who(st.winner)} wins!`);
}

startBtn.addEventListener('click', () => send({ type: 'ck-start' }));
botBtn.addEventListener('click', () => send({ type: st && st.hasBot ? 'ck-remove-bot' : 'ck-add-bot' }));
document.getElementById('invite-btn').addEventListener('click', (e) => {
  send({ type: 'game-invite', game: 'checkers', code: roomCode, name: myName });
  const b = e.currentTarget; b.disabled = true; b.textContent = '📣 Invite sent!';
  setTimeout(() => { b.disabled = false; b.textContent = '📣 Invite the chat room'; }, 30000);
});
function renderLeaderboard(scores) {
  leaderboardEl.textContent = '';
  if (!scores.length) { const li = document.createElement('li'); li.className = 'muted'; li.textContent = 'No winners yet — be the first!'; leaderboardEl.appendChild(li); return; }
  for (const s of scores) { const li = document.createElement('li'); li.append(s.name); const m = document.createElement('span'); m.className = 'pts'; m.textContent = `${s.score} win${s.score === 1 ? '' : 's'}`; li.appendChild(m); leaderboardEl.appendChild(li); }
}
function connect() {
  if (!roomCode) { setStatus('Open Checkers from a chat room to play.'); startBtn.disabled = true; return; }
  const sock = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}`);
  ws = sock;
  sock.addEventListener('open', () => sock.send(JSON.stringify({ type: 'ck-join', code: roomCode, name: myName, accountToken: localStorage.getItem('valk-account-token') })));
  sock.addEventListener('message', (ev) => {
    if (ws !== sock) return;
    let d; try { d = JSON.parse(ev.data); } catch { return; }
    if (d.type === 'ck-init') { myId = d.id; send({ type: 'ck-leaderboard' }); }
    else if (d.type === 'ck-state') { const was = st && st.phase; st = d; render(); if (d.phase === 'over' && was === 'playing') send({ type: 'ck-leaderboard' }); }
    else if (d.type === 'ck-leaderboard-result') renderLeaderboard(d.scores || []);
    else if (d.type === 'ck-error') setStatus(d.message || 'Something went wrong');
    else if (d.type === 'ck-full') { setStatus('This game is full right now.'); startBtn.disabled = true; }
    else if (d.type === 'ck-join-error') { setStatus(d.message || "Couldn't join"); startBtn.disabled = true; }
  });
  sock.addEventListener('close', () => { if (ws !== sock) return; ws = null; setTimeout(connect, 1500); });
}
window.addEventListener('beforeunload', () => send({ type: 'ck-leave' }));
window.__checkers = { get state() { return st; }, get myId() { return myId; } };
connect();
