// Word Hunt — the server picks the grid and checks every word + path; this page lets you trace
// words with a finger/mouse (or type them — we find a path for you).
const params = new URLSearchParams(location.search);
const roomCode = params.get('room');
const myName = (params.get('name') || 'Player').slice(0, 30);
const backLink = document.getElementById('back-link');
if (roomCode) backLink.href = `index.html?room=${encodeURIComponent(roomCode)}&name=${encodeURIComponent(myName)}`;
const $ = (id) => document.getElementById(id);
let countdownTick = null;
let ws = null, myId = null, grid = null, phase = 'lobby', endsAt = 0, path = [], dragging = false, score = 0, tick = null;
const found = [];
const PTS = (w) => (w.length <= 4 ? 1 : w.length === 5 ? 2 : w.length === 6 ? 3 : w.length === 7 ? 5 : 11);

function send(m) { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m)); }
function neighbours(i) { const r = Math.floor(i / 4), c = i % 4; const out = []; for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) { if (!dr && !dc) continue; const y = r + dr, x = c + dc; if (y >= 0 && y < 4 && x >= 0 && x < 4) out.push(y * 4 + x); } return out; }
function wordOf(p) { return p.map((i) => grid[i]).join(''); }
function drawGrid() {
  $('grid').textContent = '';
  for (let i = 0; i < 16; i++) {
    const t = document.createElement('div');
    t.className = 'tile' + (path.includes(i) ? ' on' : '') + (!grid ? ' dim' : '');
    t.dataset.i = i;
    t.textContent = grid ? grid[i] : '?';
    $('grid').appendChild(t);
  }
}
function showCurrent(text, cls) { const c = $('current'); c.textContent = text || ' '; c.className = 'current' + (cls ? ` ${cls}` : ''); }
function tileAt(x, y) { const el = document.elementFromPoint(x, y); return el && el.classList.contains('tile') ? +el.dataset.i : null; }
function extend(i) {
  if (i == null || phase !== 'playing') return;
  if (path.length && path[path.length - 2] === i) { path.pop(); } // slide back to undo
  else if (!path.includes(i) && (!path.length || neighbours(path[path.length - 1]).includes(i))) path.push(i);
  drawGrid(); showCurrent(wordOf(path));
}
function submit(word, p) {
  if (word.length < 3) { showCurrent(word ? `${word} — too short` : '', word ? 'bad' : ''); return; }
  send({ type: 'wh-word', word, path: p });
}
// tiles are found by position (elementFromPoint), so pointer capture on the first tile doesn't matter
$('grid').addEventListener('pointerdown', (e) => { if (phase !== 'playing') return; e.preventDefault(); dragging = true; path = []; extend(tileAt(e.clientX, e.clientY)); });
$('grid').addEventListener('pointermove', (e) => { if (dragging) extend(tileAt(e.clientX, e.clientY)); });
window.addEventListener('pointerup', () => { if (!dragging) return; dragging = false; const w = wordOf(path); const p = path.slice(); path = []; drawGrid(); submit(w, p); });
// typing: find a path through the grid for the typed word
function findPath(word) {
  const walk = (k, p) => { if (k === word.length) return p; for (const i of (k ? neighbours(p[p.length - 1]) : [...Array(16).keys()])) if (!p.includes(i) && grid[i] === word[k]) { const r = walk(k + 1, p.concat(i)); if (r) return r; } return null; };
  return walk(0, []);
}
$('type-form').addEventListener('submit', (e) => {
  e.preventDefault();
  if (phase !== 'playing') return;
  const w = $('type-input').value.toLowerCase().replace(/[^a-z]/g, '');
  $('type-input').value = '';
  const p = findPath(w);
  if (!p) { showCurrent(`${w} — not in the grid`, 'bad'); return; }
  submit(w, p);
});
function renderFound() {
  $('found').textContent = '';
  for (const w of found.slice().reverse()) { const s = document.createElement('span'); s.textContent = w; $('found').appendChild(s); }
  $('my-score').textContent = `${score} point${score === 1 ? '' : 's'}`;
  $('my-count').textContent = `${found.length} word${found.length === 1 ? '' : 's'}`;
}
function setPhase(p) {
  phase = p;
  $('lobby').classList.toggle('hidden', p === 'playing' || p === 'countdown');
  $('type-form').classList.toggle('hidden', p !== 'playing');
  $('start-btn').textContent = p === 'over' ? 'Play again' : 'Start a round';
}
function runTimer() {
  clearInterval(tick);
  const upd = () => { const s = Math.max(0, Math.ceil((endsAt - Date.now()) / 1000)); $('timer').textContent = `⏱ ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
  upd(); tick = setInterval(upd, 250);
}
function renderResults(d) {
  const body = $('results-body'); body.textContent = '';
  d.results.forEach((r, i) => {
    const div = document.createElement('div'); div.className = 'res-player';
    const head = document.createElement('div'); head.innerHTML = '';
    head.append(`${i === 0 && r.score > 0 ? '🥇 ' : ''}${r.name}${r.id === myId ? ' (you)' : ''} — `);
    const b = document.createElement('b'); b.textContent = `${r.score} pts`; head.appendChild(b);
    const words = document.createElement('div'); words.className = 'res-words';
    r.words.forEach((x, k) => { const s = document.createElement('span'); if (x.unique) s.className = 'u'; s.textContent = `${x.w}${x.unique ? '★' : ''}`; words.appendChild(s); if (k < r.words.length - 1) words.append(', '); });
    if (!r.words.length) words.textContent = 'No words this time.';
    div.append(head, words); body.appendChild(div);
  });
  const miss = document.createElement('div'); miss.className = 'res-words';
  miss.textContent = d.missed.length ? `Longest words nobody found: ${d.missed.join(', ')} (${d.total} words were hiding in the grid)` : `You found them all! (${d.total})`;
  body.appendChild(miss);
  if (d.results.length > 1) { const note = document.createElement('div'); note.className = 'res-words'; note.textContent = '★ = only you found it (+1 point)'; body.appendChild(note); }
  $('results').classList.remove('hidden');
}
$('start-btn').addEventListener('click', () => send({ type: 'wh-start' }));
$('invite-btn').addEventListener('click', (e) => {
  send({ type: 'game-invite', game: 'wordhunt', code: roomCode, name: myName });
  const b = e.currentTarget; b.disabled = true; b.textContent = '📣 Invite sent!';
  setTimeout(() => { b.disabled = false; b.textContent = '📣 Invite the chat room'; }, 30000);
});
function renderLeaderboard(scores) {
  const el = $('leaderboard'); el.textContent = '';
  if (!scores.length) { const li = document.createElement('li'); li.className = 'muted'; li.textContent = 'No scores yet — be the first!'; el.appendChild(li); return; }
  for (const s of scores) { const li = document.createElement('li'); li.append(s.name); const m = document.createElement('span'); m.className = 'pts'; m.textContent = `${s.score} pts`; li.appendChild(m); el.appendChild(li); }
}
function connect() {
  if (!roomCode) { $('status').textContent = 'Open Word Hunt from a chat room to play.'; $('start-btn').disabled = true; drawGrid(); return; }
  const sock = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}`);
  ws = sock;
  sock.addEventListener('open', () => sock.send(JSON.stringify({ type: 'wh-join', code: roomCode, name: myName, accountToken: localStorage.getItem('valk-account-token') })));
  sock.addEventListener('message', (ev) => {
    if (ws !== sock) return;
    let d; try { d = JSON.parse(ev.data); } catch { return; }
    switch (d.type) {
      case 'wh-init':
        myId = d.id; send({ type: 'wh-leaderboard' });
        if (!d.ready) { $('status').textContent = 'Word Hunt is resting right now — try again later.'; $('start-btn').disabled = true; }
        if (d.phase === 'playing') { grid = d.grid; endsAt = d.endsAt; setPhase('playing'); runTimer(); $('status').textContent = 'A round is on — jump in!'; }
        else { setPhase(d.phase === 'over' ? 'over' : 'lobby'); $('status').textContent = 'Press Start when everyone’s here.'; }
        drawGrid(); renderFound();
        break;
      case 'wh-players': {
        const el = $('players'); el.textContent = '';
        for (const p of d.players) { const li = document.createElement('li'); li.textContent = `${p.name}${p.id === myId ? ' (you)' : ''}${phase === 'playing' ? ` — ${p.count} word${p.count === 1 ? '' : 's'}` : ''}`; el.appendChild(li); }
        break;
      }
      case 'wh-countdown': {
        setPhase('countdown'); grid = null; found.length = 0; score = 0; renderFound(); drawGrid(); $('results').classList.add('hidden');
        let n = Math.ceil(d.ms / 1000);
        $('status').textContent = `${d.by} started a round…`; $('timer').textContent = '';
        clearInterval(countdownTick);
        countdownTick = setInterval(() => { showCurrent(n > 0 ? String(n) : ''); n--; if (n < 0) clearInterval(countdownTick); }, 1000);
        showCurrent(String(n));
        break;
      }
      case 'wh-go':
        clearInterval(countdownTick);
        grid = d.grid; endsAt = d.endsAt; setPhase('playing'); runTimer(); drawGrid(); showCurrent('GO!', 'ok');
        $('status').textContent = `${d.total} words are hiding in here!`;
        break;
      case 'wh-word-result':
        if (d.result === 'ok') { found.push(d.word); score += d.pts; renderFound(); showCurrent(`${d.word} +${d.pts}`, 'ok'); }
        else showCurrent(`${d.word} — ${({ again: 'already found', unknown: 'not a word we know', path: 'letters must touch', short: 'too short' })[d.result] || 'nope'}`, 'bad');
        break;
      case 'wh-over':
        setPhase('over'); clearInterval(tick); $('timer').textContent = "⏱ Time's up!"; path = []; drawGrid(); renderResults(d); send({ type: 'wh-leaderboard' });
        $('status').textContent = 'Round over!';
        break;
      case 'wh-leaderboard-result': renderLeaderboard(d.scores || []); break;
      case 'wh-full': $('status').textContent = 'This game is full right now.'; break;
      case 'wh-join-error': $('status').textContent = d.message || "Couldn't join"; break;
      default: break;
    }
  });
  sock.addEventListener('close', () => { if (ws !== sock) return; ws = null; setTimeout(connect, 1500); });
}
window.addEventListener('beforeunload', () => send({ type: 'wh-leave' }));
window.__wordhunt = { get grid() { return grid && grid.join(''); }, findPath, get phase() { return phase; }, get found() { return found.slice(); }, submitTyped(w) { $('type-input').value = w; $('type-form').requestSubmit(); } };
drawGrid();
connect();
