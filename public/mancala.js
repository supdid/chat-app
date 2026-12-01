// Mancala — the server sows and captures; this page draws the board with your row at the bottom.
const params = new URLSearchParams(location.search);
const roomCode = params.get('room');
const myName = (params.get('name') || 'Player').slice(0, 30);
const backLink = document.getElementById('back-link');
if (roomCode) backLink.href = `index.html?room=${encodeURIComponent(roomCode)}&name=${encodeURIComponent(myName)}`;
const $ = (id) => document.getElementById(id);
const PEBBLE_COLORS = ['#e9c46a', '#f4a261', '#e76f51', '#8ecae6', '#90be6d', '#cdb4db', '#ffafcc'];

let ws = null, myId = null, st = null, prevBoard = null, timerTick = null;
function send(m) { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m)); }
function me() { return st && st.players.find((p) => p.id === myId); }
function bySide(side) { return st.players.find((p) => p.side === side); }
function nameOf(side) { const p = bySide(side); return p ? (p.id === myId ? 'You' : p.name) : side === 0 ? 'Player 1' : 'Player 2'; }
function setStatus(text, withTimer) {
  $('status').textContent = text;
  clearInterval(timerTick);
  if (withTimer && st && st.turnEndsAt) {
    const t = document.createElement('span'); t.className = 'timer'; $('status').appendChild(t);
    const tick = () => { t.textContent = `⏱ ${Math.max(0, Math.ceil((st.turnEndsAt - Date.now()) / 1000))}s`; };
    tick(); timerTick = setInterval(tick, 500);
  }
}
function pebbles(n, seedKey) {
  const wrap = document.createElement('div'); wrap.className = 'pebbles';
  for (let i = 0; i < Math.min(n, 14); i++) {
    const p = document.createElement('span'); p.className = 'pebble';
    p.style.background = PEBBLE_COLORS[(i * 3 + seedKey) % PEBBLE_COLORS.length];
    wrap.appendChild(p);
  }
  return wrap;
}
function pitEl(i, mineSide, playable) {
  const n = st.board[i];
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'pit';
  b.setAttribute('aria-label', `Pit with ${n} seed${n === 1 ? '' : 's'}`);
  const isMine = mineSide !== null && ((mineSide === 0 && i <= 5) || (mineSide === 1 && i >= 7 && i <= 12));
  if (isMine) b.classList.add('mine');
  if (isMine && playable && n > 0) { b.classList.add('playable'); b.addEventListener('click', () => send({ type: 'mc-move', pit: i })); }
  else b.tabIndex = -1;
  if (prevBoard && prevBoard[i] !== n) b.classList.add('changed');
  b.appendChild(pebbles(n, i));
  const label = document.createElement('span'); label.className = 'n'; label.textContent = n;
  b.appendChild(label);
  return b;
}
function storeEl(el, i) {
  el.textContent = '';
  el.classList.toggle('changed', !!(prevBoard && prevBoard[i] !== st.board[i]));
  el.appendChild(pebbles(st.board[i], i));
  const label = document.createElement('span'); label.className = 'n'; label.textContent = st.board[i];
  el.appendChild(label);
  el.setAttribute('aria-label', `Store with ${st.board[i]} seeds`);
}
function render() {
  const mine = me();
  const mySide = mine && mine.side !== null ? mine.side : 0; // watchers see side 0 at the bottom
  const playable = st.phase === 'playing' && mine && mine.side === st.turn;
  // bottom row: my pits left→right; top row: theirs right→left (counter-clockwise loop)
  const bottom = mySide === 0 ? [0, 1, 2, 3, 4, 5] : [7, 8, 9, 10, 11, 12];
  const top = mySide === 0 ? [12, 11, 10, 9, 8, 7] : [5, 4, 3, 2, 1, 0];
  $('row-bottom').textContent = ''; $('row-top').textContent = '';
  for (const i of bottom) $('row-bottom').appendChild(pitEl(i, mine ? mine.side : null, playable));
  for (const i of top) $('row-top').appendChild(pitEl(i, mine ? mine.side : null, playable));
  storeEl($('store-right'), mySide === 0 ? 6 : 13);
  storeEl($('store-left'), mySide === 0 ? 13 : 6);
  const other = 1 - mySide;
  $('name-top').textContent = `⬆️ ${nameOf(other)} (store on the left)`;
  $('name-bottom').textContent = `⬇️ ${nameOf(mySide)} (store on the right)`;
  $('name-top').classList.toggle('turn', st.phase === 'playing' && st.turn === other);
  $('name-bottom').classList.toggle('turn', st.phase === 'playing' && st.turn === mySide);
  $('lobby').classList.toggle('hidden', st.phase === 'playing');
  $('start-btn').textContent = st.phase === 'over' ? 'Play again' : 'Start game';
  $('bot-btn').textContent = st.hasBot ? '✖ Remove the bot' : '🤖 Play vs Valk Bot';
  $('bot-btn').classList.toggle('hidden', !st.hasBot && st.players.length >= 2);
  if (st.phase === 'lobby') setStatus(st.players.length < 2 ? 'Waiting for a second player… invite the room, or play Valk Bot!' : st.hasBot ? 'Ready to play Valk Bot (practice) — press Start!' : 'Ready — press Start!');
  else if (st.phase === 'playing') {
    let t = '';
    if (st.last) {
      if (st.last.captured) t = `${nameOf(st.last.side)} stole ${st.last.captured} seeds! `;
      else if (st.last.again) t = `${nameOf(st.last.side)} landed in the store — another go! `;
    }
    t += playable ? '🟢 Your turn — tap a glowing pit' : `${nameOf(st.turn)}'s turn`;
    setStatus(t, true);
  } else {
    const a = st.board[mySide === 0 ? 6 : 13], b = st.board[mySide === 0 ? 13 : 6];
    if (st.winner === 'draw') setStatus(`🤝 Draw, ${a}–${b}!`);
    else setStatus(mine && st.winner === mine.side ? `🎉 You win ${Math.max(a, b)}–${Math.min(a, b)}!` : `🏆 ${nameOf(st.winner)} wins ${Math.max(a, b)}–${Math.min(a, b)}!`);
  }
  prevBoard = st.board.slice();
}
$('start-btn').addEventListener('click', () => send({ type: 'mc-start' }));
$('bot-btn').addEventListener('click', () => send({ type: st && st.hasBot ? 'mc-remove-bot' : 'mc-add-bot' }));
$('invite-btn').addEventListener('click', (e) => {
  send({ type: 'game-invite', game: 'mancala', code: roomCode, name: myName });
  const b = e.currentTarget; b.disabled = true; b.textContent = '📣 Invite sent!';
  setTimeout(() => { b.disabled = false; b.textContent = '📣 Invite the chat room'; }, 30000);
});
function renderLeaderboard(scores) {
  const el = $('leaderboard'); el.textContent = '';
  if (!scores.length) { const li = document.createElement('li'); li.className = 'muted'; li.textContent = 'No winners yet — be the first!'; el.appendChild(li); return; }
  for (const s of scores) { const li = document.createElement('li'); li.append(s.name); const m = document.createElement('span'); m.className = 'pts'; m.textContent = `${s.score} win${s.score === 1 ? '' : 's'}`; li.appendChild(m); el.appendChild(li); }
}
function connect() {
  if (!roomCode) { setStatus('Open Mancala from a chat room to play.'); $('start-btn').disabled = true; return; }
  const sock = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}`);
  ws = sock;
  sock.addEventListener('open', () => sock.send(JSON.stringify({ type: 'mc-join', code: roomCode, name: myName, accountToken: localStorage.getItem('valk-account-token') })));
  sock.addEventListener('message', (ev) => {
    if (ws !== sock) return;
    let d; try { d = JSON.parse(ev.data); } catch { return; }
    if (d.type === 'mc-init') { myId = d.id; send({ type: 'mc-leaderboard' }); }
    else if (d.type === 'mc-state') { const was = st && st.phase; if (was !== 'playing' && d.phase === 'playing') prevBoard = null; st = d; render(); if (d.phase === 'over' && was === 'playing') send({ type: 'mc-leaderboard' }); }
    else if (d.type === 'mc-leaderboard-result') renderLeaderboard(d.scores || []);
    else if (d.type === 'mc-error') setStatus(d.message || 'Something went wrong');
    else if (d.type === 'mc-full') { setStatus('This game is full right now.'); $('start-btn').disabled = true; }
    else if (d.type === 'mc-join-error') { setStatus(d.message || "Couldn't join"); $('start-btn').disabled = true; }
  });
  sock.addEventListener('close', () => { if (ws !== sock) return; ws = null; setTimeout(connect, 1500); });
}
window.addEventListener('beforeunload', () => send({ type: 'mc-leave' }));
window.__mancala = { get state() { return st; }, get myId() { return myId; } };
connect();
