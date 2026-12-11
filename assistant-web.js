// Hey Valk's "go look it up" skills: where to download any game, reading answers off websites,
// and re-saying what it found in a friendly, spoken way. No API keys needed (Bing results page,
// Steam store search, Wikipedia). Pages are fetched with a guard that refuses private/internal
// addresses, so "read this website" can't be pointed at the server's own network.
'use strict';

const http = require('http');
const https = require('https');
const dns = require('dns');
const net = require('net');

const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const MAX_BYTES = 4 * 1024 * 1024;
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

// ---------- safe page fetching ----------
function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v = ip.toLowerCase();
  if (v.startsWith('::ffff:')) return isPrivateIp(v.slice(7));
  return v === '::' || v === '::1' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80');
}

// dns lookup that refuses internal addresses — used as the socket's own lookup, so the address
// that gets checked is the same one that gets connected to (no DNS-rebinding gap).
function guardedLookup(hostname, options, cb) {
  dns.lookup(hostname, { ...options, all: false }, (err, address, family) => {
    if (err) return cb(err);
    if (isPrivateIp(address)) return cb(new Error('blocked address'));
    cb(null, address, family);
  });
}

function fetchText(url, { timeout = 6000, redirects = 3 } = {}) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(url.replace(/^https:\/\/([a-z]+)\.m\.wikipedia\.org\//, 'https://$1.wikipedia.org/')); } catch (_) { return resolve(null); }
    if (!/^https?:$/.test(u.protocol) || (u.port && !['80', '443'].includes(u.port))) return resolve(null);
    if (net.isIP(u.hostname) && isPrivateIp(u.hostname)) return resolve(null);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.get(u, {
      lookup: guardedLookup,
      timeout,
      headers: { 'User-Agent': UA, Accept: 'text/html,application/json;q=0.9,*/*;q=0.5', 'Accept-Language': 'en-US,en;q=0.9', 'Accept-Encoding': 'identity' },
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        res.resume();
        return resolve(fetchText(new URL(res.headers.location, u).href, { timeout, redirects: redirects - 1 }));
      }
      if (res.statusCode !== 200) { res.resume(); return resolve(null); }
      const chunks = [];
      let size = 0;
      res.on('data', (c) => { size += c.length; if (size > MAX_BYTES) { req.destroy(); resolve(null); } else chunks.push(c); });
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      res.on('error', () => resolve(null));
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

async function fetchJson(url) {
  const t = await fetchText(url);
  if (!t) return null;
  try { return JSON.parse(t); } catch (_) { return null; }
}

// ---------- HTML → plain text ----------
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', hellip: '…', deg: '°' };
function decode(s) {
  return s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') { const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return Number.isFinite(n) ? String.fromCodePoint(n) : m; }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}
const stripTags = (s) => decode(s.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

function pageParagraphs(html) {
  const body = html
    .replace(/<(script|style|noscript|svg|nav|header|footer|aside|form|button|select|figure|iframe)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ');
  const grab = (tag) => {
    const out = [];
    const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'gi');
    let m;
    while ((m = re.exec(body)) && out.length < 400) {
      const t = stripTags(m[1]).replace(/\[\s*(?:\d+|[a-z]|edit|citation needed|note \d+|nb \d+)\s*\]/gi, '').replace(/\s+([,.;:!?])/g, '$1').replace(/\s+/g, ' ').trim();
      if (t.length >= 30 && /[.!?]/.test(t) && !/cookie|subscribe|sign up|newsletter|advertis|privacy policy|all rights reserved|javascript/i.test(t)) out.push(t);
    }
    return out;
  };
  // Real paragraphs first; list items only if the page barely has any (recipes, how-tos).
  let out = grab('p');
  if (out.length < 4) out = out.concat(grab('li'));
  return out;
}

function pageTitle(html) {
  const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return m ? stripTags(m[1]).split(/ [|\-–—] /)[0] : '';
}

const STOP = new Set('a an the is are was were be been of to in on at for and or but what whats who whos how why when where which do does did can could should would will i you me my your it its this that these those with about from by as tell please hey valk show find give get much many there their they them he she his her we us our than then so if just like make made know'.split(' '));
const keywords = (q) => [...new Set(q.toLowerCase().replace(/[^a-z0-9' ]/g, ' ').split(/\s+/).filter((w) => w.length > 1 && !STOP.has(w)))];

function splitSentences(text) {
  return text.split(/(?<=[.!?])\s+(?=[A-Z0-9“"])/).map((s) => s.trim()).filter(Boolean);
}

// Picks the sentences that best match the question, kept in reading order.
function bestSentences(paragraphs, question, max = 3) {
  const kws = keywords(question);
  const qt = question.trim().toLowerCase();
  const wantsNumber = /^(how (tall|big|old|many|much|far|long|fast|heavy|deep|high)|when|what year)/.test(qt);
  const unitRe = /^how (tall|high|far|long|deep|big|wide)/.test(qt) ? /\d[\d,.]*\s*(?:metres|meters|m|feet|foot|ft|km|kilometres|kilometers|miles|mi|inches|cm|light[- ]years)\b/i
    : /^how old/.test(qt) ? /\d[\d,.]*\s*(?:billion|million|thousand)?\s*years/i
    : /^how (heavy|much does)/.test(qt) ? /\d[\d,.]*\s*(?:kg|kilograms|pounds|lbs?|tons?|tonnes|grams)\b/i
    : /^(when|what year)/.test(qt) ? /\b(1\d{3}|20\d{2})\b/ : null;
  const sents = [];
  paragraphs.forEach((p, pi) => splitSentences(p).forEach((s, si) => {
    s = s.replace(/\s*(?:…|\.\.\.)?\s*Read more\s*$/i, '').trim();
    if (s.length < 25 || s.length > 320 || /…$|\.\.\.$|^(click|tap|read more|see also|related|share|photo|image|jump to|skip to)/i.test(s)) return;
    s = s.replace(/^\(?\d{1,2}[).]\s+/, '');
    if (/\?$/.test(s)) return; // headings / FAQ questions like "Why Is the Sky Blue?"
    const low = s.toLowerCase();
    let score = 0, hits = 0;
    for (const k of kws) {
      const stem = k.length > 5 ? k.slice(0, k.length - 2) : k.replace(/s$/, '');
      if (new RegExp(`\\b${stem.replace(/[^a-z0-9]/g, '')}`).test(low)) { hits++; score += k.length > 4 ? 2 : 1; }
    }
    if (pi < 3) score += 1.5; // the opening paragraphs (and search snippets) usually hold the answer
    if (hits < Math.min(2, kws.length)) return;
    if (/redirects? here|this article is about|for other uses/i.test(s)) return;
    if (wantsNumber && /\d/.test(s)) score += 2;
    if (unitRe && unitRe.test(s)) score += 4;
    score -= s.length / 250; // shorter, punchier sentences read out better
    score -= pi * 0.01; // earlier on the page is usually more on-topic
    sents.push({ s, score, order: pi * 1000 + si });
  }));
  const top = sents.filter((x) => x.score > 0).sort((a, b) => b.score - a.score).slice(0, max);
  // Best match first (it's the actual answer), then whatever else scored, in page order.
  return top.length ? [top[0].s, ...top.slice(1).sort((a, b) => a.order - b.order).map((x) => x.s)] : [];
}

// ---------- friendly re-wording ----------
const SWAPS = [
  [/\bapproximately\b/gi, 'about'], [/\butili[sz]e[sd]?\b/gi, 'use'], [/\bhowever,?\s*/gi, 'but '], [/\btherefore,?\s*/gi, 'so '],
  [/\bnumerous\b/gi, 'lots of'], [/\bcommence[sd]?\b/gi, 'start'], [/\bpurchase\b/gi, 'buy'], [/\bobtain\b/gi, 'get'],
  [/\bindividuals\b/gi, 'people'], [/\badditionally,?\s*/gi, 'also, '], [/\bfurthermore,?\s*/gi, 'plus, '], [/\bmoreover,?\s*/gi, 'plus, '],
  [/\bassist\b/gi, 'help'], [/\brequires?\b/gi, (m) => (m.endsWith('s') ? 'needs' : 'need')], [/\bsufficient\b/gi, 'enough'],
  [/\bprior to\b/gi, 'before'], [/\bin order to\b/gi, 'to'], [/\bsubsequently\b/gi, 'later'], [/\bregarding\b/gi, 'about'],
  [/\bdemonstrates?\b/gi, (m) => (m.endsWith('s') ? 'shows' : 'show')], [/\bfacilitates?\b/gi, (m) => (m.endsWith('s') ? 'helps' : 'help')],
  [/\bcurrently\b/gi, 'right now'], [/\bprimarily\b/gi, 'mostly'], [/\ba variety of\b/gi, 'all kinds of'], [/\bin addition to\b/gi, 'besides'],
  [/\bnevertheless\b/gi, 'still'], [/\bconsequently\b/gi, 'so'], [/\bnumerous\b/gi, 'tons of'], [/\bpossesses\b/gi, 'has'],
  [/\bit is\b/g, "it's"], [/\bIt is\b/g, "It's"], [/\bis not\b/g, "isn't"], [/\bare not\b/g, "aren't"], [/\bdoes not\b/g, "doesn't"],
  [/\bdo not\b/g, "don't"], [/\bdid not\b/g, "didn't"], [/\bcannot\b/g, "can't"], [/\bwill not\b/g, "won't"], [/\bthey are\b/g, "they're"],
  [/\bThey are\b/g, "They're"], [/\byou are\b/g, "you're"], [/\bYou are\b/g, "You're"], [/\bthat is\b/g, "that's"], [/\bthere is\b/g, "there's"],
  [/\bThere is\b/g, "There's"], [/\bwe are\b/g, "we're"], [/\bwas not\b/g, "wasn't"], [/\bhas not\b/g, "hasn't"], [/\bhave not\b/g, "haven't"],
];
const OPENERS = ['Ooh, good question!', 'Great question!', 'Okay!', 'Alright!', 'Oh, nice one!', 'Sure thing!'];
const CLOSERS = ['Pretty cool, right?', 'Hope that helps!', 'Neat, huh?', '', '', ''];

// A search snippet cut off mid-sentence, trimmed back to its last complete sentence ('' if none).
function wholeSentences(snip) {
  const t = snip.replace(/\s*Read more\s*$/i, '').trim();
  if (!/(…|\.\.\.)$/.test(t)) return t;
  const lastStop = Math.max(t.lastIndexOf('. '), t.lastIndexOf('! '), t.lastIndexOf('? '));
  return lastStop > 20 ? t.slice(0, lastStop + 1) : '';
}

function cleanSentence(s) {
  // Search snippets end mid-sentence ("…basic ingredients you … Read more") — cut back to the
  // last full sentence, or drop the dangling words.
  s = s.replace(/\s*(?:…|\.\.\.)\s*(?:Read more|See more|More)?\s*$/i, '…').replace(/\s*Read more\s*$/i, '');
  if (s.endsWith('…')) {
    const lastStop = Math.max(s.lastIndexOf('. '), s.lastIndexOf('! '), s.lastIndexOf('? '));
    s = lastStop > 20 ? s.slice(0, lastStop + 1) : s.replace(/[\s,;:]*\S*…$/, '.');
  }
  return s
    .replace(/\[[^\]]{0,12}\]/g, '')            // [1], [citation needed]
    .replace(/\s*\([^()]{0,120}\)/g, '')         // (born 1990; pronounced …)
    .replace(/\s*\/[^/\s][^/]{0,40}\/\s*/g, ' ') // /ipa/
    .replace(/;[^.]*(?=\.)/, '')                 // drop the tail after a semicolon
    .replace(/\s+([,.!?])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function friendly(sentences, { source } = {}) {
  let parts = (Array.isArray(sentences) ? sentences : splitSentences(sentences || '')).map(cleanSentence).filter((s) => s.length > 3);
  if (!parts.length) return null;
  // Keep it speakable: at most 3 sentences / ~420 characters.
  const kept = [];
  let len = 0;
  for (const p of parts) { if (kept.length && (kept.length >= 2 || len + p.length > 420)) break; kept.push(p); len += p.length; }
  let body = kept.join(' ');
  for (const [re, rep] of SWAPS) body = body.replace(re, rep);
  body = body.replace(/(^|[.!?]\s+)([a-z])/g, (m, a, b) => a + b.toUpperCase());
  const lead = source ? pick([`I checked ${source} for you.`, `Here's what ${source} says.`, `I looked it up on ${source}.`, `I found this on ${source}.`]) : '';
  const text = `${pick(OPENERS)} ${lead} ${body}`;
  const closer = pick(CLOSERS);
  return (closer ? `${text} ${closer}` : text).replace(/\s+/g, ' ').trim();
}

const SITE_NAMES = { 'wikipedia.org': 'Wikipedia', 'britannica.com': 'Britannica', 'spaceplace.nasa.gov': 'NASA', 'nasa.gov': 'NASA', 'allrecipes.com': 'Allrecipes', 'bbc.co.uk': 'the BBC', 'bbc.com': 'the BBC', 'nationalgeographic.com': 'National Geographic', 'healthline.com': 'Healthline', 'webmd.com': 'WebMD', 'mayoclinic.org': 'Mayo Clinic' };
function siteName(url) {
  const h = hostOf(url).replace(/^(en|m|en\.m)\./, '');
  const key = Object.keys(SITE_NAMES).find((k) => h === k || h.endsWith('.' + k));
  return key ? SITE_NAMES[key] : h;
}
const hostOf = (url) => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch (_) { return ''; } };

// ---------- web search (Bing results page) ----------
function bingUrl(href) {
  const m = href.match(/[?&]u=a1([^&]+)/);
  if (!m) return href.startsWith('http') && !/bing\.com/.test(href) ? href : null;
  try { return Buffer.from(m[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'); } catch (_) { return null; }
}

async function webSearch(query) {
  const html = await fetchText(`https://www.bing.com/search?q=${encodeURIComponent(query).replace(/%20/g, "+")}&setlang=en-US&cc=US`);
  if (!html) return [];
  const results = [];
  const blocks = html.split('<li class="b_algo"').slice(1);
  for (const b of blocks.slice(0, 8)) {
    const a = b.match(/<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
    if (!a) continue;
    const url = bingUrl(decode(a[1]));
    if (!url) continue;
    const snip = b.match(/<p[^>]*>([\s\S]*?)<\/p>/);
    results.push({ url, title: stripTags(a[2]), snippet: snip ? stripTags(snip[1]).replace(/^.{0,20}?·\s*/, '') : '' });
  }
  return results;
}


// Bing (logged out) sometimes searches only one word of a chatty question ("how do I…" → "do"),
// so ask it in search-box style and throw away results that don't match the question.
function searchPhrasing(q) {
  return q.replace(/[?!.]+$/, '')
    .replace(/^(?:can you |could you |please )?(?:tell me |show me )?/i, '')
    .replace(/^(?:how (?:do|can|would|should|could) (?:i|you|we|someone)|what(?:'s| is) the (?:best|easiest|right) way to|what(?:'s| is) a good way to|best way to)\s+/i, 'how to ')
    .replace(/^i (?:want|need) to know /i, '')
    .trim();
}

function relevant(results, question) {
  const kws = keywords(question);
  const need = kws.length <= 2 ? kws.length : Math.ceil(kws.length * 0.6);
  return results.filter((r) => {
    const hay = `${r.title} ${r.snippet} ${r.url}`.toLowerCase();
    return kws.filter((k) => hay.includes(k)).length >= need;
  });
}

const SKIP_HOSTS = /youtube\.com|youtu\.be|tiktok\.com|facebook\.com|instagram\.com|twitter\.com|x\.com|pinterest\.|reddit\.com|quora\.com|amazon\.|bestbuy\.com/;

// Searches the web, reads the best page, and says the answer back in a friendly way.
async function webAnswer(question) {
  const phrased = searchPhrasing(question);
  let results = relevant(await webSearch(phrased), question);
  if (!results.length) results = relevant(await webSearch(keywords(question).join(' ')), question);
  if (!results.length) return null;
  for (const r of results.filter((x) => !SKIP_HOSTS.test(x.url)).slice(0, 2)) {
    const html = await fetchText(r.url, { timeout: 5000 });
    if (!html) continue;
    const snippets = results.slice(0, 3).map((x) => wholeSentences(x.snippet)).filter((x) => x.length > 30);
    const sents = bestSentences([...snippets, ...pageParagraphs(html)], question, 3);
    if (sents.length) return { text: friendly(sents, { source: siteName(r.url) }), link: { url: r.url, label: `Open ${siteName(r.url)}` }, source: 'web' };
  }
  // Couldn't read a page — use the search snippets, but only sentences that really match.
  const snipSents = bestSentences(results.slice(0, 4).map((x) => wholeSentences(x.snippet)).filter(Boolean), question, 2);
  if (snipSents.length) {
    const from = results.find((x) => x.snippet.includes(snipSents[0].slice(0, 30))) || results[0];
    return { text: friendly(snipSents, { source: siteName(from.url) }), link: { url: from.url, label: `Open ${siteName(from.url)}` }, source: 'web' };
  }
  return null;
}

// "read valk.chat", "what does example.com say", "summarize https://…"
async function readWebsite(q) {
  const m = q.match(/(?:read|summari[sz]e|what(?:'s| is| does)?(?: on)?|tell me about|look at|check)\s+(?:the\s+)?(?:website\s+|site\s+|page\s+)?((?:https?:\/\/)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/\S*)?)/i);
  if (!m) return null;
  let url = m[1].replace(/[?.!,]+$/, '');
  if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
  const html = await fetchText(url);
  if (!html) return { text: `I couldn't open ${hostOf(url)} — it might be down or blocking me.` };
  const paras = pageParagraphs(html);
  const desc = (html.match(/<meta[^>]+(?:name|property)="(?:og:)?description"[^>]+content="([^"]+)"/i) || [])[1];
  const sents = (desc ? [decode(desc)] : []).concat(paras.slice(0, 6).flatMap(splitSentences)).slice(0, 3);
  if (!sents.length) return { text: `I opened ${hostOf(url)} but couldn't find much text to read on it.`, link: { url, label: `Open ${hostOf(url)}` } };
  const title = pageTitle(html);
  return { text: friendly(sents, { source: title || siteName(url) }), link: { url, label: `Open ${siteName(url)}` }, source: 'web' };
}

// ---------- games ----------
// Valk's own games — "play snake", "open chess", "download Fight for Glory".
const VALK_GAMES = [
  ['2048', '2048.html'], ['battleship', 'battleship.html'], ['bingo', 'bingo.html'], ['fight for glory', 'blockbattle.html'],
  ['block battle', 'blockbattle.html'], ['block drop', 'blockdrop.html'], ['brick blaster', 'bricks.html'], ['build craft', 'buildcraft.html'],
  ['checkers', 'checkers.html'], ['chess', 'chess.html'], ['dots and boxes', 'dots.html'], ['fighter plane', 'fighterplane.html'],
  ['firefight', 'firefight.html'], ['geometry wave', 'geometrywave.html'], ['gift catch', 'giftcatch.html'], ['hangman', 'hangman.html'],
  ['key academy', 'keyacademy.html'], ['mancala', 'mancala.html'], ['memory match', 'memory.html'], ['minesweeper', 'minesweeper.html'],
  ['pictionary', 'pictionary.html'], ['quick draw', 'quickdraw.html'], ['reload', 'reload.html'], ['reversi', 'reversi.html'],
  ['seince jump', 'seince-jump.html'], ['snakes and ladders', 'snakes.html'], ['snake', 'snake.html'], ['snowball duel', 'snowball.html'],
  ['skyline stack', 'stack.html'], ['stick fighter', 'stickfighter.html'], ['sudoku', 'sudoku.html'], ['tic tac toe', 'tictactoe.html'],
  ['trivia', 'trivia.html'], ['type race', 'typerace.html'], ['web swing', 'webswing.html'], ['word guess', 'wordguess.html'],
  ['word hunt', 'wordhunt.html'], ['hello', 'hello.html'], ['echo', 'echo.html'],
];

// Popular games with their official download pages, plus a tip for each platform.
const KNOWN_GAMES = [
  { names: ['roblox'], name: 'Roblox', url: 'https://www.roblox.com/download', free: true,
    how: 'Get it free from roblox.com on Windows and Mac, or the App Store and Google Play on phones.',
    linux: 'On Linux, install Sober from Flathub — it runs Roblox like a normal app.' },
  { names: ['minecraft'], name: 'Minecraft', url: 'https://www.minecraft.net/en-us/download',
    how: "Buy it at minecraft.net — it's on Windows, Mac, Linux, consoles and phones.",
    linux: 'On Linux, the Minecraft Launcher from minecraft.net works, or try Luanti for a free Minecraft-style game.' },
  { names: ['fortnite'], name: 'Fortnite', url: 'https://www.fortnite.com/download', free: true,
    how: "It's free — grab it through the Epic Games Launcher on PC, or on Xbox, PlayStation, Switch and Android.",
    linux: "Fortnite doesn't run on Linux because of its anti-cheat, but you can play it in the browser with Xbox Cloud Gaming or GeForce Now." },
  { names: ['valorant'], name: 'Valorant', url: 'https://playvalorant.com/en-us/download/', free: true,
    how: "It's free on Windows from playvalorant.com, and on Xbox and PlayStation.", linux: "Valorant won't run on Linux because of its Vanguard anti-cheat." },
  { names: ['rivals'], name: 'Rivals', url: 'https://www.roblox.com/discover?Keyword=rivals', free: true,
    how: "Rivals is a Roblox game, so you don't download it separately — open Roblox and search for Rivals.",
    linux: 'On Linux, play it through Sober from Flathub.' },
  { names: ['luanti', 'minetest'], name: 'Luanti', url: 'https://www.luanti.org/downloads/', free: true,
    how: "It's free and open source at luanti.org for Windows, Mac, Linux and Android.", linux: 'On Linux, install it from Flathub or your app store.' },
  { names: ['among us'], name: 'Among Us', url: 'https://store.steampowered.com/app/945360/Among_Us/',
    how: "It's free on phones, and about five dollars on Steam, consoles and Switch.", linux: 'On Linux it runs through Steam with Proton.' },
  { names: ['steam'], name: 'Steam', url: 'https://store.steampowered.com/about/', free: true,
    how: 'Download Steam free from store.steampowered.com for Windows, Mac or Linux.', linux: 'On Linux, install Steam from your app store or Flathub.' },
  { names: ['epic games', 'epic launcher', 'epic games launcher'], name: 'the Epic Games Launcher', url: 'https://store.epicgames.com/en-US/download', free: true,
    how: 'Get it free from store.epicgames.com on Windows and Mac.', linux: 'On Linux, use the Heroic Games Launcher to play your Epic games.' },
  { names: ['discord'], name: 'Discord', url: 'https://discord.com/download', free: true, how: "It's free at discord.com for every computer and phone.", linux: 'On Linux there are .deb and tar downloads on discord.com.' },
  { names: ['gta', 'gta 5', 'gta v', 'grand theft auto'], name: 'GTA 5', url: 'https://store.steampowered.com/app/3240220/', how: "Buy it on Steam, the Epic store or Rockstar's launcher, or on Xbox and PlayStation. It's rated M.",
    linux: "GTA Online's anti-cheat blocks Linux, but story mode works through Steam with Proton." },
  { names: ['apex', 'apex legends'], name: 'Apex Legends', url: 'https://store.steampowered.com/app/1172470/', free: true, how: "It's free on Steam, the EA app, Xbox, PlayStation and Switch.", linux: 'Apex dropped Linux support in 2024, so it only works on Windows and consoles.' },
  { names: ['counter strike', 'counter-strike', 'cs2', 'cs go', 'csgo'], name: 'Counter-Strike 2', url: 'https://store.steampowered.com/app/730/', free: true, how: "It's free on Steam.", linux: 'It runs natively on Linux through Steam.' },
  { names: ['league of legends', 'league'], name: 'League of Legends', url: 'https://www.leagueoflegends.com/en-us/download/', free: true, how: "It's free on Windows and Mac from leagueoflegends.com.", linux: "It doesn't run on Linux anymore because of Riot's anti-cheat." },
  { names: ['genshin', 'genshin impact'], name: 'Genshin Impact', url: 'https://genshin.hoyoverse.com/en/download', free: true, how: "It's free on PC, PlayStation and phones.", linux: 'On Linux, people use the community launcher, but it is not officially supported.' },
  { names: ['rocket league'], name: 'Rocket League', url: 'https://www.rocketleague.com/en/download', free: true, how: "It's free through the Epic Games Launcher and on every console.", linux: 'On Linux, use the Heroic Games Launcher.' },
  { names: ['overwatch', 'overwatch 2'], name: 'Overwatch 2', url: 'https://store.steampowered.com/app/2357570/', free: true, how: "It's free on Steam, Battle.net and consoles.", linux: 'It works on Linux through Steam with Proton.' },
  { names: ['warzone', 'call of duty', 'cod'], name: 'Call of Duty Warzone', url: 'https://www.callofduty.com/warzone', free: true, how: 'Warzone is free on Steam, Battle.net, Xbox and PlayStation.', linux: "Call of Duty's anti-cheat blocks Linux." },
  { names: ['brawl stars'], name: 'Brawl Stars', url: 'https://supercell.com/en/games/brawlstars/', free: true, how: "It's free on the App Store and Google Play.", linux: "It's a phone game, so play it on a phone or tablet." },
  { names: ['clash royale'], name: 'Clash Royale', url: 'https://supercell.com/en/games/clashroyale/', free: true, how: "It's free on the App Store and Google Play.", linux: "It's a phone game." },
  { names: ['clash of clans'], name: 'Clash of Clans', url: 'https://supercell.com/en/games/clashofclans/', free: true, how: "It's free on the App Store and Google Play.", linux: "It's a phone game." },
  { names: ['pokemon go'], name: 'Pokémon GO', url: 'https://pokemongolive.com/', free: true, how: "It's free on the App Store and Google Play.", linux: "It's a phone game — you walk around to catch Pokémon." },
  { names: ['subway surfers'], name: 'Subway Surfers', url: 'https://subwaysurfers.com/', free: true, how: "It's free on the App Store and Google Play.", linux: "It's a phone game." },
  { names: ['geometry dash'], name: 'Geometry Dash', url: 'https://store.steampowered.com/app/322170/', how: "It's a few dollars on Steam, the App Store and Google Play.", linux: 'It works on Linux through Steam with Proton.' },
  { names: ['terraria'], name: 'Terraria', url: 'https://store.steampowered.com/app/105600/', how: "It's about ten dollars on Steam, and on consoles and phones.", linux: 'It runs natively on Linux through Steam.' },
  { names: ['stardew', 'stardew valley'], name: 'Stardew Valley', url: 'https://store.steampowered.com/app/413150/', how: "It's about fifteen dollars on Steam, consoles and phones.", linux: 'It runs natively on Linux through Steam.' },
  { names: ['obs', 'obs studio'], name: 'OBS Studio', url: 'https://obsproject.com/download', free: true, how: "It's free at obsproject.com.", linux: 'On Linux, get it from Flathub or the OBS website.' },
];

function norm(s) { return s.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim(); }

async function tryGames(q, ctx) {
  const s = norm(q);
  const m = s.match(/(?:how (?:do|can|would) i |where (?:do|can) i |can i |i want to |help me |how to |)(download|install|get|play|open|launch|start|find)\s+(?:the game |game |a game called )?(.+?)(?:\s+(?:game|for free|free|on (?:my )?(?:pc|computer|laptop|phone|linux|windows|mac|chromebook|ipad|iphone|android)|please|now))*$/);
  if (!m) return null;
  const verb = m[1];
  const target = m[2].trim();
  if (!target || target.split(' ').length > 6) return null;
  // Questions like "get the weather" / "play a song" aren't games.
  if (/^(the )?(weather|time|date|news|music|song|a song|joke|fact|answer|help|rid of|better|started|ready)\b/.test(target)) return null;

  const valk = VALK_GAMES.find(([n]) => target === n || target === n.replace(/ /g, '') || target.startsWith(n + ' ') || target === `valk ${n}`);
  if (valk) {
    const name = valk[0].replace(/\b\w/g, (c) => c.toUpperCase());
    return { text: `${name} is built right into Valk, so there's nothing to download! Tap the button below to play.`, game: { page: valk[1], label: `▶ Play ${name}` } };
  }
  const isGameAsk = /download|install|get|play|find/.test(verb);
  if (!isGameAsk) return null;
  const linux = ctx.platform === 'linux';
  const chromeos = ctx.platform === 'chromeos';
  const known = KNOWN_GAMES.find((g) => g.names.some((n) => target === n || target.startsWith(n + ' ') || target.endsWith(' ' + n)));
  if (known) {
    const tip = linux ? ` ${known.linux}` : chromeos ? ' On a Chromebook, check the Google Play Store first.' : '';
    return { text: `${pick(["Sure! ", "Easy! ", "Got you! "])}${known.how}${tip}`, link: { url: known.url, label: `⬇ Get ${known.name}` } };
  }
  // Anything else: look it up on Steam.
  const data = await fetchJson(`https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(target)}&cc=US&l=en`);
  const items = data && Array.isArray(data.items) ? data.items.filter((i) => i.type === 'app') : [];
  const tWords = keywords(target);
  const hit = items.find((i) => tWords.every((w) => norm(i.name).includes(w))) || items[0];
  if (hit) {
    const price = !hit.price ? 'free' : hit.price.final === 0 ? 'free' : `$${(hit.price.final / 100).toFixed(2)}`;
    const plats = hit.platforms ? Object.entries(hit.platforms).filter(([, v]) => v).map(([k]) => ({ windows: 'Windows', mac: 'Mac', linux: 'Linux' }[k])) : [];
    let tip = '';
    if (linux) tip = hit.platforms && hit.platforms.linux ? ' Good news — it runs on Linux!' : ' It is not made for Linux, but it may still run through Steam with Proton.';
    return {
      text: `I found ${hit.name} on Steam! It's ${price === 'free' ? 'free to play' : price}${plats.length ? ` and works on ${plats.join(', ')}` : ''}. Install Steam, then grab it from the store page below.${tip}`,
      link: { url: `https://store.steampowered.com/app/${hit.id}/`, label: `⬇ ${hit.name} on Steam` },
    };
  }
  // Not on Steam — find its official page on the web.
  const results = await webSearch(`${target} game official download`);
  const r = results.find((x) => !SKIP_HOSTS.test(x.url)) || results[0];
  if (r) {
    return { text: `I couldn't find ${target} on Steam, but this looks like the place to get it: ${hostOf(r.url)}. Only download games from official sites or app stores, okay?`, link: { url: r.url, label: `⬇ Open ${hostOf(r.url)}` } };
  }
  return { text: `Hmm, I couldn't find a download for ${target}. Try checking Steam, the Epic store, or your phone's app store.` };
}

module.exports = { tryGames, webAnswer, readWebsite, friendly, fetchText, isPrivateIp, bestSentences, pageParagraphs, webSearch };
