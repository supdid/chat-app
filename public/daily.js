// Valk Daily — three puzzles a day, same for everyone. Answers arrive as SHA-256 fingerprints;
// we hash what you type (same normalising as the server: lowercase letters/digits only).
const params = new URLSearchParams(location.search);
const roomCode = params.get('room');
const myName = (params.get('name') || '').slice(0, 30);
const backLink = document.getElementById('back-link');
if (roomCode) backLink.href = `index.html?room=${encodeURIComponent(roomCode)}&name=${encodeURIComponent(myName)}`;
const $ = (id) => document.getElementById(id);
const KEY = 'valk-daily';

let daily = null;
let index = 0;
let marks = [];
let tries = 0;
let startedAt = 0;
let tick = null;

function load() { try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch { return {}; } }
function save(d) { try { localStorage.setItem(KEY, JSON.stringify(d)); } catch { /* ignore */ } }
function norm(s) { return String(s).toLowerCase().replace(/[^a-z0-9]/g, ''); }
async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function fmt(secs) { return `${Math.floor(secs / 60)}:${String(Math.floor(secs % 60)).padStart(2, '0')}`; }
function dayBefore(date) { const d = new Date(`${date}T00:00:00Z`); d.setUTCDate(d.getUTCDate() - 1); return d.toISOString().slice(0, 10); }

function showPuzzle() {
  const p = daily.puzzles[index];
  $('puzzle').classList.remove('hidden');
  $('p-title').textContent = p.title;
  $('p-prompt').textContent = p.prompt;
  $('p-hint').textContent = p.hint;
  $('progress').textContent = `Puzzle ${index + 1} of ${daily.puzzles.length}`;
  $('tries').textContent = '';
  tries = 0;
  const input = $('answer');
  input.value = '';
  input.focus();
}

function next(mark) {
  marks.push(mark);
  index++;
  const st = load();
  st.progress = { date: daily.date, index, marks, startedAt };
  save(st);
  if (index >= daily.puzzles.length) finish();
  else showPuzzle();
}

function shareText(res) {
  return `📅 Valk Daily #${daily.number}: ${res.marks.join('')} in ${fmt(res.secs)}${res.streak > 1 ? ` 🔥${res.streak}` : ''}`;
}

function finish() {
  clearInterval(tick);
  const secs = Math.round((Date.now() - startedAt) / 1000);
  const st = load();
  const streak = st.lastDate === dayBefore(daily.date) ? (st.streak || 0) + 1 : 1;
  const res = { marks, secs, streak };
  st.results = st.results || {};
  st.results[daily.date] = res;
  st.lastDate = daily.date;
  st.streak = streak;
  st.best = Math.max(st.best || 0, streak);
  delete st.progress;
  save(st);
  showDone(res);
  roomBoard(res, true);
}

// Post today's result to the room's board (once), then show who else did it today.
let boardWs = null;
function roomBoard(res, submit) {
  if (!roomCode) return;
  try { boardWs = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}`); } catch { return; }
  boardWs.addEventListener('open', () => {
    const right = res.marks.filter((m) => m === '✅').length;
    boardWs.send(JSON.stringify(submit
      ? { type: 'daily-submit', code: roomCode, name: myName || 'Player', date: daily.date, right, secs: Math.max(1, res.secs), accountToken: localStorage.getItem('valk-account-token') }
      : { type: 'daily-board', code: roomCode }));
  });
  boardWs.addEventListener('message', (ev) => {
    let d; try { d = JSON.parse(ev.data); } catch { return; }
    if (d.type !== 'daily-board') return;
    const list = $('room-board-list'); list.textContent = '';
    for (const r of d.rows) {
      const li = document.createElement('li');
      li.textContent = `${r.name} — ${'✅'.repeat(r.right)}${'❌'.repeat(3 - r.right)} in ${fmt(r.secs)}`;
      if (r.name === myName) li.className = 'me';
      list.appendChild(li);
    }
    $('room-board').classList.toggle('hidden', !d.rows.length);
    boardWs.close();
  });
}

function showDone(res) {
  $('puzzle').classList.add('hidden');
  $('done').classList.remove('hidden');
  $('progress').textContent = 'Done for today!';
  $('timer').textContent = fmt(res.secs);
  $('done-marks').textContent = res.marks.join('');
  const right = res.marks.filter((m) => m === '✅').length;
  $('done-line').textContent = right === 3 ? `🎉 All 3 in ${fmt(res.secs)}!` : `${right} of 3 in ${fmt(res.secs)}`;
  const st = load();
  $('streak').textContent = `🔥 ${res.streak}-day streak${st.best > res.streak ? ` (best ${st.best})` : ''}`;
  const text = shareText(res);
  $('copy-btn').onclick = async () => {
    try { await navigator.clipboard.writeText(text); $('copy-btn').textContent = '✅ Copied!'; } catch { $('copy-btn').textContent = text; }
  };
  if (roomCode) {
    $('share-chat').classList.remove('hidden');
    $('share-chat').onclick = () => { location.href = `index.html?room=${encodeURIComponent(roomCode)}&name=${encodeURIComponent(myName)}&prefill=${encodeURIComponent(text)}`; };
  }
  const updateNext = () => {
    const ms = daily.nextAt - Date.now();
    if (ms <= 0) { $('next').textContent = 'A new Daily is ready — refresh!'; return; }
    $('next').textContent = `Next Daily in ${Math.floor(ms / 3600000)}h ${Math.floor((ms % 3600000) / 60000)}m`;
  };
  updateNext();
  setInterval(updateNext, 30000);
  fetch(`/api/daily/answers?date=${dayBefore(daily.date)}`).then((r) => (r.ok ? r.json() : null)).then((d) => {
    if (!d) return;
    $('yesterday').classList.remove('hidden');
    $('yesterday-body').textContent = d.answers.map((a, i) => `${['🔤', '🧩', '🏳️'][i]} ${a}`).join('   ');
  }).catch(() => {});
}

$('answer-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('answer');
  const guess = norm(input.value);
  if (!guess) return;
  const h = await sha256(`valk-daily|${guess}`);
  if (daily.puzzles[index].hashes.includes(h)) { next('✅'); return; }
  tries++;
  input.classList.remove('wrong'); void input.offsetWidth; input.classList.add('wrong');
  $('tries').textContent = `Not quite — ${tries} ${tries === 1 ? 'try' : 'tries'}`;
  input.select();
});
$('skip-btn').addEventListener('click', () => next('❌'));

(async () => {
  try {
    const r = await fetch('/api/daily');
    daily = await r.json();
  } catch {
    $('error').textContent = "Couldn't load today's puzzles — check your connection.";
    $('error').classList.remove('hidden');
    return;
  }
  $('title').textContent = `📅 Valk Daily #${daily.number}`;
  const st = load();
  if (st.results && st.results[daily.date]) { showDone(st.results[daily.date]); roomBoard(st.results[daily.date], false); return; }
  if (st.progress && st.progress.date === daily.date) { index = st.progress.index; marks = st.progress.marks; startedAt = st.progress.startedAt; }
  else { startedAt = Date.now(); }
  tick = setInterval(() => { $('timer').textContent = fmt((Date.now() - startedAt) / 1000); }, 500);
  if (index >= daily.puzzles.length) finish(); else showPuzzle();
})();
window.__daily = { get daily() { return daily; } };
