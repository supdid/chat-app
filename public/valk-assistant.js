// "Hey Valk" — a Siri-style voice assistant built into Valk.
// Press the 🎙️ button (bottom-left) to turn it on; then say "Hey Valk, what's 1 + 1?" and it
// answers out loud. Press the button again to turn it off. Listening uses the browser's speech
// recognition (Chrome/Edge/Safari) on the microphone you pick in the card; the answers come
// from the server's /api/assistant.
(function () {
  'use strict';
  if (window.__valkAssistant) return;
  window.__valkAssistant = true;

  const STORE_KEY = 'valkAssistantOn';
  const MIC_KEY = 'valkAssistantMic';
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  // Speech-to-text writes "Hey Valk" a lot of different ways — accept the common ones.
  const WAKE_WORDS = 'valk|valks|volk|vulk|vault|volt|val|valve|vogue|vowel|walk|falk|balk|bulk|fault|folk|fog|valc|vac|vok|volc|valcke|valky|valkie|vaulk|bach|bok|vox|faulk';
  const WAKE_RE = new RegExp(`(?:^|\\b)(?:(?:hey|hay|hi|ok|okay|yo)[\\s,.!]+(?:${WAKE_WORDS})|a[\\s,]+(?:valk|volk|vulk|vaulk)|^\\s*(?:valk|volk|vulk))\\b[\\s,.!?]*(.*)$`, 'i');
  const AWAKE_MS = 8000;
  const PLATFORM = /CrOS/.test(navigator.userAgent) ? 'chromeos' : /Android/.test(navigator.userAgent) ? 'android'
    : /iPhone|iPad/.test(navigator.userAgent) ? 'ios' : /Linux/.test(navigator.userAgent) ? 'linux'
    : /Mac/.test(navigator.userAgent) ? 'mac' : /Win/.test(navigator.userAgent) ? 'windows' : '';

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
  .va-btn.on { background: linear-gradient(135deg, #2b6cff, #8a3dff); }
  .va-btn.on.hearing { box-shadow: 0 0 0 4px rgba(140,110,255,.55); }
  .va-btn.awake { animation: va-pulse .9s ease-in-out infinite; background: linear-gradient(135deg, #00c2ff, #b33dff); }
  .va-btn.thinking { animation: va-spin 1s linear infinite; }
  .va-btn.speaking { animation: va-pulse .5s ease-in-out infinite; background: linear-gradient(135deg, #ff3db8, #7a3dff); }
  .va-btn.paused { opacity: .55; }
  @keyframes va-pulse { 0%,100% { transform: scale(1); box-shadow: 0 0 10px 2px rgba(150,110,255,.7); } 50% { transform: scale(1.15); box-shadow: 0 0 22px 6px rgba(150,110,255,.9); } }
  @keyframes va-spin { from { filter: hue-rotate(0deg); } to { filter: hue-rotate(360deg); } }
  .va-heard { position: fixed; left: calc(max(0.75rem, env(safe-area-inset-left)) + 2.9rem); bottom: calc(max(0.75rem, env(safe-area-inset-bottom)) + 3.25rem);
    max-width: min(18rem, calc(100vw - 5rem)); z-index: 3000; padding: .3rem .6rem; border-radius: 999px; font-size: .78rem;
    background: var(--menu-panel-bg, rgba(6,14,22,.88)); color: var(--text-muted, #a7bdd1); border: 1px solid var(--panel-border, rgba(255,255,255,.1));
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis; opacity: 0; transition: opacity .2s; pointer-events: none; }
  .va-heard.show { opacity: 1; }
  .va-card { position: fixed; left: max(0.75rem, env(safe-area-inset-left)); bottom: calc(max(0.75rem, env(safe-area-inset-bottom)) + 5.8rem);
    width: min(22rem, calc(100vw - 1.5rem)); max-height: calc(100vh - 8rem); overflow-y: auto; z-index: 3000; color: var(--text-color, #fff);
    background: var(--menu-panel-bg, rgba(6,14,22,.88)); backdrop-filter: blur(16px); border: 1px solid var(--panel-border, rgba(255,255,255,.1));
    border-radius: 16px; box-shadow: 0 10px 30px rgba(0,0,0,.4); padding: .8rem .9rem; font-size: .92rem;
    opacity: 0; transform: translateY(8px) scale(.98); pointer-events: none; transition: opacity .18s, transform .18s; }
  .va-card.show { opacity: 1; transform: none; pointer-events: auto; }
  .va-head { display: flex; align-items: center; gap: .5rem; margin-bottom: .45rem; }
  .va-orb { width: 1.4rem; height: 1.4rem; border-radius: 50%; background: radial-gradient(circle at 35% 35%, #8ff, #6a5cff 55%, #c03dff); flex: none; }
  .va-card.listening .va-orb, .va-card.speaking .va-orb { animation: va-pulse .8s ease-in-out infinite; }
  .va-title { font-weight: 700; flex: 1; }
  .va-x, .va-gear { background: none; border: none; color: var(--text-muted, #aaa); cursor: pointer; font-size: 1rem; padding: .1rem .3rem; }
  .va-status { color: var(--text-muted, #a7bdd1); font-size: .82rem; margin-bottom: .35rem; min-height: 1em; }
  .va-status.err { color: #ff8a96; }
  .va-q { font-style: italic; color: var(--text-muted, #a7bdd1); margin-bottom: .3rem; word-wrap: break-word; }
  .va-a { font-size: 1.02rem; line-height: 1.35; word-wrap: break-word; white-space: pre-wrap; }
  .va-actions { display: flex; flex-wrap: wrap; gap: .4rem; margin-top: .5rem; }
  .va-actions:empty { display: none; }
  .va-action { display: inline-block; text-decoration: none; background: linear-gradient(135deg, #18b56a, #12a0c8); color: #fff; font-weight: 600;
    border-radius: 10px; padding: .45rem .75rem; font-size: .86rem; }
  .va-row { display: flex; gap: .4rem; margin-top: .6rem; align-items: center; }
  .va-input, .va-mic { flex: 1; min-width: 0; background: var(--input-bg, rgba(255,255,255,.06)); border: 1px solid var(--input-border, rgba(255,255,255,.15));
    color: inherit; border-radius: 10px; padding: .45rem .6rem; font: inherit; font-size: .88rem; }
  .va-mic option { color: #000; }
  .va-go, .va-off { border: none; border-radius: 10px; padding: .45rem .7rem; cursor: pointer; font: inherit; font-size: .85rem; font-weight: 600; }
  .va-go { background: linear-gradient(135deg, #2b6cff, #8a3dff); color: #fff; }
  .va-off { background: rgba(255,90,106,.15); color: #ff7a88; }
  .va-meter { flex: 1; height: .45rem; border-radius: 99px; background: rgba(255,255,255,.1); overflow: hidden; }
  .va-meter > i { display: block; height: 100%; width: 0; background: linear-gradient(90deg, #2bd47a, #f3d02b, #ff5a6a); transition: width .08s; }
  .va-small { font-size: .75rem; color: var(--text-muted, #a7bdd1); }
  .va-settings { display: none; border-top: 1px solid var(--panel-border, rgba(255,255,255,.1)); margin-top: .6rem; padding-top: .2rem; }
  .va-card.settings-open .va-settings, .va-card.mic-problem .va-settings { display: block; }
  `;
  const style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);

  // ---------- elements ----------
  const btn = document.createElement('button');
  btn.className = 'va-btn';
  btn.type = 'button';
  btn.innerHTML = '🎙️<span class="va-slash"></span>';
  const heard = document.createElement('div');
  heard.className = 'va-heard';
  const card = document.createElement('div');
  card.className = 'va-card';
  card.innerHTML = `
    <div class="va-head"><div class="va-orb"></div><div class="va-title">Hey Valk</div>
      <button class="va-gear" type="button" title="Microphone settings">⚙️</button><button class="va-x" type="button" title="Hide">✕</button></div>
    <div class="va-status"></div>
    <div class="va-q"></div>
    <div class="va-a"></div>
    <div class="va-actions"></div>
    <form class="va-row va-ask"><input class="va-input" maxlength="300" placeholder="Or type a question…" autocomplete="off"><button class="va-go" type="submit">Ask</button></form>
    <div class="va-settings">
      <div class="va-row"><span class="va-small">🎤</span><select class="va-mic" title="Which microphone Hey Valk listens to"><option value="">Default microphone</option></select></div>
      <div class="va-row"><span class="va-small">Mic level</span><div class="va-meter"><i></i></div></div>
      <div class="va-small va-tip" style="margin-top:.35rem">Talk and watch the bar move. If it barely moves, pick another mic or turn your mic volume up.</div>
    </div>
    <div class="va-row"><button class="va-off" type="button">⏻ Turn off Hey Valk</button></div>`;
  const $ = (sel) => card.querySelector(sel);
  function mount() { document.body.appendChild(btn); document.body.appendChild(heard); document.body.appendChild(card); }
  if (document.body) mount(); else document.addEventListener('DOMContentLoaded', mount);

  // ---------- state ----------
  let enabled = false;
  let recog = null;
  let recogRunning = false;
  let awakeUntil = 0;
  let busy = false; // thinking or speaking — ignore the mic meanwhile
  let restartTimer = null;
  let hideTimer = null;
  let heardTimer = null;
  let errorStreak = 0;
  let passive = false; // another Valk tab is the one listening
  let micStream = null;
  let micTrackMode = true; // pass the chosen mic's track to speech recognition (newer Chrome)
  let gotAudio = false;
  const history = [];

  function setBtn(mode) {
    btn.classList.toggle('on', enabled);
    btn.classList.toggle('paused', enabled && passive);
    btn.classList.remove('awake', 'thinking', 'speaking');
    if (enabled && mode) btn.classList.add(mode);
    card.classList.toggle('listening', mode === 'awake');
    card.classList.toggle('speaking', mode === 'speaking');
    btn.title = !enabled ? 'Hey Valk is OFF — click to turn on'
      : passive ? 'Hey Valk is listening in another Valk tab — click this tab to use it here'
      : 'Hey Valk is ON — say "Hey Valk…" (click to turn off)';
  }
  function status(text, isError) {
    const el = $('.va-status');
    el.textContent = text || '';
    el.classList.toggle('err', !!isError);
  }
  function showCard(autoHideMs) {
    card.classList.add('show');
    clearTimeout(hideTimer);
    if (autoHideMs) hideTimer = setTimeout(() => {
      if (!busy && !card.matches(':hover') && !card.contains(document.activeElement)) card.classList.remove('show');
    }, autoHideMs);
  }
  function hideCard() { clearTimeout(hideTimer); card.classList.remove('show', 'settings-open'); }
  function toast(msg) {
    const t = document.getElementById('app-toast') || document.querySelector('.app-toast');
    if (t) { t.textContent = msg; t.classList.add('show'); setTimeout(() => t.classList.remove('show'), 2500); }
  }
  function showHeard(text) {
    if (!text || card.classList.contains('show')) return;
    heard.textContent = `👂 ${text}`;
    heard.classList.add('show');
    clearTimeout(heardTimer);
    heardTimer = setTimeout(() => heard.classList.remove('show'), 2500);
  }
  function clearAnswer() { $('.va-q').textContent = ''; $('.va-a').textContent = ''; $('.va-actions').innerHTML = ''; }

  // ---------- microphone (picker + level meter) ----------
  let meterCtx = null, meterRaf = 0;
  async function openMic() {
    closeMic();
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return null;
    let deviceId = '';
    try { deviceId = localStorage.getItem(MIC_KEY) || ''; } catch (_) {}
    const audio = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
    if (deviceId) audio.deviceId = { exact: deviceId };
    try {
      micStream = await navigator.mediaDevices.getUserMedia({ audio });
    } catch (err) {
      if (deviceId && err && err.name === 'OverconstrainedError') {
        try { localStorage.removeItem(MIC_KEY); } catch (_) {}
        return openMic();
      }
      throw err;
    }
    fillMicList();
    startMeter();
    return micStream;
  }
  function closeMic() {
    cancelAnimationFrame(meterRaf);
    if (meterCtx) { try { meterCtx.close(); } catch (_) {} meterCtx = null; }
    if (micStream) { micStream.getTracks().forEach((t) => t.stop()); micStream = null; }
    $('.va-meter > i').style.width = '0';
    btn.classList.remove('hearing');
  }
  function startMeter() {
    try {
      meterCtx = new (window.AudioContext || window.webkitAudioContext)();
      const src = meterCtx.createMediaStreamSource(micStream);
      const an = meterCtx.createAnalyser();
      an.fftSize = 512;
      src.connect(an);
      const buf = new Uint8Array(an.fftSize);
      const bar = $('.va-meter > i');
      let lastHearing = 0;
      const tick = () => {
        an.getByteTimeDomainData(buf);
        let peak = 0;
        for (let i = 0; i < buf.length; i++) peak = Math.max(peak, Math.abs(buf[i] - 128));
        const lvl = Math.min(1, peak / 70);
        bar.style.width = `${Math.round(lvl * 100)}%`;
        const now = performance.now();
        if (lvl > 0.12) lastHearing = now;
        btn.classList.toggle('hearing', now - lastHearing < 250);
        meterRaf = requestAnimationFrame(tick);
      };
      tick();
    } catch (_) { /* meter is a nice-to-have */ }
  }
  async function fillMicList() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
    const sel = $('.va-mic');
    let saved = '';
    try { saved = localStorage.getItem(MIC_KEY) || ''; } catch (_) {}
    const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput' && d.deviceId !== 'communications');
    sel.innerHTML = '<option value="">Default microphone</option>' + devs.filter((d) => d.deviceId !== 'default').map((d, i) => {
      const label = (d.label || `Microphone ${i + 1}`).replace(/</g, '&lt;');
      return `<option value="${d.deviceId.replace(/"/g, '&quot;')}"${d.deviceId === saved ? ' selected' : ''}>${label}</option>`;
    }).join('');
  }
  $('.va-mic').addEventListener('change', async (e) => {
    try { localStorage.setItem(MIC_KEY, e.target.value); } catch (_) {}
    if (!enabled) return;
    stopRecog();
    try { await openMic(); } catch (_) {}
    micTrackMode = true;
    startRecog();
    status('Switched mic — say "Hey Valk…" to test it.');
  });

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
      const u = new SpeechSynthesisUtterance(text.replace(/[*_#`]/g, '').replace(/https?:\/\/\S+/g, ''));
      if (voice) u.voice = voice;
      u.rate = 1.03;
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      u.onend = finish;
      u.onerror = finish;
      setTimeout(finish, 2500 + text.length * 90); // Chrome sometimes never fires onend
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

  function renderActions(data) {
    const box = $('.va-actions');
    box.innerHTML = '';
    if (data.game && /^[a-z0-9-]+\.html$/.test(data.game.page)) {
      // Use the room's own game link (it carries the room code + name) when we're in a room.
      const existing = document.querySelector(`a[href^="${data.game.page}"]`);
      const a = document.createElement('a');
      a.className = 'va-action';
      a.href = existing && existing.getAttribute('href') ? existing.getAttribute('href') : data.game.page;
      a.target = '_blank';
      a.rel = 'noopener';
      a.textContent = data.game.label || '▶ Play';
      box.appendChild(a);
    }
    if (data.link && /^https:\/\//.test(data.link.url)) {
      const a = document.createElement('a');
      a.className = 'va-action';
      a.href = data.link.url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = data.link.label || 'Open link';
      box.appendChild(a);
    }
  }

  async function ask(question) {
    question = String(question || '').trim();
    if (!question) return;
    const lower = question.toLowerCase().replace(/[.!?]+$/, '');
    if (/^(turn (yourself )?off|stop listening|go to sleep|shut down|disable( yourself)?|turn off hey valk)$/.test(lower)) {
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
    clearAnswer();
    $('.va-q').textContent = `“${question}”`;
    status('Thinking…');
    setBtn('thinking');
    showCard();
    const payload = { q: question, tz: Intl.DateTimeFormat().resolvedOptions().timeZone, platform: PLATFORM, history: history.slice(-6) };
    if (/weather|forecast|rain|snow|how (hot|cold)|temperature/i.test(question) && !/\b(in|for|at)\s+[a-z]/i.test(question)) {
      const pos = await getPosition();
      if (pos) { payload.lat = pos.latitude; payload.lon = pos.longitude; }
    }
    let data = {};
    try {
      const r = await fetch('/api/assistant', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      data = await r.json().catch(() => ({}));
    } catch (_) {
      data = { text: "I can't reach Valk right now — check your internet." };
    }
    const answer = data.text || data.error || 'Sorry, I had trouble with that.';
    history.push({ q: question, a: answer });
    if (history.length > 10) history.shift();
    $('.va-a').textContent = answer;
    renderActions(data);
    status('');
    setBtn('speaking');
    await speak(answer);
    busy = false;
    setBtn(null);
    status(enabled ? (SR ? 'Say "Hey Valk…" to ask another' : '') : '');
    showCard(data.link || data.game ? 20000 : 10000);
    if (enabled) startRecog();
  }

  // ---------- listening ----------
  function handleTranscript(text, isFinal) {
    if (busy) return;
    showHeard(text.trim());
    const now = Date.now();
    const m = text.match(WAKE_RE);
    if (m) {
      const rest = m[1].trim();
      if (now > awakeUntil) chime(true);
      awakeUntil = now + AWAKE_MS;
      setBtn('awake');
      status('Listening…');
      clearAnswer();
      $('.va-q').textContent = rest ? `“${rest}”` : '';
      showCard();
      if (isFinal && rest.replace(/[^a-z0-9]/gi, '').length) ask(rest);
      return;
    }
    if (now < awakeUntil) {
      // Said "Hey Valk", paused, then asked.
      $('.va-q').textContent = `“${text.trim()}”`;
      awakeUntil = now + AWAKE_MS;
      if (isFinal && text.trim()) ask(text.trim());
    }
  }

  const ERRORS = {
    'audio-capture': "I can't find a working microphone. Plug one in or pick another one in ⚙️.",
    network: "Speech recognition can't reach the internet right now. I'll keep trying.",
    'language-not-supported': "Your browser can't listen in this language. Try Chrome or Edge.",
  };

  function buildRecog() {
    const r = new SR();
    r.continuous = true;
    r.interimResults = true;
    r.maxAlternatives = 1;
    r.lang = navigator.language && /^en/i.test(navigator.language) ? navigator.language : 'en-US';
    r.onaudiostart = () => { gotAudio = true; };
    r.onresult = (e) => {
      errorStreak = 0;
      for (let i = e.resultIndex; i < e.results.length; i++) {
        handleTranscript(e.results[i][0].transcript, e.results[i].isFinal);
      }
    };
    r.onerror = (e) => {
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
        setEnabled(false, true);
        toast('🎙️ Hey Valk needs microphone permission');
        status('Your microphone is blocked. Click the 🔒 next to the website address, allow the Microphone, then turn Hey Valk on again.', true);
        clearAnswer();
        showCard();
        return;
      }
      if (e.error === 'no-speech' || e.error === 'aborted') return;
      errorStreak++;
      // If listening through the picked mic's track isn't working, fall back to the default mic.
      if (micTrackMode && (e.error === 'audio-capture' || e.error === 'bad-grammar' || errorStreak >= 2)) micTrackMode = false;
      if (ERRORS[e.error] && errorStreak >= 2) {
        status(ERRORS[e.error], true);
        if (e.error === 'audio-capture') card.classList.add('mic-problem');
        showCard(8000);
      }
    };
    r.onend = () => {
      recogRunning = false;
      if (enabled && !busy && !passive) {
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
    if (!SR || !enabled || busy || recogRunning || passive || document.hidden || dictating()) return;
    if (!recog) recog = buildRecog();
    const track = micTrackMode && micStream && micStream.getAudioTracks()[0];
    try {
      if (track && track.readyState === 'live') recog.start(track);
      else recog.start();
      recogRunning = true;
    } catch (err) {
      // Older browsers don't take a mic track — use the default mic instead.
      if (track && err && err.name !== 'InvalidStateError') {
        micTrackMode = false;
        try { recog.start(); recogRunning = true; } catch (_) {}
      }
    }
  }
  function stopRecog() {
    clearTimeout(restartTimer);
    if (recog && recogRunning) { try { recog.abort(); } catch (_) {} }
    recogRunning = false;
  }

  // Only one Valk tab listens at a time (browsers only let one use speech recognition), and it's
  // the one you're looking at.
  const tabId = Math.random().toString(36).slice(2);
  const chan = 'BroadcastChannel' in window ? new BroadcastChannel('valk-assistant') : null;
  function claim() {
    if (!enabled || document.hidden) return;
    passive = false;
    setBtn(null);
    if (chan) chan.postMessage({ type: 'claim', tabId });
    startRecog();
  }
  if (chan) {
    chan.onmessage = (e) => {
      const d = e.data || {};
      if (d.type === 'claim' && d.tabId !== tabId && enabled) { passive = true; stopRecog(); setBtn(null); }
      if (d.type === 'off' && enabled) setEnabled(false, true);
    };
  }
  window.addEventListener('focus', claim);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) claim(); });

  // Drop "awake" state if nothing followed the wake word.
  setInterval(() => {
    if (awakeUntil && Date.now() > awakeUntil && !busy) {
      awakeUntil = 0;
      setBtn(null);
      status(enabled ? 'Say "Hey Valk…"' : '');
      $('.va-q').textContent = '';
    }
  }, 1000);

  async function setEnabled(on, quiet) {
    enabled = !!on;
    try { localStorage.setItem(STORE_KEY, enabled ? '1' : '0'); } catch (_) {}
    awakeUntil = 0;
    card.classList.remove('mic-problem');
    if (enabled) {
      passive = false;
      setBtn(null);
      if (!SR) {
        if (!quiet) {
          status("Your browser can't listen for \"Hey Valk\" (try Chrome or Edge) — but you can type questions here.");
          clearAnswer();
          showCard();
          $('.va-input').focus();
        }
        return;
      }
      if (!quiet) { chime(true); status('Starting your microphone…'); clearAnswer(); showCard(); }
      try {
        await openMic();
      } catch (err) {
        if (err && (err.name === 'NotAllowedError' || err.name === 'SecurityError')) {
          enabled = false;
          try { localStorage.setItem(STORE_KEY, '0'); } catch (_) {}
          setBtn(null);
          status('Your microphone is blocked. Click the 🔒 next to the website address, allow the Microphone, then press 🎙️ again.', true);
          clearAnswer();
          showCard();
          return;
        }
        if (err && err.name === 'NotFoundError') {
          status("I can't find a microphone. Plug one in, then press 🎙️ again.", true);
          showCard();
        }
      }
      if (!enabled) return;
      micTrackMode = true;
      gotAudio = false;
      claim();
      if (!quiet) status('Hey Valk is on — say "Hey Valk, what\'s 1 + 1?"');
      if (!quiet) showCard(6000);
      // If the browser never actually opened the mic for listening, say so instead of failing silently.
      setTimeout(() => {
        if (enabled && !passive && !gotAudio && !busy && SR && !document.hidden) {
          micTrackMode = !micTrackMode;
          stopRecog();
          startRecog();
          setTimeout(() => {
            if (enabled && !passive && !gotAudio && !busy) {
              status("I'm not hearing anything from your mic yet. Check the mic in ⚙️ below.", true);
              card.classList.add('mic-problem');
              showCard();
            }
          }, 4000);
        }
      }, 4000);
    } else {
      stopRecog();
      closeMic();
      if (window.speechSynthesis) speechSynthesis.cancel();
      busy = false;
      passive = false;
      setBtn(null);
      if (chan && !quiet) chan.postMessage({ type: 'off', tabId });
      if (!quiet) { chime(false); hideCard(); toast('🎙️ Hey Valk is off'); }
    }
  }

  btn.addEventListener('click', () => {
    if (enabled && passive) { claim(); status('Listening in this tab now.'); showCard(3000); return; }
    setEnabled(!enabled);
  });
  $('.va-x').addEventListener('click', hideCard);
  $('.va-gear').addEventListener('click', () => { card.classList.toggle('settings-open'); fillMicList(); });
  $('.va-off').addEventListener('click', () => setEnabled(false));
  $('.va-ask').addEventListener('submit', (e) => {
    e.preventDefault();
    const inp = $('.va-input');
    const q = inp.value;
    inp.value = '';
    ask(q);
  });

  // Remember on/off between visits.
  setBtn(null);
  let saved = '0';
  try { saved = localStorage.getItem(STORE_KEY) || '0'; } catch (_) {}
  if (saved === '1') setEnabled(true, true);
})();
