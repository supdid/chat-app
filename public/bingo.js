// Bingo — the server calls the numbers and checks every BINGO claim; this page shows your card.
const params = new URLSearchParams(location.search);
const roomCode = params.get('room');
const myName = (params.get('name') || 'Player').slice(0, 30);
const backLink = document.getElementById('back-link');
if (roomCode) backLink.href = `index.html?room=${encodeURIComponent(roomCode)}&name=${encodeURIComponent(myName)}`;

const cardEl = document.getElementById('card');
const ballEl = document.getElementById('ball');
const recentEl = document.getElementById('recent');
const statusEl = document.getElementById('status');
const bingoBtn = document.getElementById('bingo-btn');
const startBtn = document.getElementById('start-btn');
const playersEl = document.getElementById('players');
const leaderboardEl = document.getElementById('leaderboard');
const autoMark = document.getElementById('auto-mark');
const speak = document.getElementById('speak');
const LETTERS = ['B', 'I', 'N', 'G', 'O'];

let ws = null;
let myId = null;
let card = null;
let called = new Set();
let calledList = [];
let marked = new Set(); // "r,c"
let phase = 'lobby';
let winLine = null;

try { autoMark.checked = localStorage.getItem('valk-bingo-auto') !== '0'; speak.checked = localStorage.getItem('valk-bingo-speak') === '1'; } catch { /* ignore */ }
autoMark.addEventListener('change', () => { try { localStorage.setItem('valk-bingo-auto', autoMark.checked ? '1' : '0'); } catch { /* ignore */ } if (autoMark.checked) markAllCalled(); });
speak.addEventListener('change', () => { try { localStorage.setItem('valk-bingo-speak', speak.checked ? '1' : '0'); } catch { /* ignore */ } });

function send(m) { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m)); }
function letterFor(n) { return LETTERS[Math.floor((n - 1) / 15)]; }
function setStatus(t) { statusEl.textContent = t; }

function markAllCalled() {
  if (!card) return;
  for (let r = 0; r < 5; r++) for (let c = 0; c < 5; c++) if (called.has(card[r][c])) marked.add(`${r},${c}`);
  renderCard();
}

function renderCard() {
  cardEl.textContent = '';
  for (const L of LETTERS) { const h = document.createElement('div'); h.className = 'head'; h.textContent = L; cardEl.appendChild(h); }
  if (!card) return;
  const winSet = new Set((winLine || []).map(([r, c]) => `${r},${c}`));
  for (let r = 0; r < 5; r++) {
    for (let c = 0; c < 5; c++) {
      const n = card[r][c];
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'cell';
      b.setAttribute('role', 'gridcell');
      if (n === 0) { b.classList.add('free'); b.textContent = 'FREE'; b.setAttribute('aria-label', 'Free space'); }
      else {
        b.textContent = n;
        if (called.has(n)) b.classList.add('called');
        if (marked.has(`${r},${c}`)) b.classList.add('marked');
        b.setAttribute('aria-label', `${letterFor(n)} ${n}${marked.has(`${r},${c}`) ? ', marked' : ''}`);
        b.addEventListener('click', () => {
          if (!called.has(n)) { b.classList.remove('nope'); void b.offsetWidth; b.classList.add('nope'); return; }
          const k = `${r},${c}`;
          if (marked.has(k)) marked.delete(k); else marked.add(k);
          renderCard();
        });
      }
      if (winSet.has(`${r},${c}`)) b.classList.add('win');
      cardEl.appendChild(b);
    }
  }
}

function renderRecent() {
  recentEl.textContent = '';
  for (const n of calledList.slice(-6, -1).reverse()) {
    const s = document.createElement('span');
    s.textContent = `${letterFor(n)}${n}`;
    recentEl.appendChild(s);
  }
}

function showBall(n) {
  if (!n) { ballEl.textContent = '?'; ballEl.classList.add('idle'); return; }
  ballEl.classList.remove('idle', 'pop');
  void ballEl.offsetWidth;
  ballEl.classList.add('pop');
  ballEl.textContent = `${letterFor(n)}${n}`;
  if (speak.checked && 'speechSynthesis' in window) {
    try { speechSynthesis.cancel(); speechSynthesis.speak(new SpeechSynthesisUtterance(`${letterFor(n)} ${n}`)); } catch { /* ignore */ }
  }
}

function renderPlayers(players) {
  playersEl.textContent = '';
  for (const p of players) {
    const li = document.createElement('li');
    li.textContent = `${p.name}${p.id === myId ? ' (you)' : ''}${p.wins ? ` — 🏆 ${p.wins}` : ''}`;
    playersEl.appendChild(li);
  }
}

function renderLeaderboard(scores) {
  leaderboardEl.textContent = '';
  if (!scores.length) {
    const li = document.createElement('li'); li.className = 'muted'; li.textContent = 'No Bingos yet — be the first!';
    leaderboardEl.appendChild(li);
    return;
  }
  for (const s of scores) {
    const li = document.createElement('li');
    li.append(s.name);
    const m = document.createElement('span'); m.className = 'pts'; m.textContent = `${s.score}`;
    li.appendChild(m);
    leaderboardEl.appendChild(li);
  }
}

function setPhase(p) {
  phase = p;
  bingoBtn.disabled = p !== 'playing';
  startBtn.disabled = p === 'playing';
  startBtn.textContent = p === 'over' ? 'Play again' : 'Start a game';
}

bingoBtn.addEventListener('click', () => send({ type: 'bingo-claim' }));
startBtn.addEventListener('click', () => send({ type: 'bingo-start' }));
document.getElementById('invite-btn').addEventListener('click', (e) => {
  send({ type: 'game-invite', game: 'bingo', code: roomCode, name: myName });
  const b = e.currentTarget;
  b.disabled = true;
  b.textContent = '📣 Invite sent!';
  setTimeout(() => { b.disabled = false; b.textContent = '📣 Invite the chat room'; }, 30000);
});

function connect() {
  if (!roomCode) { setStatus('Open Bingo from a chat room to play with friends.'); startBtn.disabled = true; renderCard(); return; }
  const sock = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}`);
  ws = sock;
  sock.addEventListener('open', () => sock.send(JSON.stringify({ type: 'bingo-join', code: roomCode, name: myName, accountToken: localStorage.getItem('valk-account-token') })));
  sock.addEventListener('message', (ev) => {
    if (ws !== sock) return;
    let d;
    try { d = JSON.parse(ev.data); } catch { return; }
    switch (d.type) {
      case 'bingo-init':
        myId = d.id; card = d.card; calledList = d.called || []; called = new Set(calledList); marked = new Set(); winLine = null;
        setPhase(d.phase);
        if (autoMark.checked) markAllCalled(); else renderCard();
        showBall(calledList[calledList.length - 1]);
        renderRecent();
        renderPlayers(d.players);
        setStatus(d.phase === 'playing' ? 'A game is going — you’re in with a fresh card!' : 'Press Start when everyone’s here.');
        send({ type: 'bingo-leaderboard' });
        break;
      case 'bingo-players':
        renderPlayers(d.players);
        break;
      case 'bingo-new-card':
        card = d.card; marked = new Set(); winLine = null; called = new Set(); calledList = [];
        renderCard(); renderRecent(); showBall(null);
        break;
      case 'bingo-started':
        setPhase('playing');
        setStatus(`${d.by} started a game — good luck!`);
        break;
      case 'bingo-call':
        calledList = d.called; called = new Set(calledList);
        showBall(d.n);
        renderRecent();
        if (autoMark.checked) markAllCalled(); else renderCard();
        setStatus(`${calledList.length} called`);
        break;
      case 'bingo-false':
        setStatus(`❌ Not a Bingo yet! Wait ${d.seconds}s before trying again.`);
        break;
      case 'bingo-wait':
        setStatus(`⏳ Wait ${d.seconds}s before calling Bingo again.`);
        break;
      case 'bingo-over':
        setPhase('over');
        renderPlayers(d.players);
        if (d.winner) {
          if (d.winner.id === myId) { winLine = d.winner.line; renderCard(); setStatus('🎉 BINGO! You win!'); }
          else setStatus(`🏆 ${d.winner.name} got BINGO!`);
        } else setStatus('All 75 numbers called — nobody got Bingo! Play again?');
        send({ type: 'bingo-leaderboard' });
        break;
      case 'bingo-leaderboard-result':
        renderLeaderboard(d.scores || []);
        break;
      case 'bingo-full':
        setStatus('This game is full right now.'); startBtn.disabled = true;
        break;
      case 'bingo-join-error':
        setStatus(d.message || "Couldn't join"); startBtn.disabled = true;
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
window.addEventListener('beforeunload', () => send({ type: 'bingo-leave' }));
window.__bingo = { get card() { return card; }, get called() { return called; }, get phase() { return phase; } };
renderCard();
connect();
