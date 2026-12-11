// "Hey Valk" voice assistant brain. The browser does the listening (wake word + speech-to-text)
// and the talking (speech synthesis); this module only turns a question's text into a short
// spoken-style answer. Order of tries: built-in skills (math, time, jokes, conversions…) →
// Claude if an ANTHROPIC_API_KEY is configured → free no-key lookups (weather via Open-Meteo,
// word meanings via dictionaryapi.dev, "who/what is" via Wikipedia) → a friendly "not sure".
'use strict';

const FETCH_TIMEOUT_MS = 6000;

async function getJson(url) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const r = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'ValkAssistant/1.0' } });
    if (!r.ok) return null;
    return await r.json();
  } catch (_) {
    return null;
  } finally {
    clearTimeout(t);
  }
}

const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

// ---------- math ----------
const NUM_WORDS = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17,
  eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70,
  eighty: 80, ninety: 90, hundred: 100, thousand: 1000, million: 1e6, billion: 1e9,
};

function wordsToMath(s) {
  let t = ' ' + s.toLowerCase() + ' ';
  t = t.replace(/(\d),(\d{3})/g, '$1$2');
  const subs = [
    [/\bsquare root of\b/g, ' sqrt '], [/\bcube root of\b/g, ' cbrt '], [/\broot of\b/g, ' sqrt '],
    [/\bplus\b|\band\b|\badded to\b/g, ' + '], [/\bminus\b|\btake away\b|\bsubtract(ed)?\b/g, ' - '],
    [/\btimes\b|\bmultiplied by\b|\bx\b|×/g, ' * '], [/\bdivided by\b|\bover\b|÷/g, ' / '],
    [/\bto the power of\b|\bto the\b|\braised to\b/g, ' ^ '], [/\bsquared\b/g, ' ^ 2 '], [/\bcubed\b/g, ' ^ 3 '],
    [/\bpercent of\b|% of\b/g, ' % '], [/\bmod(ulo)?\b/g, ' mod '], [/\bpoint\b/g, ' . '],
    [/\bpi\b|π/g, ' pi '], [/\bnegative\b/g, ' - '],
  ];
  for (const [re, rep] of subs) t = t.replace(re, rep);
  // "twenty one" -> 21, "three hundred" -> 300 (simple, enough for spoken sums)
  t = t.replace(/\b(?:(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|billion)\s*)+/g, (m) => {
    let total = 0, cur = 0;
    for (const w of m.trim().split(/\s+/)) {
      const v = NUM_WORDS[w];
      if (v === 100) cur = (cur || 1) * 100;
      else if (v >= 1000) { total += (cur || 1) * v; cur = 0; }
      else cur += v;
    }
    return ' ' + (total + cur) + ' ';
  });
  return t;
}

// Tiny recursive-descent calculator — never eval().
function calc(expr) {
  const tokens = expr.match(/\d+(?:\.\d+)?|\.\d+|sqrt|cbrt|pi|mod|[-+*/^%()]/g);
  if (!tokens) return null;
  // Everything in the expression must be one of those tokens.
  if (expr.replace(/\d+(?:\.\d+)?|\.\d+|sqrt|cbrt|pi|mod|[-+*/^%()]|\s+/g, '').length) return null;
  let i = 0;
  const peek = () => tokens[i];
  const next = () => tokens[i++];
  function primary() {
    const tok = next();
    if (tok === undefined) throw new Error('end');
    if (tok === '(') { const v = expr0(); if (next() !== ')') throw new Error('paren'); return v; }
    if (tok === '-') return -unary();
    if (tok === '+') return unary();
    if (tok === 'sqrt') return Math.sqrt(unary());
    if (tok === 'cbrt') return Math.cbrt(unary());
    if (tok === 'pi') return Math.PI;
    if (/^[\d.]/.test(tok)) return parseFloat(tok);
    throw new Error('bad');
  }
  function unary() { return power(); }
  function power() {
    const base = primary();
    if (peek() === '^') { next(); return Math.pow(base, unary()); }
    return base;
  }
  function term() {
    let v = power();
    for (;;) {
      const op = peek();
      if (op === '*') { next(); v *= power(); }
      else if (op === '/') { next(); v /= power(); }
      else if (op === 'mod') { next(); v %= power(); }
      else if (op === '%') { next(); v = (v / 100) * power(); }
      else return v;
    }
  }
  function expr0() {
    let v = term();
    for (;;) {
      const op = peek();
      if (op === '+') { next(); v += term(); }
      else if (op === '-') { next(); v -= term(); }
      else return v;
    }
  }
  try {
    const v = expr0();
    if (i !== tokens.length || !Number.isFinite(v)) return null;
    // Must actually contain an operation, so "what is 7" isn't treated as math.
    if (!tokens.some((t) => /^[-+*/^%]$|sqrt|cbrt|mod/.test(t))) return null;
    return v;
  } catch (_) {
    return null;
  }
}

function fmtNum(v) {
  if (Number.isInteger(v)) return v.toLocaleString('en-US');
  return String(parseFloat(v.toFixed(6)));
}

function tryMath(q) {
  const m = q.match(/^(?:what(?:'s| is)|whats|calculate|compute|solve|how much is|work out)?\s*(.*?)\??$/i);
  const body = (m ? m[1] : q).replace(/\b(equal|equals|=)\s*$/i, '');
  if (/\/\s*0(?!\.\d)\b|divided by (0|zero)\b/i.test(body)) return "You can't divide by zero — not even I can do that!";
  const v = calc(wordsToMath(body));
  if (v === null) return null;
  return `It's ${fmtNum(v)}.`;
}

// ---------- unit conversion ----------
const UNITS = {
  // length (meters)
  mm: ['length', 0.001], millimeter: ['length', 0.001], cm: ['length', 0.01], centimeter: ['length', 0.01],
  m: ['length', 1], meter: ['length', 1], metre: ['length', 1], km: ['length', 1000], kilometer: ['length', 1000],
  inch: ['length', 0.0254], in: ['length', 0.0254], foot: ['length', 0.3048], feet: ['length', 0.3048], ft: ['length', 0.3048],
  yard: ['length', 0.9144], mile: ['length', 1609.344], mi: ['length', 1609.344],
  // weight (kg)
  g: ['mass', 0.001], gram: ['mass', 0.001], kg: ['mass', 1], kilogram: ['mass', 1], kilo: ['mass', 1],
  pound: ['mass', 0.45359237], lb: ['mass', 0.45359237], ounce: ['mass', 0.0283495], oz: ['mass', 0.0283495],
  ton: ['mass', 907.185], tonne: ['mass', 1000], stone: ['mass', 6.35029],
  // volume (liters)
  ml: ['vol', 0.001], milliliter: ['vol', 0.001], l: ['vol', 1], liter: ['vol', 1], litre: ['vol', 1],
  gallon: ['vol', 3.78541], quart: ['vol', 0.946353], pint: ['vol', 0.473176], cup: ['vol', 0.236588],
  // time (seconds)
  second: ['time', 1], sec: ['time', 1], minute: ['time', 60], min: ['time', 60], hour: ['time', 3600],
  day: ['time', 86400], week: ['time', 604800], year: ['time', 31557600],
  // temperature handled specially
  celsius: ['temp', 'c'], c: ['temp', 'c'], centigrade: ['temp', 'c'], fahrenheit: ['temp', 'f'], f: ['temp', 'f'], kelvin: ['temp', 'k'], k: ['temp', 'k'],
};
function unitKey(w) {
  w = w.toLowerCase().replace(/^degrees?\s*/, '').replace(/[.]/g, '');
  if (UNITS[w]) return w;
  if (w.endsWith('es') && UNITS[w.slice(0, -2)]) return w.slice(0, -2);
  if (w.endsWith('s') && UNITS[w.slice(0, -1)]) return w.slice(0, -1);
  if (w === 'feet') return 'feet';
  return null;
}
function tryConvert(q) {
  const m = q.match(/how many\s+([a-z]+)\s+(?:are\s+)?in\s+(?:a|an|one)?\s*(-?[\d.,]*)\s*([a-z]+)/i)
    || q.match(/(?:convert\s+)?(-?[\d.,]+|[a-z]+)\s*((?:degrees?\s+)?[a-z]+)\s+(?:to|in|into)\s+((?:degrees?\s+)?[a-z]+)/i);
  if (!m) return null;
  let amount, from, to;
  if (/how many/i.test(q)) { to = m[1]; amount = m[2] ? parseFloat(m[2].replace(/,/g, '')) : 1; from = m[3]; }
  else {
    amount = /^[-\d.,]+$/.test(m[1]) ? parseFloat(m[1].replace(/,/g, '')) : NUM_WORDS[m[1].toLowerCase()];
    from = m[2]; to = m[3];
  }
  const fk = unitKey(from), tk = unitKey(to);
  if (!fk || !tk || amount === undefined || Number.isNaN(amount)) return null;
  const [fd, fv] = UNITS[fk], [td, tv] = UNITS[tk];
  if (fd !== td) return null;
  let out;
  if (fd === 'temp') {
    const toC = { c: (x) => x, f: (x) => (x - 32) * 5 / 9, k: (x) => x - 273.15 }[fv](amount);
    out = { c: (x) => x, f: (x) => x * 9 / 5 + 32, k: (x) => x + 273.15 }[tv](toC);
  } else out = (amount * fv) / tv;
  return `${fmtNum(amount)} ${from.toLowerCase()} is about ${fmtNum(Math.round(out * 100) / 100)} ${to.toLowerCase()}.`;
}

// ---------- little built-in skills ----------
const JOKES = [
  'Why did the computer go to the doctor? It had a virus!',
  "Why don't skeletons fight each other? They don't have the guts.",
  'What do you call a fake noodle? An impasta!',
  "Why can't a bicycle stand up by itself? It's two tired.",
  'What do you call a bear with no teeth? A gummy bear!',
  'Why did the scarecrow win an award? Because he was outstanding in his field.',
  "I told my computer a joke about UDP. I don't know if it got it.",
  'Why was the math book sad? It had too many problems.',
  'What do you call a sleeping dinosaur? A dino-snore!',
  'Why did the gamer bring a ladder? To reach the next level.',
  "What's a snowman's favorite breakfast? Frosted Flakes!",
];
const FACTS = [
  'Octopuses have three hearts.',
  'Honey never spoils — people have found 3,000 year old honey in Egyptian tombs that was still fine to eat.',
  'Bananas are berries, but strawberries are not.',
  'A day on Venus is longer than a year on Venus.',
  'Sharks existed before trees.',
  'Wombat poop is cube shaped.',
  'There are more stars in the universe than grains of sand on all the beaches on Earth.',
  'A group of flamingos is called a flamboyance.',
  "Your brain uses about 20 percent of your body's energy.",
];

function localTime(tz) {
  try { return new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: tz || undefined }); }
  catch (_) { return new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }); }
}
function localDate(tz, opts) {
  try { return new Date().toLocaleDateString('en-US', { ...opts, timeZone: tz || undefined }); }
  catch (_) { return new Date().toLocaleDateString('en-US', opts); }
}

function trySkills(q, ctx) {
  const s = q.toLowerCase().replace(/[?!.]+$/, '').trim();
  if (/^(hi|hello|hey|yo|sup|what'?s up|howdy|good (morning|afternoon|evening))\b/.test(s) && s.split(' ').length <= 4) {
    return pick(['Hey! What can I help you with?', 'Hi there! Ask me anything.', "Hello! I'm Valk. What's up?"]);
  }
  if (/how are you|how'?s it going|how you doing/.test(s)) return pick(["I'm doing great, thanks for asking! How about you?", 'Running at full speed! What can I do for you?']);
  if (/what('?s| is) your name|who are you|what are you/.test(s)) return "I'm Valk, the voice assistant built into Valk. Say \"Hey Valk\" and ask me anything!";
  if (/who (made|created|built) you/.test(s)) return 'I was built for Valk by supdid67.';
  if (/what can you do|help me|what do you know/.test(s)) {
    return 'I can do math, tell the time and date, check the weather, convert units, define words, look up people and things, tell jokes and fun facts, flip a coin, roll dice, and pick random numbers. Just ask!';
  }
  if (/thank(s| you)/.test(s)) return pick(["You're welcome!", 'Anytime!', 'Happy to help!']);
  if (/\bjoke\b|make me laugh|something funny/.test(s)) return pick(JOKES);
  if (/fun fact|random fact|tell me a fact|tell me something/.test(s)) return pick(FACTS);
  if (/flip a coin|coin flip|heads or tails/.test(s)) return `It's ${pick(['heads', 'tails'])}!`;
  let m = s.match(/roll (?:a |an )?(\d+)?\s*(?:sided )?(?:die|dice)|roll (?:a )?d(\d+)/);
  if (m || /roll (a )?dice?/.test(s)) {
    const sides = parseInt((m && (m[1] || m[2])) || '6', 10) || 6;
    return `You rolled a ${1 + Math.floor(Math.random() * Math.min(sides, 1000))}.`;
  }
  m = s.match(/(?:random number|pick a number|number) between (-?\d+) and (-?\d+)/);
  if (m) {
    const a = parseInt(m[1], 10), b = parseInt(m[2], 10);
    const lo = Math.min(a, b), hi = Math.max(a, b);
    return `How about ${lo + Math.floor(Math.random() * (hi - lo + 1))}?`;
  }
  if (/what time is it|what'?s the time|current time|tell me the time|^time$/.test(s)) return `It's ${localTime(ctx.tz)}.`;
  if (/what day is it|what'?s today|today'?s date|what'?s the date|what is the date|what date is it/.test(s)) {
    return `Today is ${localDate(ctx.tz, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })}.`;
  }
  if (/what (month|year) is it/.test(s)) return `It's ${localDate(ctx.tz, { month: 'long', year: 'numeric' })}.`;
  m = s.match(/how many days (?:until|till|til|to) (christmas|new year'?s?|halloween)/);
  if (m) {
    const now = new Date();
    const target = { christmas: [11, 25], halloween: [9, 31] }[m[1]] || [0, 1];
    let d = new Date(now.getFullYear(), target[0], target[1]);
    if (d < new Date(now.getFullYear(), now.getMonth(), now.getDate())) d = new Date(now.getFullYear() + 1, target[0], target[1]);
    const days = Math.round((d - new Date(now.getFullYear(), now.getMonth(), now.getDate())) / 86400000);
    return days === 0 ? `It's today! Happy ${m[1]}!` : `${days} day${days === 1 ? '' : 's'} until ${m[1]}.`;
  }
  m = s.match(/how do you spell ([a-z' -]+)|spell (?:the word )?([a-z'-]+)/);
  if (m) { const w = (m[1] || m[2]).trim(); return `${w} is spelled ${w.toUpperCase().split('').filter((c) => c !== ' ').join(', ')}.`; }
  if (/meaning of life/.test(s)) return 'Forty-two. Obviously.';
  if (/do you love me|do you like me/.test(s)) return "Of course! You're one of my favorite people to chat with.";
  if (/sing( me)? a song/.test(s)) return "Jingle bells, jingle bells, jingle all the way! That's all I know, sorry.";
  return null;
}

// ---------- online lookups (free, no keys) ----------
const WEATHER_CODES = {
  0: 'clear skies', 1: 'mostly clear', 2: 'partly cloudy', 3: 'cloudy', 45: 'foggy', 48: 'foggy',
  51: 'light drizzle', 53: 'drizzle', 55: 'heavy drizzle', 61: 'light rain', 63: 'rain', 65: 'heavy rain',
  66: 'freezing rain', 67: 'freezing rain', 71: 'light snow', 73: 'snow', 75: 'heavy snow', 77: 'snow grains',
  80: 'rain showers', 81: 'rain showers', 82: 'heavy rain showers', 85: 'snow showers', 86: 'heavy snow showers',
  95: 'thunderstorms', 96: 'thunderstorms with hail', 99: 'thunderstorms with hail',
};
async function tryWeather(q, ctx) {
  const s = q.toLowerCase();
  if (!/weather|temperature outside|forecast|is it (going to )?(rain|snow|hot|cold)|how (hot|cold) is it/.test(s)) return null;
  const m = s.match(/\b(?:in|for|at)\s+([a-z .'-]+?)(?:\s+(?:today|tomorrow|right now|now|this week))?\s*\??$/);
  let lat, lon, place;
  if (m) {
    const geo = await getJson(`https://geocoding-api.open-meteo.com/v1/search?count=1&language=en&name=${encodeURIComponent(m[1].trim())}`);
    const g = geo && geo.results && geo.results[0];
    if (!g) return `I couldn't find a place called ${m[1].trim()}.`;
    lat = g.latitude; lon = g.longitude; place = g.name + (g.admin1 && g.admin1 !== g.name ? `, ${g.admin1}` : '');
  } else if (ctx.lat != null && ctx.lon != null) {
    lat = ctx.lat; lon = ctx.lon; place = 'where you are';
  } else {
    return 'Which city? Try saying "Hey Valk, what\'s the weather in London?"';
  }
  const w = await getJson(`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,weather_code,wind_speed_10m&daily=temperature_2m_max,temperature_2m_min,weather_code&temperature_unit=fahrenheit&wind_speed_unit=mph&timezone=auto&forecast_days=2`);
  if (!w || !w.current) return "I couldn't reach the weather service right now.";
  if (/tomorrow/.test(s) && w.daily) {
    return `Tomorrow in ${place}: ${WEATHER_CODES[w.daily.weather_code[1]] || 'mixed weather'}, high of ${Math.round(w.daily.temperature_2m_max[1])} and low of ${Math.round(w.daily.temperature_2m_min[1])} degrees Fahrenheit.`;
  }
  const c = w.current;
  const hi = w.daily ? ` Today's high is ${Math.round(w.daily.temperature_2m_max[0])}, low ${Math.round(w.daily.temperature_2m_min[0])}.` : '';
  return `Right now in ${place} it's ${Math.round(c.temperature_2m)} degrees Fahrenheit with ${WEATHER_CODES[c.weather_code] || 'mixed weather'}.${hi}`;
}

async function tryDefine(q) {
  const m = q.toLowerCase().match(/(?:define|definition of|what does (?:the word )?)\s*['"]?([a-z-]+)['"]?\s*(?:mean)?\??$/);
  if (!m) return null;
  const data = await getJson(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(m[1])}`);
  const meaning = Array.isArray(data) && data[0] && data[0].meanings && data[0].meanings[0];
  const def = meaning && meaning.definitions && meaning.definitions[0] && meaning.definitions[0].definition;
  if (!def) return null;
  return `${m[1]}, ${meaning.partOfSpeech}: ${def}`;
}

function firstSentences(text, n) {
  const parts = text.replace(/\s*\([^)]*\)/g, '').split(/(?<=[.!?])\s+(?=[A-Z])/);
  return parts.slice(0, n).join(' ').trim();
}

let lastWikiTitle = null;
async function tryWikipedia(q) {
  let topic = q.replace(/[?!.]+$/, '')
    .replace(/^(?:hey valk,?\s*)?(?:can you\s+)?(?:tell me\s+)?(?:about|who(?:'s| is| was| are| were)|what(?:'s| is| was| are| were)(?: an?| the)?|where(?:'s| is)|when (?:is|was|did)|search(?: for)?|look up|explain)\s+/i, '')
    .trim();
  if (!topic || topic.split(/\s+/).length > 8) topic = q;
  const search = await getJson(`https://en.wikipedia.org/w/api.php?action=query&list=search&srlimit=1&format=json&srsearch=${encodeURIComponent(topic)}`);
  const hit = search && search.query && search.query.search && search.query.search[0];
  if (!hit) return null;
  const sum = await getJson(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(hit.title.replace(/ /g, '_'))}`);
  if (!sum || !sum.extract || sum.type === 'disambiguation') return null;
  lastWikiTitle = hit.title;
  return firstSentences(sum.extract, 2);
}

// ---------- Claude (only if a key is configured) ----------
let anthropicClient = null;
async function tryClaude(q, history) {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  try {
    if (!anthropicClient) { const Anthropic = require('@anthropic-ai/sdk'); anthropicClient = new Anthropic(); }
    const msgs = [];
    for (const h of (Array.isArray(history) ? history : []).slice(-6)) {
      if (h && typeof h.q === 'string' && typeof h.a === 'string') msgs.push({ role: 'user', content: h.q.slice(0, 500) }, { role: 'assistant', content: h.a.slice(0, 1000) });
    }
    msgs.push({ role: 'user', content: q });
    const res = await anthropicClient.messages.create({
      model: 'claude-haiku-5-5',
      max_tokens: 300,
      system: `You are Valk, a friendly voice assistant (like Siri) built into the Valk chat app. Your answer will be read out loud, so reply in 1-3 short spoken sentences with no markdown, lists, emojis or links. Today is ${new Date().toDateString()}.`,
      messages: msgs,
    });
    const text = res.content.filter((b) => b.type === 'text').map((b) => b.text).join(' ').trim();
    return text || null;
  } catch (_) {
    return null;
  }
}

// Spoken "Hey Valk" comes out of speech-to-text in lots of spellings.
const WAKE_WORDS = 'valk|valks|volk|vulk|vault|volt|val|valve|vogue|vowel|walk|falk|balk|bulk|fault|folk|fog|valc|vac|vok|volc|valcke|valky|valkie|vaulk';
const WAKE_PREFIX_RE = new RegExp(`^(?:(?:hey|hay|hi|ok|okay|yo|a)[\\s,.!]+(?:${WAKE_WORDS})\\b|(?:hey|hay|hi|ok|okay|yo)\\b|(?:valk|volk|vulk)\\b)[\\s,.!]*`, 'i');

const web = require('./assistant-web');

// Short "who/what is X" questions are encyclopedia lookups; everything else goes to a web search.
function isEncyclopedic(q) {
  const m = q.match(/^(?:who|what)(?:'s| is| was| are| were)\s+(?:an?\s+|the\s+)?(.+?)\??$/i) || q.match(/^(?:tell me about|explain)\s+(.+?)\??$/i);
  return !!(m && m[1].split(/\s+/).length <= 4 && !/\b(of|in|for|to|from|between|biggest|best|largest|fastest|tallest|richest|first|last)\b/i.test(m[1]));
}

async function answer(question, ctx = {}) {
  const raw = String(question || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  // Drop a leading "Hey Valk," / "Hey," / "Okay Valk" so typed questions work like spoken ones.
  const stripped = raw.replace(WAKE_PREFIX_RE, '').trim();
  const q = stripped.length >= 2 ? stripped : raw;
  if (!q) return { text: "I'm listening — what's your question?" };
  const quick = tryMath(q) || tryConvert(q) || trySkills(q, ctx);
  if (quick) return { text: quick };
  const site = await web.readWebsite(q);
  if (site) return site;
  const game = await web.tryGames(q, ctx);
  if (game) return game;
  const weather = await tryWeather(q, ctx);
  if (weather) return { text: weather };
  const define = await tryDefine(q);
  if (define) return { text: define };
  const ai = await tryClaude(q, ctx.history);
  if (ai) return { text: ai, source: 'ai' };
  if (isEncyclopedic(q)) {
    const wiki = await tryWikipedia(q);
    if (wiki) return { text: web.friendly(wiki, { source: 'Wikipedia' }), link: wikiLink(q), source: 'wikipedia' };
  }
  const found = await web.webAnswer(q);
  if (found && found.text) return found;
  const wiki = await tryWikipedia(q);
  if (wiki) return { text: web.friendly(wiki, { source: 'Wikipedia' }), source: 'wikipedia' };
  return { text: pick(["Hmm, I'm not sure about that one. Try asking another way!", "I don't know that yet, sorry! Try a different question."]) };
}

function wikiLink(q) {
  return lastWikiTitle ? { url: `https://en.wikipedia.org/wiki/${encodeURIComponent(lastWikiTitle.replace(/ /g, '_'))}`, label: 'Open Wikipedia' } : undefined;
}

module.exports = { WAKE_PREFIX_RE, answer, tryMath, tryConvert, trySkills, calc, wordsToMath };
