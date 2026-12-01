// ☃️ Snowball Duel — the server keeps both picks secret until the round resolves.
const params = new URLSearchParams(location.search);
const roomCode = params.get('room');
const myName = (params.get('name') || 'Player').slice(0, 30);
if (roomCode) document.getElementById('back-link').href = `index.html?room=${encodeURIComponent(roomCode)}&name=${encodeURIComponent(myName)}`;
const $ = (id) => document.getElementById(id);
const LANES = ['Left', 'Middle', 'Right'];

let ws = null, myId = null, st = null, timerTick = null;
let aim = null, stand = null, sentRound = 0, shownRound = 0, revealUntil = 0, revealTimer = null;
const REVEAL_MS = 1800;
function send(m) { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m)); }
function me() { return st && st.players.find((p) => p.id === myId); }
function opp() { const mine = me(); return st && st.players.find((p) => p !== mine && (mine || p !== st.players[0])); }
function hearts(n) { return `🎯 ${n} / 3`; }
function setStatus(text, withTimer) {
  $('status').textContent = text;
  clearInterval(timerTick);
  if (withTimer && st && st.roundEndsAt) {
    const t = document.createElement('span'); t.className = 'timer'; $('status').appendChild(t);
    const tick = () => { t.textContent = `⏱ ${Math.max(0, Math.ceil((st.roundEndsAt - Date.now()) / 1000))}s`; };
    tick(); timerTick = setInterval(tick, 500);
  }
}
function laneButtons(el, kind, selected, enabled) {
  el.textContent = '';
  for (let i = 0; i < 3; i++) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'lane'; b.dataset.i = String(i);
    const icon = document.createElement('span');
    icon.textContent = kind === 'aim' ? (selected === i ? '🎯' : '') : (selected === i ? '🧍' : '');
    const label = document.createElement('small'); label.textContent = LANES[i];
    b.append(icon, label);
    if (selected === i) b.classList.add(kind);
    b.disabled = !enabled;
    b.setAttribute('aria-pressed', String(selected === i));
    b.setAttribute('aria-label', `${kind === 'aim' ? 'Throw at' : 'Stand in'} the ${LANES[i].toLowerCase()} lane`);
    b.addEventListener('click', () => { if (kind === 'aim') aim = i; else stand = i; render(); });
    el.appendChild(b);
  }
}
// Show where everyone stood and threw last round, with flying snowballs.
function showReveal() {
  const mine = me(); const them = opp();
  if (!st.last || !mine || !them) return;
  const pm = st.last.picks.find((p) => p.id === mine.id); const po = st.last.picks.find((p) => p.id === them.id);
  if (!pm || !po) return;
  const top = $('opp-lanes').children; const bottom = $('my-lanes').children;
  for (let i = 0; i < 3; i++) { top[i].firstChild.textContent = po.stand === i ? '🧍' : ''; bottom[i].firstChild.textContent = pm.stand === i ? '🧍' : ''; }
  const ballUp = document.createElement('span'); ballUp.className = 'ball'; ballUp.textContent = '⚪'; top[pm.throw].appendChild(ballUp);
  const ballDown = document.createElement('span'); ballDown.className = 'ball down'; ballDown.textContent = '⚪'; bottom[po.throw].appendChild(ballDown);
  if (pm.hit) top[pm.throw].classList.add('hit');
  if (po.hit) bottom[po.throw].classList.add('hit');
}
function render() {
  if (!st) return;
  const mine = me(); const them = opp();
  $('opp-name').textContent = them ? them.name : 'Waiting for a player…';
  $('my-name').textContent = mine ? `You (${mine.name})` : 'You';
  $('opp-hits').textContent = them ? hearts(them.hits) : '';
  $('my-hits').textContent = mine ? hearts(mine.hits) : '';
  const newRound = st.round !== shownRound;
  // hold last round's reveal on screen for a moment before the next pick
  if (newRound && st.last && st.last.round === st.round - 1 && st.round > 1) {
    revealUntil = Date.now() + REVEAL_MS;
    clearTimeout(revealTimer); revealTimer = setTimeout(render, REVEAL_MS + 20);
  }
  const revealing = Date.now() < revealUntil || st.phase === 'over';
  const playing = st.phase === 'playing' && mine;
  const waiting = playing && sentRound === st.round;
  const canPick = playing && !waiting && !revealing;
  laneButtons($('opp-lanes'), 'aim', canPick ? aim : null, canPick);
  laneButtons($('my-lanes'), 'stand', canPick ? stand : null, canPick);
  if (st.last && revealing) showReveal();
  $('throw-btn').classList.toggle('hidden', !playing);
  $('throw-btn').disabled = !(canPick && aim !== null && stand !== null);
  $('pick-help').classList.toggle('hidden', !canPick);
  $('field').classList.toggle('revealing', revealing && !!st.last);
  $('lobby').classList.toggle('hidden', st.phase === 'playing');
  $('start-btn').textContent = st.phase === 'over' ? 'Play again' : 'Start game';
  $('bot-btn').textContent = st.hasBot ? '✖ Remove the bot' : '🤖 Play vs Valk Bot';
  $('bot-btn').classList.toggle('hidden', !st.hasBot && st.players.length >= 2);
  if (st.phase === 'lobby') setStatus(st.players.length < 2 ? 'Waiting for a second player… invite the room, or play Valk Bot!' : st.hasBot ? 'Ready to play Valk Bot (practice) — press Start!' : 'Ready — press Start!');
  else if (st.phase === 'playing') {
    let t = '';
    if (st.last && st.last.round === st.round - 1 && mine && them) {
      const pm = st.last.picks.find((p) => p.id === mine.id); const po = st.last.picks.find((p) => p.id === them.id);
      if (pm && po) t = pm.hit && po.hit ? '💥 You both got hit! ' : pm.hit ? '🎯 Direct hit! ' : po.hit ? '😵 You got hit! ' : '💨 Both missed! ';
    }
    if (!mine) t += `Watching round ${st.round}`;
    else if (revealing) t += 'Next round…';
    else if (waiting) t += them && them.ready ? 'Throwing…' : `Waiting for ${them ? them.name : 'the other player'}…`;
    else t += `Round ${st.round} — aim, stand, throw!`;
    setStatus(t, !!mine);
  } else {
    const w = st.players.find((p) => p.id === st.winner);
    setStatus(!w ? 'Game over' : mine && w.id === mine.id ? `🎉 You win ${w.hits}–${them ? them.hits : 0}!` : `🏆 ${w.name} wins!`);
  }
  if (newRound) { shownRound = st.round; if (st.phase === 'playing') { aim = null; stand = null; } }
}
$('throw-btn').addEventListener('click', () => {
  if (!st || aim === null || stand === null) return;
  sentRound = st.round;
  send({ type: 'sb-pick', round: st.round, throw: aim, stand });
  render();
});
$('start-btn').addEventListener('click', () => send({ type: 'sb-start' }));
$('bot-btn').addEventListener('click', () => send({ type: st && st.hasBot ? 'sb-remove-bot' : 'sb-add-bot' }));
$('invite-btn').addEventListener('click', (e) => {
  send({ type: 'game-invite', game: 'snowball', code: roomCode, name: myName });
  const b = e.currentTarget; b.disabled = true; b.textContent = '📣 Invite sent!';
  setTimeout(() => { b.disabled = false; b.textContent = '📣 Invite the chat room'; }, 30000);
});
function renderLeaderboard(scores) {
  const el = $('leaderboard'); el.textContent = '';
  if (!scores.length) { const li = document.createElement('li'); li.className = 'muted'; li.textContent = 'No winners yet — be the first!'; el.appendChild(li); return; }
  for (const s of scores) { const li = document.createElement('li'); li.append(s.name); const m = document.createElement('span'); m.className = 'pts'; m.textContent = `${s.score} win${s.score === 1 ? '' : 's'}`; li.appendChild(m); el.appendChild(li); }
}
function connect() {
  if (!roomCode) { setStatus('Open Snowball Duel from a chat room to play.'); $('start-btn').disabled = true; return; }
  const sock = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}`);
  ws = sock;
  sock.addEventListener('open', () => sock.send(JSON.stringify({ type: 'sb-join', code: roomCode, name: myName, accountToken: localStorage.getItem('valk-account-token') })));
  sock.addEventListener('message', (ev) => {
    if (ws !== sock) return;
    let d; try { d = JSON.parse(ev.data); } catch { return; }
    if (d.type === 'sb-init') { myId = d.id; send({ type: 'sb-leaderboard' }); }
    else if (d.type === 'sb-state') {
      const was = st && st.phase;
      if (was !== 'playing' && d.phase === 'playing') { sentRound = 0; shownRound = 0; aim = null; stand = null; }
      st = d; render();
      if (d.phase === 'over' && was === 'playing') send({ type: 'sb-leaderboard' });
    }
    else if (d.type === 'sb-leaderboard-result') renderLeaderboard(d.scores || []);
    else if (d.type === 'sb-error') setStatus(d.message || 'Something went wrong');
    else if (d.type === 'sb-full') { setStatus('This game is full right now.'); $('start-btn').disabled = true; }
    else if (d.type === 'sb-join-error') { setStatus(d.message || "Couldn't join"); $('start-btn').disabled = true; }
  });
  sock.addEventListener('close', () => { if (ws !== sock) return; ws = null; setTimeout(connect, 1500); });
}
window.addEventListener('beforeunload', () => send({ type: 'sb-leave' }));
window.__snowball = { get state() { return st; }, get myId() { return myId; }, pick(a, s) { aim = a; stand = s; render(); $('throw-btn').click(); } };
connect();
