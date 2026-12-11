// "Hey Valk" — a Siri-style voice assistant built into Valk.
// Press the 🎙️ button (bottom-left) to turn it on; then say "Hey Valk, what's 1 + 1?" and it
// answers out loud. Press the button again to turn it off. Listening uses the browser's speech
// recognition (Chrome/Edge/Safari); the answers come from the server's /api/assistant.
(function () {
  'use strict';
  if (window.__valkAssistant) return;
  window.__valkAssistant = true;

  const STORE_KEY = 'valkAssistantOn';
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  const WAKE_RE = /\b(?:hey|hay|hi|okay|ok|a|yo)[\s,.!]+(?:valk|valks|volk|vulk|vault|walk|falk|balk|valke|vaulk|folk|valc|valley|vac|bulk|fault)\b[\s,.!?]*(.*)$/i;
  const AWAKE_MS = 7000;

  // ---------- styles ----------
  const css = `
  .va-btn { position: fixed; left: max(0.75rem, env(safe-area-inset-left)); bottom: calc(max(0.75rem, env(safe-area-inset-bottom)) + 2.9rem);
    width: 2.4rem; height: 2.4rem; border-radius: 999px; border: 1px solid var(--panel-border, rgba(255,255,255,.1));
    background: var(--badge-bg, rgba(10,22,34,.6)); backdrop-filter: blur(10px); color: var(--text-color, #fff);
    font-size: 1.1rem; cursor: pointer; z-index: 3000; display: flex; align-items: center; justify-content: center; padding: 0;
    transition: transform .15s, box-shadow .2s, background .2s; }
  .va-btn:hover { transform: scale(1.08); }
  .va-btn .va-slash { position: absolute; width: 1.7rem; height: 2px; background: #ff5a6a; transform: rotate(-45deg); border-radius: 2px; }
  .va-btn.on .va-slash { display: none; }
  .va-btn.on { background: linear-gradient(135deg, #2b6cff, #8a3dff); box-shadow: 0 0 0 0 rgba(120,90,255,.6); animation: va-breathe 2.6s ease-in-out infinite; }
  .va-btn.awake { animation: va-pulse .9s ease-in-out infinite; background: linear-gradient(135deg, #00c2ff, #b33dff); }
  .va-btn.thinking { animation: va-spin 1s linear infinite; }
  .va-btn.speaking { animation: va-pulse .5s ease-in-out infinite; background: linear-gradient(135deg, #ff3db8, #7a3dff); }
  @keyframes va-breathe { 0%,100% { box-shadow: 0 0 0 0 rgba(120,90,255,.45); } 50% { box-shadow: 0 0 0 6px rgba(120,90,255,0); } }
  @keyframes va-pulse { 0%,100% { transform: scale(1); box-shadow: 0 0 10px 2px rgba(150,110,255,.7); } 50% { transform: scale(1.15); box-shadow: 0 0 22px 6px rgba(150,110,255,.9); } }
  @keyframes va-spin { from { filter: hue-rotate(0deg); } to { filter: hue-rotate(360deg); } }
  .va-card { position: fixed; left: max(0.75rem, env(safe-area-inset-left)); bottom: calc(max(0.75rem, env(safe-area-inset-bottom)) + 5.8rem);
    width: min(21rem, calc(100vw - 1.5rem)); z-index: 3000; color: var(--text-color, #fff);
    background: var(--menu-panel-bg, rgba(6,14,22,.88)); backdrop-filter: blur(16px); border: 1px solid var(--panel-border, rgba(255,255,255,.1));
    border-radius: 16px; box-shadow: 0 10px 30px rgba(0,0,0,.4); padding: .8rem .9rem; font-size: .92rem;
    opacity: 0; transform: translateY(8px) scale(.98); pointer-events: none; transition: opacity .18s, transform .18s; }
  .va-card.show { opacity: 1; transform: none; pointer-events: auto; }
  .va-head { display: flex; align-items: center; gap: .5rem; margin-bottom: .45rem; }
  .va-orb { width: 1.4rem; height: 1.4rem; border-radius: 50%; background: radial-gradient(circle at 35% 35%, #8ff, #6a5cff 55%, #c03dff); flex: none; }
  .va-card.listening .va-orb, .va-card.speaking .va-orb { animation: va-pulse .8s ease-in-out infinite; }
  .va-title { font-weight: 700; flex: 1; }
  .va-x { background: none; border: none; color: var(--text-muted, #aaa); cursor: pointer; font-size: 1rem; padding: .1rem .3rem; }
  .va-status { color: var(--text-muted, #a7bdd1); font-size: .82rem; margin-bottom: .35rem; min-height: 1em; }
  .va-q { font-style: italic; color: var(--text-muted, #a7bdd1); margin-bottom: .3rem; word-wrap: break-word; }
  .va-a { font-size: 1.02rem; line-height: 1.35; word-wrap: break-word; white-space: pre-wrap; }
  .va-row { display: flex; gap: .4rem; margin-top: .6rem; }
  .va-input { flex: 1; min-width: 0; background: var(--input-bg, rgba(255,255,255,.06)); border: 1px solid var(--input-border, rgba(255,255,255,.15));
    color: inherit; border-radius: 10px; padding: .45rem .6rem; font: inherit; font-size: .88rem; }
  .va-go, .va-off { border: none; border-radius: 10px; padding: .45rem .7rem; cursor: pointer; font: inherit; font-size: .85rem; font-weight: 600; }
  .va-go { background: linear-gradient(135deg, #2b6cff, #8a3dff); color: #fff; }
  .va-off { background: rgba(255,90,106,.15); color: #ff7a88; }
  `;
  const style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);

  // ---------- elements ----------
  const btn = document.createElement('button');
  btn.className = 'va-btn';
  btn.type = 'button';
  btn.innerHTML = '🎙️<span class="va-slash"></span>';
  const card = document.createElement('div');
  card.className = 'va-card';
  card.innerHTML = `
    <div class="va-head"><div class="va-orb"></div><div class="va-title">Hey Valk</div><button class="va-x" type="button" title="Hide">✕</button></div>
    <div class="va-status"></div>
    <div class="va-q"></div>
    <div class="va-a"></div>
    <form class="va-row"><input class="va-input" maxlength="300" placeholder="Or type a question…" autocomplete="off"><button class="va-go" type="submit">Ask</button></form>
    <div class="va-row"><button class="va-off" type="button">⏻ Turn off Hey Valk</button></div>`;
  const $ = (sel) => card.querySelector(sel);
  function mount() { document.body.appendChild(btn); document.body.appendChild(card); }
  if (document.body) mount(); else document.addEventListener('DOMContentLoaded', mount);

  // ---------- state ----------
  let enabled = false;
  let recog = null;
  let recogRunning = false;
  let awakeUntil = 0;
  let busy = false; // thinking or speaking — ignore the mic meanwhile
  let restartTimer = null;
  let hideTimer = null;
  let errorStreak = 0;
  const history = [];

  function setBtn(mode) {
    btn.classList.toggle('on', enabled);
    btn.classList.remove('awake', 'thinking', 'speaking');
    if (enabled && mode) btn.classList.add(mode);
    card.classList.toggle('listening', mode === 'awake');
    card.classList.toggle('speaking', mode === 'speaking');
    btn.title = enabled ? 'Hey Valk is ON — say "Hey Valk…" (click to turn off)' : 'Hey Valk is OFF — click to turn on';
  }
  function status(text) { $('.va-status').textContent = text || ''; }
  function showCard(autoHideMs) {
    card.classList.add('show');
    clearTimeout(hideTimer);
    if (autoHideMs) hideTimer = setTimeout(() => { if (!busy && document.activeElement !== $('.va-input')) card.classList.remove('show'); }, autoHideMs);
  }
  function hideCard() { clearTimeout(hideTimer); card.classList.remove('show'); }
  function toast(msg) {
    const t = document.getElementById('app-toast') || document.querySelector('.app-toast');
    if (t) { t.textContent = msg; t.classList.add('show'); setTimeout(() => t.classList.remove('show'), 2500); }
  }

  // ---------- talking ----------
  let voice = null;
  function pickVoice() {
    if (!window.speechSynthesis) return;
    const vs = speechSynthesis.getVoices();
    voice = vs.find((v) => /Google US English/i.test(v.name))
      || vs.find((v) => /Samantha|Aria|Jenny|Zira/i.test(v.name))
      || vs.find((v) => /^en[-_]US/i.test(v.lang))
      || vs.find((v) => /^en/i.test(v.lang)) || null;
  }
  if (window.speechSynthesis) { pickVoice(); speechSynthesis.onvoiceschanged = pickVoice; }

  function speak(text) {
    return new Promise((resolve) => {
      if (!window.speechSynthesis || !text) return resolve();
      speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(text.replace(/[*_#`]/g, ''));
      if (voice) u.voice = voice;
      u.rate = 1.03;
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      u.onend = finish;
      u.onerror = finish;
      // Safety net: Chrome sometimes never fires onend.
      setTimeout(finish, 2000 + text.length * 90);
      speechSynthesis.speak(u);
    });
  }

  function chime(up) {
    try {
      const ctx = chime.ctx || (chime.ctx = new (window.AudioContext || window.webkitAudioContext)());
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.type = 'sine';
      const t = ctx.currentTime;
      o.frequency.setValueAtTime(up ? 660 : 880, t);
      o.frequency.exponentialRampToValueAtTime(up ? 1320 : 520, t + 0.16);
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.18, t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.22);
      o.connect(g).connect(ctx.destination);
      o.start(t); o.stop(t + 0.25);
    } catch (_) { /* no audio, fine */ }
  }

  // ---------- asking ----------
  function getPosition() {
    return new Promise((resolve) => {
      if (!navigator.geolocation) return resolve(null);
      navigator.geolocation.getCurrentPosition((p) => resolve(p.coords), () => resolve(null), { timeout: 6000, maximumAge: 600000 });
    });
  }

  async function ask(question) {
    question = String(question || '').trim();
    if (!question) return;
    const lower = question.toLowerCase().replace(/[.!?]+$/, '');
    if (/^(turn (yourself )?off|stop listening|go to sleep|shut down|disable( yourself)?)$/.test(lower)) {
      await speak('Okay, turning off. Press the microphone button to turn me back on.');
      setEnabled(false);
      return;
    }
    if (/^(stop|never ?mind|cancel|shut up|be quiet|quiet)$/.test(lower)) {
      if (window.speechSynthesis) speechSynthesis.cancel();
      status(enabled ? 'Say "Hey Valk…"' : '');
      showCard(2500);
      return;
    }
    busy = true;
    stopRecog();
    awakeUntil = 0;
    $('.va-q').textContent = `“${question}”`;
    $('.va-a').textContent = '';
    status('Thinking…');
    setBtn('thinking');
    showCard();
    const payload = { q: question, tz: Intl.DateTimeFormat().resolvedOptions().timeZone, history: history.slice(-6) };
    if (/weather|forecast|rain|snow|how (hot|cold)|temperature/i.test(question) && !/\b(in|for|at)\s+[a-z]/i.test(question)) {
      const pos = await getPosition();
      if (pos) { payload.lat = pos.latitude; payload.lon = pos.longitude; }
    }
    let answer;
    try {
      const r = await fetch('/api/assistant', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      const data = await r.json().catch(() => ({}));
      answer = data.text || data.error || 'Sorry, I had trouble with that.';
    } catch (_) {
      answer = "I can't reach Valk right now — check your internet.";
    }
    history.push({ q: question, a: answer });
    if (history.length > 10) history.shift();
    $('.va-a').textContent = answer;
    status('');
    setBtn('speaking');
    await speak(answer);
    busy = false;
    setBtn(null);
    status(enabled ? (SR ? 'Say "Hey Valk…" to ask another' : '') : '');
    showCard(9000);
    if (enabled) startRecog();
  }

  // ---------- listening ----------
  function handleTranscript(text, isFinal) {
    if (busy) return;
    const now = Date.now();
    const m = text.match(WAKE_RE);
    if (m) {
      const rest = m[1].trim();
      if (now > awakeUntil) chime(true);
      awakeUntil = now + AWAKE_MS;
      setBtn('awake');
      status('Listening…');
      $('.va-q').textContent = rest ? `“${rest}”` : '';
      $('.va-a').textContent = '';
      showCard();
      if (isFinal) {
        if (rest.replace(/[^a-z0-9]/gi, '').length) ask(rest);
      }
      return;
    }
    if (now < awakeUntil) {
      // Said "Hey Valk", paused, then asked.
      $('.va-q').textContent = `“${text.trim()}”`;
      if (isFinal && text.trim()) ask(text.trim());
    }
  }

  function buildRecog() {
    const r = new SR();
    r.continuous = true;
    r.interimResults = true;
    r.lang = navigator.language && /^en/i.test(navigator.language) ? navigator.language : 'en-US';
    r.onresult = (e) => {
      errorStreak = 0;
      for (let i = e.resultIndex; i < e.results.length; i++) {
        handleTranscript(e.results[i][0].transcript, e.results[i].isFinal);
      }
    };
    r.onerror = (e) => {
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
        setEnabled(false);
        toast('🎙️ Hey Valk needs microphone permission');
        status('Microphone is blocked — allow it in your browser to use Hey Valk.');
        showCard(6000);
      } else if (e.error !== 'no-speech' && e.error !== 'aborted') {
        errorStreak++;
      }
    };
    r.onend = () => {
      recogRunning = false;
      if (awakeUntil && Date.now() > awakeUntil && !busy) { awakeUntil = 0; setBtn(null); status('Say "Hey Valk…"'); }
      if (enabled && !busy) {
        clearTimeout(restartTimer);
        restartTimer = setTimeout(startRecog, Math.min(250 * Math.pow(2, errorStreak), 15000));
      }
    };
    return r;
  }

  // The chat box's own 🎤 dictation button uses speech recognition too, and browsers only allow
  // one at a time — so step aside while it's dictating, and come back when it's done.
  function dictating() { const m = document.getElementById('mic-btn'); return !!(m && m.classList.contains('listening')); }
  document.addEventListener('click', (e) => {
    if (e.target.closest && e.target.closest('#mic-btn') && !dictating()) stopRecog();
  }, true);
  const micWatch = setInterval(() => {
    const m = document.getElementById('mic-btn');
    if (!m) return;
    clearInterval(micWatch);
    new MutationObserver(() => { if (!dictating() && enabled && !busy) { clearTimeout(restartTimer); restartTimer = setTimeout(startRecog, 400); } })
      .observe(m, { attributes: true, attributeFilter: ['class'] });
  }, 1000);

  function startRecog() {
    if (!SR || !enabled || busy || recogRunning || dictating()) return;
    if (!recog) recog = buildRecog();
    try { recog.start(); recogRunning = true; } catch (_) { /* already started */ }
  }
  function stopRecog() {
    clearTimeout(restartTimer);
    if (recog && recogRunning) { try { recog.abort(); } catch (_) {} }
    recogRunning = false;
  }

  // Drop "awake" state if nothing followed the wake word.
  setInterval(() => {
    if (awakeUntil && Date.now() > awakeUntil && !busy) {
      awakeUntil = 0;
      setBtn(null);
      status(enabled ? 'Say "Hey Valk…"' : '');
      $('.va-q').textContent = '';
    }
  }, 1000);

  function setEnabled(on, quiet) {
    enabled = !!on;
    try { localStorage.setItem(STORE_KEY, enabled ? '1' : '0'); } catch (_) {}
    awakeUntil = 0;
    if (enabled) {
      setBtn(null);
      if (SR) {
        startRecog();
        if (!quiet) { chime(true); status('Hey Valk is on — say "Hey Valk, what\'s 1 + 1?"'); $('.va-q').textContent = ''; $('.va-a').textContent = ''; showCard(5000); }
      } else if (!quiet) {
        status("Your browser can't listen for \"Hey Valk\" (try Chrome or Edge) — but you can type questions here.");
        $('.va-q').textContent = ''; $('.va-a').textContent = '';
        showCard();
        $('.va-input').focus();
      }
    } else {
      stopRecog();
      if (window.speechSynthesis) speechSynthesis.cancel();
      busy = false;
      setBtn(null);
      if (!quiet) { chime(false); hideCard(); toast('🎙️ Hey Valk is off'); }
    }
  }

  btn.addEventListener('click', () => setEnabled(!enabled));
  $('.va-x').addEventListener('click', hideCard);
  $('.va-off').addEventListener('click', () => setEnabled(false));
  $('.va-row').addEventListener('submit', (e) => {
    e.preventDefault();
    const inp = $('.va-input');
    const q = inp.value;
    inp.value = '';
    ask(q);
  });
  document.addEventListener('visibilitychange', () => { if (!document.hidden && enabled) startRecog(); });

  // Remember on/off between visits. Speech recognition needs a click first in some browsers, so if
  // it was on, start quietly and fall back gracefully if the browser refuses.
  setBtn(null);
  let saved = '0';
  try { saved = localStorage.getItem(STORE_KEY) || '0'; } catch (_) {}
  if (saved === '1') setEnabled(true, true);
})();
