// ⌨️ Key Academy — touch-typing lessons that unlock one by one. Solo, client-side; best WPM
// (from lessons typed at 90%+ accuracy) goes to the room leaderboard via the arcade protocol.
const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const roomCode = params.get('room');
const myName = (params.get('name') || 'Player').slice(0, 30);
if (roomCode) $('back-link').href = `index.html?room=${encodeURIComponent(roomCode)}`;

// ---------- keyboard + fingers ----------
const ROWS = [
  ['`', '1', '2', '3', '4', '5', '6', '7', '8', '9', '0', '-', '='],
  ['q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p', '[', ']'],
  ['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l', ';', "'"],
  ['z', 'x', 'c', 'v', 'b', 'n', 'm', ',', '.', '/'],
];
const FINGER_KEYS = {
  lp: '`1qaz', lr: '2wsx', lm: '3edc', li: '45rtfgvb',
  ri: '67yuhjnm', rm: '8ik,', rr: '9ol.', rp: "0-=p[];'/",
};
const FINGER_NAMES = {
  lp: 'left pinky', lr: 'left ring finger', lm: 'left middle finger', li: 'left index finger',
  ri: 'right index finger', rm: 'right middle finger', rr: 'right ring finger', rp: 'right pinky', th: 'thumb',
};
const FINGER_OF = { ' ': 'th' };
for (const [f, keys] of Object.entries(FINGER_KEYS)) for (const k of keys) FINGER_OF[k] = f;
const SHIFTED = { '~': '`', '!': '1', '@': '2', '#': '3', $: '4', '%': '5', '^': '6', '&': '7', '*': '8', '(': '9', ')': '0', _: '-', '+': '=', '{': '[', '}': ']', ':': ';', '"': "'", '<': ',', '>': '.', '?': '/' };
// Which physical key a character lives on, and whether it needs Shift.
function keyFor(ch) {
  if (ch >= 'A' && ch <= 'Z') return { key: ch.toLowerCase(), shift: true };
  if (SHIFTED[ch]) return { key: SHIFTED[ch], shift: true };
  return { key: ch, shift: false };
}
const HOME_KEYS = new Set(['f', 'j']);

// ---------- words + sentences (common, kid-friendly) ----------
const WORDS = (
  'a as ask asks add adds all ad dad sad lad had has gas lag flag flags glad half hall fall falls salad flask ' +
  'shall dash flash slash sash gal gals jag lass alas glass ash hash lash fad fads gaff ' +
  'the to of and in is it you that he was for on are with his they at be this have from or one by word but not what ' +
  'were we when your can said there use an each which she do how their if will up other about out many then them ' +
  'these so some her would make like him into time look two more write go see number no way could people my than ' +
  'first water been call who oil its now find long down day did get come made may part over new sound take only ' +
  'little work know place year live me back give most very after thing our just name good sentence man think say ' +
  'great where help through much before line right too mean old any same tell boy follow came want show also around ' +
  'form three small set put end does another well large must big even such because turn here why ask went men read ' +
  'need land different home us move try kind hand picture again change off play spell air away animal house point ' +
  'page letter mother answer found study still learn should world high every near add food between own below country ' +
  'plant last school father keep tree never start city earth eye light thought head under story saw left few while ' +
  'along might close something seem next hard open example begin life always those both paper together got group ' +
  'often run important until children side feet car mile night walk white sea began grow took river four carry state ' +
  'once book hear stop without second later miss idea enough eat face watch far real almost let above girl sometimes ' +
  'mountain cut young talk soon list song being leave family friend fun game happy jump quick lazy fox dog cat ' +
  'red green blue yellow pizza snow winter jolly fresh juicy quiz zoo zebra jazz fizz buzz puzzle wizard maze ' +
  'keyboard type fast slow key keys star stars level rocket planet galaxy dragon castle robot ninja pixel'
).split(' ');
const SENTENCES = [
  'The quick brown fox jumps over the lazy dog.',
  'Practice a little every day and you will get faster.',
  'Keep your eyes on the screen, not on your hands.',
  'My friend and I built a giant snow fort after school.',
  'The robot danced while the dragon played the drums.',
  'A good typist uses all ten fingers.',
  'We ate pizza and watched a movie about space.',
  'The zebra and the giraffe were best friends at the zoo.',
  'Every star in the sky has a story to tell.',
  'Jump high, run fast, and never give up.',
  'The wizard found a map that led to a hidden castle.',
  'Rain fell on the roof as the kids read their books.',
  'Our team won the game in the very last second.',
  'Six puzzled penguins slid across the frozen lake.',
  'Bring a jacket because it is cold outside today.',
];
const NUMBER_SENTENCES = [
  'There are 7 days in a week and 12 months in a year.',
  'I scored 250 points in level 3.',
  'The bus leaves at 8 and gets back at 4.',
  'We need 2 eggs, 3 apples and 10 cookies.',
  'My room number is 1409 and the code is 5862.',
  'A soccer team has 11 players on the field.',
  'In 2026 I read 30 books and ran 100 miles.',
];
const PUNCT_SENTENCES = {
  qe: ['Are you ready? Let us go!', 'What time is it? It is late!', 'Can you hear me? Yes, I can!', 'Is it snowing? Wow, it is!'],
  quote: ["Don't stop now.", 'She said, "Keep going!"', "It's my turn, isn't it?", '"Hello," said the robot.', "We're almost there, aren't we?"],
  misc: ['Bring three things: a pen, a book and a snack.', 'The game (the new one) starts soon.', 'It was a well-known, long-lost map.', 'Note: be kind - always.'],
};

// ---------- lessons ----------
// kind: 'keys' drills newly added keys; 'words' uses only letters learned so far; others are special.
const UNITS = [
  { name: 'Home row', icon: '🏠', target: 10, lessons: [
    { title: 'F and J', add: 'fj', kind: 'keys' },
    { title: 'D and K', add: 'dk', kind: 'keys' },
    { title: 'S and L', add: 'sl', kind: 'keys' },
    { title: 'A and ;', add: 'a;', kind: 'keys' },
    { title: 'G and H', add: 'gh', kind: 'keys' },
    { title: 'Home row words', kind: 'words' },
  ] },
  { name: 'Top row', icon: '⬆️', target: 12, lessons: [
    { title: 'E and I', add: 'ei', kind: 'keys' },
    { title: 'R and U', add: 'ru', kind: 'keys' },
    { title: 'T and Y', add: 'ty', kind: 'keys' },
    { title: 'W and O', add: 'wo', kind: 'keys' },
    { title: 'Q and P', add: 'qp', kind: 'keys' },
    { title: 'Top row words', kind: 'words' },
  ] },
  { name: 'Bottom row', icon: '⬇️', target: 14, lessons: [
    { title: 'V and M', add: 'vm', kind: 'keys' },
    { title: 'C and ,', add: 'c,', kind: 'keys' },
    { title: 'X and .', add: 'x.', kind: 'keys' },
    { title: 'B and N', add: 'bn', kind: 'keys' },
    { title: 'Z and /', add: 'z/', kind: 'keys' },
    { title: 'All the letters', kind: 'words' },
  ] },
  { name: 'Capitals', icon: '🔠', target: 15, lessons: [
    { title: 'Shift keys', kind: 'caps' },
    { title: 'Names and places', kind: 'caps2' },
    { title: 'Real sentences', kind: 'sentences' },
  ] },
  { name: 'Numbers', icon: '🔢', target: 15, lessons: [
    { title: '1 2 3 4 5', add: '12345', kind: 'digits' },
    { title: '6 7 8 9 0', add: '67890', kind: 'digits' },
    { title: 'Numbers in sentences', kind: 'numsent' },
  ] },
  { name: 'Punctuation', icon: '❗', target: 16, lessons: [
    { title: '? and !', kind: 'punct', set: 'qe' },
    { title: "' and \"", kind: 'punct', set: 'quote' },
    { title: ': ( ) -', kind: 'punct', set: 'misc' },
    { title: 'Paragraph challenge', kind: 'paragraph' },
  ] },
];
const LESSONS = [];
{
  let letters = '';
  UNITS.forEach((u, ui) => u.lessons.forEach((l, li) => {
    if (l.add && l.kind === 'keys') letters += l.add;
    LESSONS.push({ ...l, unit: ui, index: LESSONS.length, id: `${ui}-${li}`, letters, target: u.target });
  }));
}

// Seeded RNG so a lesson's text is the same each try (fair for beating your own stars).
function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; return ((s >>> 0) % 100000) / 100000; };
}
const pick = (r, arr) => arr[Math.floor(r() * arr.length)];
function wordsFrom(letters) {
  const set = new Set(letters.replace(/[^a-z]/g, ''));
  return [...new Set(WORDS)].filter((w) => [...w].every((c) => set.has(c)));
}
function capitalize(w) { return w[0].toUpperCase() + w.slice(1); }
function shuffle(r, arr) { const a = arr.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }

function buildText(lesson, seed) {
  const r = rng(seed ?? (lesson.index + 1) * 7919);
  const out = [];
  const fill = (fn, max = 150) => { while (out.join(' ').length < max) out.push(fn()); };
  switch (lesson.kind) {
    case 'keys': {
      const add = [...lesson.add];
      const all = [...new Set(lesson.letters)];
      for (const k of add) out.push(k.repeat(3));
      out.push(add.join(''), add.slice().reverse().join(''));
      for (let i = 0; i < 4; i++) out.push(Array.from({ length: 3 }, () => pick(r, add)).join(''));
      const words = wordsFrom(lesson.letters).filter((w) => add.some((k) => w.includes(k)));
      fill(() => {
        if (words.length >= 3 && r() < 0.5) return pick(r, words);
        const len = 2 + Math.floor(r() * 3);
        return Array.from({ length: len }, () => (r() < 0.5 ? pick(r, add) : pick(r, all))).join('');
      }, 140);
      break;
    }
    case 'words': {
      const words = wordsFrom(lesson.letters);
      fill(() => pick(r, words), 170);
      break;
    }
    case 'caps': {
      const words = WORDS.filter((w) => w.length > 2);
      fill(() => (r() < 0.6 ? capitalize(pick(r, words)) : pick(r, words)), 150);
      break;
    }
    case 'caps2': {
      const names = ['Sam', 'Maya', 'Leo', 'Zoe', 'Omar', 'Ava', 'Jack', 'Ivy', 'Paris', 'Tokyo', 'Texas', 'Ohio', 'Mars', 'Friday', 'December', 'London', 'Kenya', 'Quinn', 'Rio', 'Nova'];
      fill(() => (r() < 0.55 ? pick(r, names) : pick(r, WORDS)), 150);
      break;
    }
    case 'sentences':
      return shuffle(r, SENTENCES).slice(0, 3).join(' ');
    case 'digits': {
      const d = [...lesson.add];
      for (const k of d) out.push(k.repeat(3));
      fill(() => (r() < 0.65 ? Array.from({ length: 2 + Math.floor(r() * 3) }, () => pick(r, d)).join('') : pick(r, WORDS)), 130);
      break;
    }
    case 'numsent':
      return shuffle(r, NUMBER_SENTENCES).slice(0, 3).join(' ');
    case 'punct':
      return shuffle(r, PUNCT_SENTENCES[lesson.set]).join(' ');
    case 'paragraph':
      return shuffle(r, SENTENCES.concat(PUNCT_SENTENCES.qe, NUMBER_SENTENCES)).slice(0, 5).join(' ');
    case 'weak': {
      const keys = lesson.keys;
      const words = WORDS.filter((w) => keys.some((k) => w.includes(k)));
      fill(() => (r() < 0.4 || !words.length ? Array.from({ length: 3 }, () => pick(r, keys)).join('') : pick(r, words)), 160);
      break;
    }
    default:
      fill(() => pick(r, WORDS));
  }
  return out.join(' ');
}

// ---------- saved progress ----------
const SAVE_KEY = 'valk-keyacademy';
let save = { stars: {}, wpm: {}, missed: {} };
try { save = { ...save, ...JSON.parse(localStorage.getItem(SAVE_KEY) || '{}') }; } catch { /* fresh start */ }
const persist = () => { try { localStorage.setItem(SAVE_KEY, JSON.stringify(save)); } catch { /* storage full/blocked */ } };
const isUnlocked = (i) => i === 0 || (save.stars[LESSONS[i - 1].id] || 0) >= 1;

// ---------- lesson map ----------
function renderMap() {
  const units = $('units');
  units.textContent = '';
  let totalStars = 0, done = 0, best = 0;
  for (const l of LESSONS) {
    totalStars += save.stars[l.id] || 0;
    if (save.stars[l.id]) done++;
    best = Math.max(best, save.wpm[l.id] || 0);
  }
  $('total-stars').textContent = `${totalStars} / ${LESSONS.length * 3} ⭐`;
  $('best-wpm').textContent = `Best: ${best} WPM`;
  $('done-count').textContent = `${done} / ${LESSONS.length} lessons done`;
  UNITS.forEach((u, ui) => {
    const sec = document.createElement('section');
    sec.className = 'unit';
    const h = document.createElement('h2');
    h.textContent = `${u.icon} ${u.name}`;
    const goal = document.createElement('span');
    goal.className = 'unit-goal';
    goal.textContent = `goal ${u.target} WPM`;
    h.appendChild(goal);
    const grid = document.createElement('div');
    grid.className = 'lesson-grid';
    for (const l of LESSONS.filter((x) => x.unit === ui)) {
      const btn = document.createElement('button');
      btn.type = 'button';
      const stars = save.stars[l.id] || 0;
      const open = isUnlocked(l.index);
      btn.className = 'lesson-tile' + (open ? '' : ' locked') + (stars ? ' done' : '') + (open && !stars ? ' current' : '');
      btn.disabled = !open;
      const num = document.createElement('span');
      num.className = 'lesson-num';
      num.textContent = open ? String(l.index + 1) : '🔒';
      const name = document.createElement('span');
      name.className = 'lesson-name';
      name.textContent = l.title;
      const st = document.createElement('span');
      st.className = 'lesson-stars';
      st.textContent = '★★★'.slice(0, stars) + '☆☆☆'.slice(0, 3 - stars);
      btn.append(num, name, st);
      if (save.wpm[l.id]) btn.title = `Best ${save.wpm[l.id]} WPM`;
      btn.addEventListener('click', () => startLesson(l));
      grid.appendChild(btn);
    }
    sec.append(h, grid);
    units.appendChild(sec);
  });
  renderWeakKeys();
}
function weakestKeys() {
  return Object.entries(save.missed)
    .filter(([k, n]) => n >= 3 && /^[a-z0-9;,./]$/.test(k))
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([k]) => k);
}
function renderWeakKeys() {
  const keys = weakestKeys();
  $('weak-panel').classList.toggle('hidden', keys.length < 2);
  const box = $('weak-keys');
  box.textContent = '';
  for (const k of keys) {
    const s = document.createElement('span');
    s.className = 'weak-key';
    s.textContent = k.toUpperCase();
    s.title = `missed ${save.missed[k]} times`;
    box.appendChild(s);
  }
}
$('weak-btn').addEventListener('click', () => {
  const keys = weakestKeys();
  if (keys.length) startLesson({ title: 'Practise weak keys', kind: 'weak', keys, id: 'weak', index: -1, target: 12 }, Date.now() % 100000);
});

// ---------- on-screen keyboard ----------
const keyEls = {};
function buildKeyboard() {
  const kb = $('keyboard');
  ROWS.forEach((row, ri) => {
    const rowEl = document.createElement('div');
    rowEl.className = `kb-row kb-row-${ri}`;
    if (ri === 3) rowEl.appendChild(makeKey('shiftL', 'Shift', 'lp wide'));
    for (const k of row) rowEl.appendChild(makeKey(k, k.toUpperCase(), FINGER_OF[k] + (HOME_KEYS.has(k) ? ' bump' : '')));
    if (ri === 3) rowEl.appendChild(makeKey('shiftR', 'Shift', 'rp wide'));
    kb.appendChild(rowEl);
  });
  const sp = document.createElement('div');
  sp.className = 'kb-row';
  sp.appendChild(makeKey(' ', 'space', 'th space'));
  kb.appendChild(sp);
}
function makeKey(id, label, cls) {
  const el = document.createElement('div');
  el.className = `key f-${cls}`;
  el.textContent = label;
  keyEls[id] = el;
  return el;
}
function highlightKey(ch) {
  for (const el of Object.values(keyEls)) el.classList.remove('next', 'wrong');
  if (ch == null) { $('finger-hint').textContent = '🎉 Done!'; return; }
  const { key, shift } = keyFor(ch);
  const f = FINGER_OF[key];
  if (keyEls[key]) keyEls[key].classList.add('next');
  let hint = `Use your <b>${FINGER_NAMES[f] || 'finger'}</b>`;
  if (shift) {
    const leftHand = f && f[0] === 'l';
    const shiftId = leftHand ? 'shiftR' : 'shiftL';
    keyEls[shiftId].classList.add('next');
    hint += ` + <b>${leftHand ? 'right' : 'left'} pinky</b> on Shift`;
  }
  $('finger-hint').innerHTML = `${hint} for <kbd>${ch === ' ' ? 'space' : escapeHtml(ch)}</kbd>`;
}
function flashWrong(ch) {
  const { key } = keyFor(ch);
  const el = keyEls[key];
  if (!el) return;
  el.classList.add('wrong');
  setTimeout(() => el.classList.remove('wrong'), 250);
}
const escapeHtml = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// ---------- typing ----------
let cur = null; // { lesson, text, pos, errors, wrongAt:Set, startedAt, missed:{} }
let liveTimer = null;
function startLesson(lesson, seed) {
  const text = buildText(lesson, seed);
  cur = { lesson, seed, text, pos: 0, errors: 0, wrongAt: new Set(), startedAt: 0, missed: {} };
  $('map-view').classList.add('hidden');
  $('results').classList.add('hidden');
  $('lesson-view').classList.remove('hidden');
  $('lesson-title').textContent = lesson.index >= 0 ? `${lesson.index + 1}. ${lesson.title}` : lesson.title;
  const box = $('text-box');
  box.textContent = '';
  // Words are wrapped so a line never breaks in the middle of one.
  let word = null;
  [...text].forEach((ch, i) => {
    if (!word) { word = document.createElement('span'); word.className = 'word'; box.appendChild(word); }
    const s = document.createElement('span');
    s.className = 'ch' + (ch === ' ' ? ' sp' : '');
    s.textContent = ch === ' ' ? ' ' : ch;
    s.id = `ch-${i}`;
    word.appendChild(s);
    if (ch === ' ') word = null;
  });
  updateCursor();
  updateLive();
  clearInterval(liveTimer);
  liveTimer = setInterval(updateLive, 500);
  $('catcher').value = '';
  $('catcher').focus();
  window.scrollTo(0, 0);
}
function updateCursor() {
  document.querySelectorAll('.ch.cursor').forEach((e) => e.classList.remove('cursor'));
  const el = $(`ch-${cur.pos}`);
  if (el) {
    el.classList.add('cursor');
    const box = $('text-box');
    const top = el.offsetTop - box.offsetTop;
    if (top > box.scrollTop + box.clientHeight - 50 || top < box.scrollTop) box.scrollTop = Math.max(0, top - 40);
  }
  highlightKey(cur.pos < cur.text.length ? cur.text[cur.pos] : null);
  $('progress-fill').style.width = `${(cur.pos / cur.text.length) * 100}%`;
}
function stats() {
  const ms = cur.startedAt ? Date.now() - cur.startedAt : 0;
  const mins = Math.max(ms, 1000) / 60000;
  const wpm = cur.startedAt ? Math.round(cur.pos / 5 / mins) : 0;
  const acc = cur.pos + cur.errors ? Math.round((cur.pos / (cur.pos + cur.errors)) * 100) : 100;
  return { wpm, acc, ms };
}
function updateLive() {
  if (!cur) return;
  const { wpm, acc } = stats();
  $('live-wpm').textContent = `${wpm} WPM`;
  $('live-acc').textContent = `${acc}%`;
}
function typeChar(ch) {
  if (!cur || cur.pos >= cur.text.length || !$('results').classList.contains('hidden')) return;
  if (!cur.startedAt) cur.startedAt = Date.now();
  $('tap-hint').classList.add('hidden');
  const want = cur.text[cur.pos];
  const el = $(`ch-${cur.pos}`);
  if (ch === want) {
    el.classList.add(cur.wrongAt.has(cur.pos) ? 'fixed' : 'ok');
    cur.pos++;
    updateCursor();
    if (cur.pos >= cur.text.length) finishLesson();
  } else {
    cur.errors++;
    cur.wrongAt.add(cur.pos);
    const k = keyFor(want).key;
    cur.missed[k] = (cur.missed[k] || 0) + 1;
    el.classList.remove('shake'); void el.offsetWidth; el.classList.add('bad', 'shake');
    flashWrong(ch);
  }
}
// A hidden input catches typing so phones/tablets get their keyboard too; every character it
// receives is checked and the box is cleared again.
$('catcher').addEventListener('input', () => {
  const v = $('catcher').value;
  $('catcher').value = '';
  for (const ch of v) typeChar(ch);
});
$('catcher').addEventListener('keydown', (e) => { if (e.key === 'Escape') quitLesson(); });
$('lesson-view').addEventListener('click', (e) => { if (!e.target.closest('button')) $('catcher').focus(); });
$('quit-btn').addEventListener('click', quitLesson);
function quitLesson() {
  clearInterval(liveTimer);
  cur = null;
  $('lesson-view').classList.add('hidden');
  $('results').classList.add('hidden');
  $('map-view').classList.remove('hidden');
  renderMap();
}

// ---------- results ----------
function starsFor(lesson, wpm, acc) {
  if (acc < 80) return 0;
  if (acc >= 96 && wpm >= lesson.target + 8) return 3;
  if (acc >= 90 && wpm >= lesson.target) return 2;
  return 1;
}
function finishLesson() {
  clearInterval(liveTimer);
  updateLive();
  const { wpm, acc, ms } = stats();
  const lesson = cur.lesson;
  const stars = starsFor(lesson, wpm, acc);
  for (const [k, n] of Object.entries(cur.missed)) save.missed[k] = (save.missed[k] || 0) + n;
  // Keys typed cleanly this time slowly earn their way off the weak list.
  for (const ch of new Set(cur.text)) {
    const k = keyFor(ch).key;
    if (!cur.missed[k] && save.missed[k]) save.missed[k] = Math.max(0, save.missed[k] - 1);
  }
  let newBest = false;
  if (lesson.index >= 0) {
    save.stars[lesson.id] = Math.max(save.stars[lesson.id] || 0, stars);
    if (acc >= 90 && wpm > (save.wpm[lesson.id] || 0)) { save.wpm[lesson.id] = wpm; newBest = true; }
  }
  persist();
  // Nobody really types faster than ~200 WPM, so anything above that isn't a real score.
  if (acc >= 90 && wpm > 0 && wpm <= 200) submitScore(wpm);

  $('res-stars').textContent = stars ? '⭐'.repeat(stars) + '☆'.repeat(3 - stars) : '😅';
  $('res-title').textContent = stars === 3 ? 'Perfect!' : stars === 2 ? 'Great job!' : stars === 1 ? 'Lesson passed!' : 'Almost — try again!';
  $('res-wpm').textContent = String(wpm);
  $('res-acc').textContent = `${acc}%`;
  $('res-time').textContent = ms >= 60000 ? `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s` : `${Math.round(ms / 1000)}s`;
  const goals = [];
  if (stars === 0) goals.push('Get 80% accuracy or more to pass. Slow down — accuracy first, speed comes later.');
  else if (stars === 1) goals.push(`For ⭐⭐: ${lesson.target} WPM with 90% accuracy.`);
  else if (stars === 2) goals.push(`For ⭐⭐⭐: ${lesson.target + 8} WPM with 96% accuracy.`);
  if (newBest) goals.push('🎉 New best for this lesson!');
  $('res-goal').textContent = goals.join(' ');
  const missedKeys = Object.entries(cur.missed).sort((a, b) => b[1] - a[1]).slice(0, 6);
  $('res-missed').textContent = missedKeys.length ? `Missed most: ${missedKeys.map(([k, n]) => `${k === ' ' ? 'space' : k.toUpperCase()} ×${n}`).join(', ')}` : '✨ No mistakes!';
  const next = LESSONS[lesson.index + 1];
  $('next-btn').classList.toggle('hidden', !(lesson.index >= 0 && next && isUnlocked(next.index)));
  $('results').classList.remove('hidden');
  (stars && !$('next-btn').classList.contains('hidden') ? $('next-btn') : $('retry-btn')).focus();
}
$('retry-btn').addEventListener('click', () => startLesson(cur.lesson, cur.lesson.kind === 'weak' ? Date.now() % 100000 : undefined));
$('next-btn').addEventListener('click', () => startLesson(LESSONS[cur.lesson.index + 1]));
$('map-btn').addEventListener('click', quitLesson);

// ---------- room leaderboard ----------
let ws = null;
let pendingScore = 0;
function send(m) { if (ws && ws.readyState === WebSocket.OPEN) { ws.send(JSON.stringify(m)); return true; } return false; }
function submitScore(wpm) {
  if (!roomCode) return;
  if (!send({ type: 'arcade-submit-score', score: wpm })) pendingScore = Math.max(pendingScore, wpm);
}
function renderLeaderboard(scores) {
  const el = $('leaderboard');
  el.textContent = '';
  if (!scores.length) { const li = document.createElement('li'); li.className = 'muted'; li.textContent = 'No scores yet — finish a lesson with 90%+ accuracy!'; el.appendChild(li); return; }
  for (const s of scores) { const li = document.createElement('li'); li.append(s.name); const m = document.createElement('span'); m.className = 'pts'; m.textContent = `${s.score} WPM`; li.appendChild(m); el.appendChild(li); }
}
function connect() {
  if (!roomCode) { $('leaderboard').innerHTML = '<li class="muted">Open from a chat room to compete with friends.</li>'; return; }
  const sock = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}`);
  ws = sock;
  sock.addEventListener('open', () => {
    sock.send(JSON.stringify({ type: 'arcade-join', code: roomCode, name: myName, game: 'keyacademy', accountToken: localStorage.getItem('valk-account-token') }));
    // the server ignores a score sent in the first few seconds after joining
    if (pendingScore) setTimeout(() => { if (pendingScore && send({ type: 'arcade-submit-score', score: pendingScore })) pendingScore = 0; }, 3500);
  });
  sock.addEventListener('message', (ev) => { let d; try { d = JSON.parse(ev.data); } catch { return; } if (d.type === 'arcade-leaderboard') renderLeaderboard(d.scores || []); });
  sock.addEventListener('close', () => { if (ws !== sock) return; ws = null; setTimeout(connect, 2000); });
}
window.addEventListener('beforeunload', () => send({ type: 'arcade-leave' }));

// test hooks
window.__keyacademy = { LESSONS, buildText, wordsFrom, startLesson, typeChar, get cur() { return cur; }, get save() { return save; } };

buildKeyboard();
renderMap();
connect();
