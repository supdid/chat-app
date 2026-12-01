// Battleship — the server keeps both fleets secret; this page shows your fleet and your shots.
const params = new URLSearchParams(location.search);
const roomCode = params.get('room');
const myName = (params.get('name') || 'Player').slice(0, 30);
const backLink = document.getElementById('back-link');
if (roomCode) backLink.href = `index.html?room=${encodeURIComponent(roomCode)}&name=${encodeURIComponent(myName)}`;

const enemyGrid = document.getElementById('enemy-grid');
const myGrid = document.getElementById('my-grid');
const statusEl = document.getElementById('status');
const lobbyEl = document.getElementById('lobby');
const setupEl = document.getElementById('setup');
const startBtn = document.getElementById('start-btn');
const readyBtn = document.getElementById('ready-btn');
const leaderboardEl = document.getElementById('leaderboard');
const N = 10;
const LETTERS = 'ABCDEFGHIJ';

let ws = null;
let st = null;
let timerTick = null;

function send(m) { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m)); }
function setStatus(text, withTimer) {
  statusEl.textContent = text;
  clearInterval(timerTick);
  if (withTimer && st && st.turnEndsAt) {
    const t = document.createElement('span'); t.className = 'timer'; statusEl.appendChild(t);
    const tick = () => { t.textContent = `⏱ ${Math.max(0, Math.ceil((st.turnEndsAt - Date.now()) / 1000))}s`; };
    tick(); timerTick = setInterval(tick, 500);
  }
}

// Draw one 10x10 board. `side` = the player whose waters these are (their shotsTaken/sunk/ships).
function drawGrid(el, side, { clickable, showShips }) {
  el.textContent = '';
  const shots = new Map((side ? side.shotsTaken : []).map((s) => [`${s.r},${s.c}`, s.hit]));
  const sunkCells = new Set();
  if (side) for (const sh of side.sunk) for (const [r, c] of sh.cells) sunkCells.add(`${r},${c}`);
  const shipCells = new Set();
  if (side && showShips && side.ships) for (const sh of side.ships) for (const [r, c] of sh.cells) shipCells.add(`${r},${c}`);
  for (let r = 0; r < N; r++) {
    for (let c = 0; c < N; c++) {
      const k = `${r},${c}`;
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'cell';
      b.setAttribute('role', 'gridcell');
      let label = `${LETTERS[r]}${c + 1}`;
      if (shipCells.has(k)) b.classList.add('ship');
      if (sunkCells.has(k)) { b.classList.add('sunk'); label += ' sunk'; }
      else if (shots.has(k)) { b.classList.add(shots.get(k) ? 'hit' : 'miss'); label += shots.get(k) ? ' hit' : ' miss'; }
      else if (clickable) { b.classList.add('open'); b.addEventListener('click', () => send({ type: 'bs-fire', r, c })); }
      if (st.last && st.last.r === r && st.last.c === c && side && st.last.by !== side.id) b.classList.add('last');
      if (!clickable || shots.has(k)) b.tabIndex = -1;
      b.setAttribute('aria-label', label);
      el.appendChild(b);
    }
  }
}

function nameOf(id) {
  if (!st) return '';
  if (st.me && st.me.id === id) return 'You';
  const p = (st.players || []).find((x) => x.id === id);
  return p ? p.name : 'Someone';
}

function render() {
  const myTurn = st.phase === 'battle' && st.seated && st.turn === st.youId;
  enemyGrid.classList.toggle('my-turn', myTurn);
  lobbyEl.classList.toggle('hidden', st.phase === 'setup' || st.phase === 'battle');
  setupEl.classList.toggle('hidden', !(st.phase === 'setup' && st.seated));
  startBtn.textContent = st.phase === 'over' ? 'Play again' : 'Start game';
  botBtn.textContent = st.hasBot ? '✖ Remove the bot' : '🤖 Play vs Valk Bot';
  botBtn.classList.toggle('hidden', !st.hasBot && (st.lobby || []).length >= 2);
  if (st.seated && st.me) {
    document.getElementById('enemy-title').textContent = `🎯 ${st.opp ? st.opp.name : 'Enemy'}'s waters`;
    document.getElementById('mine-title').textContent = '🛡️ Your fleet';
    drawGrid(enemyGrid, st.opp, { clickable: myTurn, showShips: st.phase === 'over' });
    drawGrid(myGrid, st.me, { clickable: false, showShips: true });
    document.getElementById('enemy-left').textContent = st.opp && st.phase !== 'lobby' ? `${st.opp.shipsLeft} enemy ship${st.opp.shipsLeft === 1 ? '' : 's'} left` : '';
    document.getElementById('my-left').textContent = st.phase !== 'lobby' ? `${st.me.shipsLeft} of your ships left` : '';
    readyBtn.disabled = st.me.ready;
    readyBtn.textContent = st.me.ready ? '⏳ Waiting for the other player…' : '✅ Ready!';
    document.getElementById('shuffle-btn').disabled = st.me.ready;
  } else {
    // watching: both players' waters (ships only shown at the end)
    const [p1, p2] = st.players || [];
    document.getElementById('enemy-title').textContent = p1 ? `${p1.name}'s waters` : 'Waiting for players';
    document.getElementById('mine-title').textContent = p2 ? `${p2.name}'s waters` : '';
    drawGrid(enemyGrid, p1, { clickable: false, showShips: st.phase === 'over' });
    drawGrid(myGrid, p2, { clickable: false, showShips: st.phase === 'over' });
    document.getElementById('enemy-left').textContent = '';
    document.getElementById('my-left').textContent = st.watching && st.watching.length ? `👀 Watching: ${st.watching.join(', ')}` : '';
  }
  if (st.phase === 'lobby') {
    const names = st.lobby || [];
    setStatus(names.length < 2 ? 'Waiting for a second player… invite the room, or play Valk Bot!' : `${names.join(' vs ')}${st.hasBot ? ' (practice)' : ''} — press Start!`);
  } else if (st.phase === 'setup') {
    setStatus(st.seated ? (st.me.ready ? 'Ready! Waiting for the other player…' : 'Shuffle until you like where your ships are, then press Ready.') : 'Players are placing their ships…');
  } else if (st.phase === 'battle') {
    let t = '';
    if (st.last) {
      t = `${nameOf(st.last.by)} fired at ${LETTERS[st.last.r]}${st.last.c + 1}: ${st.last.hit ? (st.last.sunk ? `💥 sunk the ${st.last.sunk}!` : '💥 hit!') : 'miss.'}${st.last.auto ? ' (time ran out)' : ''} `;
    }
    t += myTurn ? '🟢 Your turn — tap the enemy waters' : `${st.seated ? nameOf(st.turn) + "'s" : nameOf(st.turn) + "'s"} turn`;
    setStatus(t, true);
  } else if (st.phase === 'over') {
    setStatus(st.winner === st.youId ? '🎉 You sank the whole fleet — you win!' : `🏆 ${nameOf(st.winner)} wins!`);
  }
}

startBtn.addEventListener('click', () => send({ type: 'bs-start' }));
const botBtn = document.getElementById('bot-btn');
botBtn.addEventListener('click', () => send({ type: st && st.hasBot ? 'bs-remove-bot' : 'bs-add-bot' }));
document.getElementById('shuffle-btn').addEventListener('click', () => send({ type: 'bs-shuffle' }));
readyBtn.addEventListener('click', () => send({ type: 'bs-ready' }));
document.getElementById('invite-btn').addEventListener('click', (e) => {
  send({ type: 'game-invite', game: 'battleship', code: roomCode, name: myName });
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

let lastPhase = null;
function connect() {
  if (!roomCode) { setStatus('Open Battleship from a chat room to play with friends.'); startBtn.disabled = true; return; }
  const sock = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}`);
  ws = sock;
  sock.addEventListener('open', () => sock.send(JSON.stringify({ type: 'bs-join', code: roomCode, name: myName, accountToken: localStorage.getItem('valk-account-token') })));
  sock.addEventListener('message', (ev) => {
    if (ws !== sock) return;
    let d;
    try { d = JSON.parse(ev.data); } catch { return; }
    switch (d.type) {
      case 'bs-state':
        st = d;
        render();
        if (lastPhase === null || (d.phase === 'over' && lastPhase !== 'over')) send({ type: 'bs-leaderboard' });
        lastPhase = d.phase;
        break;
      case 'bs-leaderboard-result': renderLeaderboard(d.scores || []); break;
      case 'bs-error': setStatus(d.message || 'Something went wrong'); break;
      case 'bs-full': setStatus('This game is full right now.'); startBtn.disabled = true; break;
      case 'bs-join-error': setStatus(d.message || "Couldn't join"); startBtn.disabled = true; break;
      default: break;
    }
  });
  sock.addEventListener('close', () => { if (ws !== sock) return; ws = null; setTimeout(connect, 1500); });
}
window.addEventListener('beforeunload', () => send({ type: 'bs-leave' }));
window.__bs = { get state() { return st; } };
connect();
