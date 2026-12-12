const express = require('express');
const multer = require('multer');
const http = require('http');
const { WebSocketServer } = require('ws');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { exec } = require('child_process');
const QRCode = require('qrcode');
const webpush = require('web-push');
const db = require('./db');
const patcher = require('./patcher');
const Anthropic = require('@anthropic-ai/sdk');

const app = express();
// Only trust X-Forwarded-For/X-Forwarded-Proto from a local reverse proxy (a cloudflared quick
// tunnel in front of this process in production, see chat-app-tunnel.service — not nginx, despite
// what an earlier version of this comment claimed) — without this, req.ip (used by
// isAuthRateLimited) resolves to the proxy's own loopback address for every request, collapsing
// every visitor into one shared rate-limit bucket.
app.set('trust proxy', 'loopback');
// Found by a CORS/headers/transport-trust audit: 'trust proxy' above only governs req.ip on
// Express HTTP routes — it has no effect on the raw WebSocket upgrade request (see wss.on
// ('connection', ...) below), which used to trust X-Forwarded-For unconditionally regardless of
// who the immediate TCP peer actually is. This app also listens on all interfaces (server.listen
// below passes no host), so anyone able to reach this machine's IP:PORT directly — bypassing the
// Cloudflare tunnel (chat-app-tunnel.service) entirely — could spoof X-Forwarded-For per
// connection and evade both isWsConnectRateLimited and MAX_SCORPTURE_VIEWERS_PER_IP, both of
// which are keyed on ws._ip. Replicates the same "only trust it from loopback" boundary manually.
function isFromTrustedProxy(remoteAddress) {
  return remoteAddress === '127.0.0.1' || remoteAddress === '::1' || remoteAddress === '::ffff:127.0.0.1';
}
app.disable('x-powered-by'); // no reason to hand out the framework/version for free
const server = http.createServer(app);
// ws defaults to a 100MiB maxPayload when unset — any connected client (getting one just needs an
// open WS connection, no auth) could send a single message up to that size, which the server
// fully buffers and JSON.parses before any of this file's own per-field size checks (e.g.
// bc-block's 2000-change cap, bc-blueprint-save's 20000-block cap) ever get a chance to run. The
// largest legitimate incoming payload is a maximal Build Craft blueprint save (20,000 blocks,
// well under 1MB in practice) — 4MB leaves generous headroom for that while still being a ~25x
// reduction from the default, closing off the bulk of the DoS risk from an oversized frame.
const WS_MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;
const wss = new WebSocketServer({ server, maxPayload: WS_MAX_PAYLOAD_BYTES });
// Same reasoning as the per-connection ws.on('error', ...) handler further down (see its comment
// for the full unhandled-'error'-event-crashes-the-process mechanism this guards against) — this
// one is at the WebSocketServer level itself, for anything that could go wrong before an
// individual connection even exists (e.g. during the upgrade handshake). Manual testing against a
// scratch server found the specific handshake-malformation cases actually tried degrade gracefully
// on their own (ws responds with a normal HTTP 400, no crash) rather than reaching this — but
// costs nothing to have as defense-in-depth against whatever wasn't tried.
wss.on('error', (err) => {
  // See the matching try/catch on the per-connection ws.on('error', ...) handler further down for
  // why this is wrapped: a failure inside reportError itself (a synchronous DB write) must never
  // become the very crash this handler exists to prevent.
  try {
    reportError('server', err, { wssError: true });
  } catch {
    // Deliberately swallowed.
  }
});
// Found by the WS-connection-liveness audit: there was no heartbeat of any kind, application- or
// OS-level (no socket.setKeepAlive, no server.timeout — and even if there were, HTTP timeouts
// don't apply to a socket already handed off to ws after upgrade). A connection whose peer
// vanishes WITHOUT a clean TCP close (WiFi-to-cellular handoff, a backgrounded mobile browser, an
// elevator) is invisible to this app until the kernel itself eventually errors the socket out —
// 15-30+ minutes on stock Linux (bounded by tcp_retries2, and only IF the server happens to write
// to that socket in the meantime; a truly idle zombie can sit indefinitely). The concrete,
// user-visible cost: several minigames (Firefight, Tic-Tac-Toe/Connect Four, Chess) assign exactly
// two fixed seats per room, freed only from the ws 'close' handler — a zombied duelist's seat stays
// "occupied" until reaped, so a real player reconnecting after a dropped connection lands as a
// spectator in their OWN game with no way to reclaim their seat. Standard ws heartbeat: ping every
// connection on an interval, terminate() (not close() — the whole point is a peer that can't
// complete a clean close) anyone that didn't pong since the last one. terminate() still fires the
// existing 'close' event, so every leaveX() cleanup already wired to it (leaveFg/leaveTt/leaveCh/
// etc., see the close handler further down) runs exactly the same way — no separate cleanup path
// needed. 30s chosen against this app's fastest-moving real-time stream (Firefight's fg-pos, ~10/s)
// — bounds worst-case seat-blocking to under a minute, versus today's 15-30+ minutes or unbounded.
const HEARTBEAT_INTERVAL_MS = Number(process.env.HEARTBEAT_INTERVAL_MS ?? 30000);
setInterval(() => {
  for (const client of wss.clients) {
    if (client.isAlive === false) {
      client.terminate();
      continue;
    }
    client.isAlive = false;
    client.ping();
  }
}, HEARTBEAT_INTERVAL_MS);
// Registered this early so every route below — including the self-healing routes, which are
// defined before the rest of the app's routes — can read req.body on POST requests.
// /stripe/webhook is the one exception: Stripe's signature check needs the exact raw bytes it
// sent, so that route reads its own body with express.raw (see the Stripe section below).
const jsonBodyParser = express.json();
app.use((req, res, next) => (req.path === '/stripe/webhook' ? next() : jsonBodyParser(req, res, next)));

// ---- Push notifications (real OS/browser push, delivered even with the tab/app closed —
// unlike the in-tab `Notification` API, which only fires while a page is open). Keys are
// generated once (via `node -e "require('web-push').generateVAPIDKeys()"`) and kept out of
// git since the private key would let anyone impersonate this server to push subscribers.
const vapidKeys = require('./vapid-keys.json');
webpush.setVapidDetails('mailto:admin@example.com', vapidKeys.publicKey, vapidKeys.privateKey);

// /push/subscribe and /admin/push/subscribe are both otherwise-unauthenticated (by design — a
// pre-account or non-admin-signed-in browser still needs to be able to subscribe), and previously
// accepted any subscription.endpoint at face value. The web-push library itself does no
// origin-checking either (it just url.parse()s whatever's given and issues an https.request() to
// it) — so an attacker who generates their own valid EC subscription keys (trivial, no browser
// needed) could register an arbitrary internal host:port as their "endpoint" and this server would
// later open an outbound HTTPS connection to it the next time any real push fires. This allowlist
// closes that off at intake; a legitimate browser's PushManager only ever produces an endpoint on
// one of these hosts.
const PUSH_ENDPOINT_ALLOWED_HOSTS = [
  'fcm.googleapis.com', // Chrome/Edge/Android
  'updates.push.services.mozilla.com', // Firefox
  'web.push.apple.com', // Safari
];
function isValidPushEndpoint(endpoint) {
  let url;
  try { url = new URL(endpoint); } catch { return false; }
  if (url.protocol !== 'https:') return false;
  return PUSH_ENDPOINT_ALLOWED_HOSTS.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`));
}

// The webpush.sendNotification(...).catch(404/410 cleanup) pattern was copy-pasted verbatim at
// every call site that needed it over many sessions — extracted once. onGone defaults to the
// regular per-device subscription table; the admin-notifications path is the one caller that
// passes a different one (db.removeAdminPushSubscription).
// ||spoiler|| text is never shown in a notification preview.
function hideSpoilers(text) {
  return typeof text === 'string' ? text.replace(/\|\|([\s\S]+?)\|\|/g, '▒▒▒▒') : text;
}

// ---- Do Not Disturb (see dnd_settings in db.js). Kept in memory; checked before every push.
const dndSettings = new Map();
function loadDndSettings() {
  for (const r of db.getAllDndSettings()) {
    dndSettings.set(r.key, { until: r.until || 0, schedStart: r.sched_start, schedEnd: r.sched_end, tz: r.tz });
  }
}
function minutesNowInTz(tz, now) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz || 'UTC', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' }).formatToParts(new Date(now));
    const h = +parts.find((p) => p.type === 'hour').value;
    const m = +parts.find((p) => p.type === 'minute').value;
    return h * 60 + m;
  } catch {
    return null;
  }
}
function isDndActive(s, now = Date.now()) {
  if (!s) return false;
  if (s.until && s.until > now) return true;
  if (s.schedStart == null || s.schedEnd == null || s.schedStart === s.schedEnd) return false;
  const mins = minutesNowInTz(s.tz, now);
  if (mins == null) return false;
  return s.schedStart < s.schedEnd ? mins >= s.schedStart && mins < s.schedEnd : mins >= s.schedStart || mins < s.schedEnd;
}
function isPushMuted(sub) {
  if (isDndActive(dndSettings.get(`ep:${sub.endpoint}`))) return true;
  return !!sub.accountId && isDndActive(dndSettings.get(`acct:${sub.accountId}`));
}

function sendPushToSubs(subs, payload, onGone = (endpoint) => db.removePushSubscription(endpoint)) {
  subs = subs.filter((sub) => !isPushMuted(sub));
  let obj = payload;
  if (typeof payload === 'string') { try { obj = JSON.parse(payload); } catch { obj = null; } }
  if (obj && typeof obj === 'object') obj = { ...obj, body: hideSpoilers(obj.body), title: hideSpoilers(obj.title) };
  const body = obj && typeof obj === 'object' ? JSON.stringify(obj) : payload;
  for (const sub of subs) {
    webpush.sendNotification(sub.subscription, body).catch((err) => {
      if (err.statusCode === 404 || err.statusCode === 410) onGone(sub.endpoint);
    });
  }
}

// Sends a push to everyone subscribed in a room except the sender. Only bothers with
// subscribers who aren't currently an open WS client in that room — if they're connected,
// they already got the message live plus the in-tab Notification, so a system push on top
// would just be a duplicate popup.
// "Mute this room" / "mentions only", per device (ep:) or per account (acct:).
const roomNotifyPrefs = new Map(); // `${key}|${code}` -> { mode, until }
for (const r of db.getAllRoomNotifyPrefs()) roomNotifyPrefs.set(`${r.key}|${r.room_code}`, { mode: r.mode, until: r.until || 0 });
function roomNotifyModeFor(sub, code, now = Date.now()) {
  for (const key of [sub.accountId ? `acct:${sub.accountId}` : null, `ep:${sub.endpoint}`]) {
    if (!key) continue;
    const p = roomNotifyPrefs.get(`${key}|${code}`);
    if (p && (!p.until || p.until > now)) return p.mode;
  }
  return 'all';
}
function textMentions(text, name) {
  if (!text || !name) return false;
  const re = /@(\S+)/g;
  let m;
  while ((m = re.exec(text))) {
    const token = m[1].replace(/[.,!?;:]+$/, '').toLowerCase();
    if (token === name.toLowerCase() || token === 'everyone') return true;
  }
  return false;
}
// What a notification should say for a message (polls store JSON in text, /me is an action).
function messagePreviewText(entry) {
  if (entry.mediaType === 'poll') {
    try { return `📊 Poll: ${JSON.parse(entry.text).question}`; } catch { return '📊 Poll'; }
  }
  if (entry.kind === 'me') return `* ${entry.name} ${entry.text}`;
  if (entry.kind === 'checklist') return `☑️ Checklist: ${entry.text}`;
  if (entry.kind === 'call') return `📞 ${entry.name} started a voice call — tap to join`;
  if (entry.kind === 'watch') return `📺 Watch together: ${entry.text}`;
  if (entry.kind === 'ttal') return '🤥 Two truths and a lie — can you spot the lie?';
  if (entry.kind === 'myquiz') return `❓ Quiz: ${entry.text}`;
  if (entry.kind === 'wheel') return String(entry.text).replace(/\*\*/g, '');
  if (entry.kind === 'story' && entry.meta) return `📖 Story: ${entry.meta.lines[0].t}`;
  return entry.text || (entry.mediaType ? `sent a${entry.mediaType === 'image' ? 'n' : ''} ${entry.mediaType}` : '');
}

function pushNewMessage(code, entry) {
  const room = rooms.get(code);
  const connectedNames = new Set(room ? [...room.clients].map((c) => c.profile.name) : []);
  const subs = db.getPushSubscriptionsForRoom(code);
  const body = messagePreviewText(entry);
  const payload = JSON.stringify({ title: entry.name, body, roomCode: code, messageId: entry.id });
  // A ban is meant to cut someone off from a room entirely — without this, a banned person's
  // stale subscription row keeps matching every future message forever, since they can never
  // reconnect to appear in connectedNames. Checked at send time (not deleted on ban) so it also
  // self-heals correctly if they're later unbanned, with no separate restore-on-unban path needed.
  sendPushToSubs(subs.filter((sub) => {
    if (sub.name === entry.name || connectedNames.has(sub.name) || db.isBannedFromRoom(code, sub.accountId, sub.name)) return false;
    const mode = roomNotifyModeFor(sub, code);
    if (mode === 'off') return false;
    if (mode === 'mentions') return (entry.mediaType !== 'poll' && textMentions(entry.text, sub.name)) || !!(entry.replyPreview && entry.replyPreview.name === sub.name);
    return true;
  }), payload);
}

// Matches an email address typed inline in a chat message, e.g. "jondoe@gmail.com" — used to
// let someone page a specific account holder directly, independent of the normal per-room push
// above (which only reaches people already subscribed *in that room*). A mention push goes to
// every device that account has ever subscribed push on, room or no room, online or offline —
// that's the whole point, per the user's ask ("even when they are offline").
const MENTION_EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;

function pushMentionNotifications(code, entry, senderAccountId) {
  const emails = entry.text ? entry.text.match(MENTION_EMAIL_RE) : null;
  if (!emails) return;
  const seen = new Set();
  for (const email of emails) {
    const key = email.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    // Found by an account-recovery/email-flow audit: this used to page EVERY account sharing this
    // email string (db.getAccountsByEmail) — but this app never verifies email ownership at
    // signup, so anyone could register a throwaway account claiming a real person's email address
    // (MAX_ACCOUNTS_PER_EMAIL explicitly permits up to 10 accounts per email) and silently receive
    // a copy of every future "mentioned you" push meant for that address — full message body,
    // room code, forever, with zero interaction from or visibility to the real owner. Narrowed to
    // getAccountByEmail (singular, oldest-created-wins) — the same "pick the one legitimate owner
    // for an ambiguous shared email" resolution already used for Google-sign-in account linking
    // elsewhere in this file. Doesn't require building real email verification, and closes the
    // realistic threat model (an attacker targeting someone who already has an account here); it
    // does not protect a victim who has never signed up here at all under that email, which no
    // fix short of real verification could anyway.
    const account = db.getAccountByEmail(email);
    if (!account) continue;
    // Unlike room chat itself (no ACL beyond the room code), this reaches an account
    // independent of room membership, online status, or having ever been in this room — the
    // same block enforcement every other cross-account push channel (friend-DM, group-DM)
    // already respects, which this one had been missing.
    if (senderAccountId && db.isBlockedBetween(senderAccountId, account.id)) continue;
    const subs = db.getPushSubscriptionsForAccount(account.id);
    if (!subs.length) continue;
    sendPushToSubs(subs, {
      title: `${entry.name} mentioned you`,
      body: entry.text,
      roomCode: code,
      messageId: entry.id,
    });
  }
}

// Pages every device an admin has opted into notifications on (admin.html's "Enable
// notifications" button, see /admin/push/subscribe) the moment a new report is filed — without
// this, a report just sits in /admin.html until someone happens to open the page and check.
function pushAdminOnNewReport(roomCode, reporterName, targetName) {
  const subs = db.getAdminPushSubscriptions();
  if (!subs.length) return;
  sendPushToSubs(subs, {
    title: 'New report',
    body: `${reporterName} reported ${targetName} in room ${roomCode}`,
    adminReport: true,
  }, (endpoint) => db.removeAdminPushSubscription(endpoint));
}

// ---- Self-healing: error capture + AI-drafted patch proposals (see patcher.js) ----
// Every uncaught error (server crash, WS message handler, Express route) is logged to
// error_reports and handed to the patcher, which drafts a proposed fix via the Claude API
// and stores it as a pending patch_proposal — nothing is ever auto-applied. A human reviews
// and approves/rejects via /admin.html (gated by admin-key.json, generated on first boot).
function reportError(source, err, context = {}) {
  const id = crypto.randomUUID();
  db.insertErrorReport({ id, source, message: err.message || String(err), stack: err.stack || null, context });
  patcher
    .generateProposal({ id, message: err.message || String(err), stack: err.stack || null, context })
    .catch((e) => console.error('[patcher] generateProposal failed:', e.message));
  return id;
}

// An unhandled rejection doesn't corrupt process state the way a thrown exception can, so it's
// logged and the process keeps running. An uncaughtException means something escaped every
// try/catch in the codebase — log it, then exit so systemd's Restart=on-failure brings the
// service back up clean rather than continuing in a possibly-corrupted state.
process.on('unhandledRejection', (reason) => {
  const err = reason instanceof Error ? reason : new Error(String(reason));
  console.error('Unhandled rejection:', err);
  // If reportError itself throws (a synchronous DB write failing), letting that escape this
  // listener would very likely resurface as another uncaughtException with nothing to distinguish
  // it from a real fatal one — this is meant to stay non-fatal (see the comment above), so a
  // failure to *log* the original error must never escalate it into an exit.
  try {
    reportError('server', err, { fatal: false });
  } catch {
    // Deliberately swallowed.
  }
});

process.on('uncaughtException', (err) => {
  console.error('Uncaught exception:', err);
  // Same reasoning as the unhandledRejection handler just above, and even more important here:
  // if reportError itself throws (e.g. a synchronous DB write failing — disk full, locked/
  // corrupted DB), letting that escape a listener already running inside 'uncaughtException'
  // is fatal to Node in an uncontrolled way — it terminates the process immediately without
  // ever reaching process.exit(1) below, skipping the clean, intentional shutdown systemd's
  // Restart=on-failure is built around.
  try {
    reportError('server', err, { fatal: true });
  } catch {
    // Deliberately swallowed — see above.
  }
  process.exit(1);
});

// Admin key, generated once on first boot (same pattern as vapid-keys.json) and gitignored —
// gates /admin.html's error/patch review-and-approve panel so it isn't wide open if this app
// is ever exposed past localhost (see the cloudflared-tunnel note elsewhere in this codebase).
const ADMIN_KEY_PATH = path.join(__dirname, 'admin-key.json');
let adminKey;
if (fs.existsSync(ADMIN_KEY_PATH)) {
  adminKey = JSON.parse(fs.readFileSync(ADMIN_KEY_PATH, 'utf8')).key;
} else {
  adminKey = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(ADMIN_KEY_PATH, JSON.stringify({ key: adminKey }));
  // The ?key= URL is a one-time bootstrap only — admin.html reads it client-side on first load and
  // saves it to that browser's localStorage, then every actual admin API call goes out as a Bearer
  // header from there on (requireAdmin below no longer accepts the key via query string). Don't
  // bookmark or reuse this URL: unlike localStorage, a bookmark/history entry keeps the plaintext
  // key around indefinitely in a spot that can sync to the cloud if browser sync is enabled.
  console.log(`Admin panel key generated: ${adminKey}\nOpen http://localhost:${process.env.PORT || 3001}/admin.html?key=${adminKey} once to save it into that browser — don't bookmark the URL itself.`);
}

// Google sign-in (optional, alongside username/password accounts) — same gitignored-JSON pattern
// as admin-key.json/vapid-keys.json, auto-created empty on first boot. A Client ID isn't secret
// (it's sent to the browser either way), but keeping it in one file mirrors the other credentials
// here and means the user only has to touch one place. Only the user can create this Client ID —
// it requires a project in Google Cloud Console (console.cloud.google.com/apis/credentials) with
// an OAuth 2.0 "Web application" client whose Authorized JavaScript origins include this app's
// URL(s) (e.g. http://localhost:3001, plus the cloudflared URL if used). Until clientId is filled
// in, /auth/google-client-id reports null and the client hides the Google button entirely — every
// other account/chat feature works unaffected.
const GOOGLE_CONFIG_PATH = path.join(__dirname, 'google-config.json');
let googleConfig;
if (fs.existsSync(GOOGLE_CONFIG_PATH)) {
  googleConfig = JSON.parse(fs.readFileSync(GOOGLE_CONFIG_PATH, 'utf8'));
} else {
  googleConfig = { clientId: '' };
  fs.writeFileSync(GOOGLE_CONFIG_PATH, JSON.stringify(googleConfig, null, 2));
  console.log(`No Google sign-in configured — add your OAuth Client ID to ${GOOGLE_CONFIG_PATH} and restart to enable it.`);
}
// ---- Stripe (real Premium payments) — same "config file next to server.js" pattern as Google
// sign-in above. Until secretKey + webhookSecret are filled in, payments stay switched off and
// premium.html falls back to "ask the admin". Env vars override the file (the test suite uses them).
const STRIPE_CONFIG_PATH = path.join(__dirname, 'stripe-config.json');
let stripeConfig = { secretKey: '', webhookSecret: '', publicBaseUrl: '', supportEmail: '' };
if (fs.existsSync(STRIPE_CONFIG_PATH)) {
  stripeConfig = { ...stripeConfig, ...JSON.parse(fs.readFileSync(STRIPE_CONFIG_PATH, 'utf8')) };
} else {
  fs.writeFileSync(STRIPE_CONFIG_PATH, JSON.stringify(stripeConfig, null, 2));
}
if (process.env.STRIPE_SECRET_KEY) stripeConfig.secretKey = process.env.STRIPE_SECRET_KEY;
if (process.env.STRIPE_WEBHOOK_SECRET) stripeConfig.webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
const STRIPE_API_BASE = process.env.STRIPE_API_BASE || 'https://api.stripe.com';
const stripeReady = !!(stripeConfig.secretKey && stripeConfig.webhookSecret);
console.log(stripeReady
  ? `Stripe payments ON (${stripeConfig.secretKey.startsWith('sk_live_') ? 'LIVE — real money' : 'test mode'}).`
  : `Stripe payments off — fill in ${STRIPE_CONFIG_PATH} and restart to turn them on.`);

// ---- GIF search (GIPHY). Off until a free API key from developers.giphy.com is put in
// gif-config.json (or GIPHY_API_KEY). The key stays on the server; the app searches through
// /api/gifs/*. Messages only ever carry a GIPHY id, and the server builds the media URL.
const GIF_CONFIG_PATH = path.join(__dirname, 'gif-config.json');
let gifConfig = { giphyApiKey: '' };
if (fs.existsSync(GIF_CONFIG_PATH)) {
  try { gifConfig = { ...gifConfig, ...JSON.parse(fs.readFileSync(GIF_CONFIG_PATH, 'utf8')) }; } catch {}
} else {
  try { fs.writeFileSync(GIF_CONFIG_PATH, JSON.stringify(gifConfig, null, 2)); } catch {}
}
if (process.env.GIPHY_API_KEY) gifConfig.giphyApiKey = process.env.GIPHY_API_KEY;
const GIPHY_API_BASE = process.env.GIPHY_API_BASE || 'https://api.giphy.com';
const GIF_ID_RE = /^[A-Za-z0-9]{5,40}$/;
const gifUrlForId = (id) => `https://media.giphy.com/media/${id}/giphy.gif`;
console.log(gifConfig.giphyApiKey ? 'GIF search ON (GIPHY).' : `GIF search off — put a GIPHY API key in ${GIF_CONFIG_PATH} and restart to turn it on.`);

const { OAuth2Client } = require('google-auth-library');
const googleClient = googleConfig.clientId ? new OAuth2Client(googleConfig.clientId) : null;

function requireAdmin(req, res, next) {
  // Bearer-only: a ?key= query-string fallback used to also be accepted here, but admin.html's own
  // API calls never actually relied on it (it only reads ?key= client-side once, to seed
  // localStorage — see the boot-log comment above), and a query string is a materially weaker place
  // for a permanent, non-rotating credential to live — it lands in server access logs and any
  // Referer header a linked-out page might send, neither of which localStorage-via-header does.
  const header = req.get('authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  const tokenBuf = Buffer.from(token);
  const keyBuf = Buffer.from(adminKey);
  if (!token || tokenBuf.length !== keyBuf.length || !crypto.timingSafeEqual(tokenBuf, keyBuf)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

// Public — clients report their own uncaught errors here (window.onerror / unhandledrejection).
app.post('/errors/report', (req, res) => {
  if (isErrorReportRateLimited(req)) return res.status(429).json({ error: 'Too many reports too quickly' });
  // req.body can be undefined if the request didn't carry a JSON content-type (e.g. a stale
  // service-worker-cached client), which used to throw here and get logged as a server error
  // by the very endpoint meant to capture errors — guard against that instead of assuming.
  const body = req.body || {};
  const message = String(body.message || '').slice(0, 2000);
  if (!message) return res.status(400).json({ error: 'Missing message' });
  // Search-engine crawlers render the page with features switched off (e.g. Googlebot rejects
  // service worker registration) — their "errors" aren't real users' problems, just log noise.
  if (/\b(googlebot|bingbot|duckduckbot|yandex(bot)?|baiduspider|applebot|petalbot|ahrefsbot|semrushbot|crawler|spider)\b/i.test(req.get('user-agent') || '')) {
    return res.json({ ok: true, ignored: true });
  }
  const stack = typeof body.stack === 'string' ? body.stack.slice(0, 5000) : null;
  const context = {
    url: typeof body.url === 'string' ? body.url.slice(0, 500) : null,
    userAgent: (req.get('user-agent') || '').slice(0, 300),
  };
  res.json({ ok: true });
  reportError('client', { message, stack }, context);
});

app.get('/admin/activity', requireAdmin, (req, res) => {
  let online = 0;
  let inRooms = 0;
  for (const client of wss.clients) {
    if (client.readyState !== client.OPEN || !client.profile) continue;
    online++;
    if (client.room) inRooms++;
  }
  res.json({ ...db.getAdminActivity(), onlineNow: online, inRoomsNow: inRooms, liveRooms: rooms.size });
});

// 🌍 Rooms hosts have listed publicly — the admin can take any of them off the list.
app.get('/admin/public-rooms', requireAdmin, (req, res) => {
  res.json({ rooms: db.getListedRooms(200).map((r) => ({ ...r, online: rooms.get(r.code) ? rooms.get(r.code).clients.size : 0, clean: isCleanPublicName(r.name) })) });
});
app.post('/admin/public-rooms/:code/unlist', requireAdmin, (req, res) => {
  const code = String(req.params.code || '').toUpperCase();
  if (!db.getRoom(code)) return res.status(404).json({ error: 'No such room' });
  db.setRoomListed(code, false);
  db.addModLog(code, 'Valk admin', 'public-list', null, 'off');
  broadcastRoom(code, { type: 'listed-updated', on: false, by: 'A Valk admin' });
  res.json({ ok: true });
});

app.get('/admin/errors', requireAdmin, (req, res) => {
  res.json({ errors: db.getRecentErrorReports() });
});

// setErrorReportStatus already existed in db.js (used nowhere until now) but had no route —
// admin.html's error list had no resolve/dismiss action at all, unlike the reports panel right
// next to it, so a fixed error just sat there forever on every future page load with no way to
// clear it out of the list.
app.post('/admin/errors/:id/resolve', requireAdmin, (req, res) => {
  db.setErrorReportStatus(req.params.id, 'resolved');
  res.json({ ok: true });
});

app.post('/admin/errors/:id/dismiss', requireAdmin, (req, res) => {
  db.setErrorReportStatus(req.params.id, 'dismissed');
  res.json({ ok: true });
});

app.get('/admin/reports', requireAdmin, (req, res) => {
  res.json({ reports: db.getRecentReports() });
});

app.post('/admin/reports/:id/resolve', requireAdmin, (req, res) => {
  db.setReportStatus(req.params.id, 'resolved');
  res.json({ ok: true });
});

app.post('/admin/reports/:id/dismiss', requireAdmin, (req, res) => {
  db.setReportStatus(req.params.id, 'dismissed');
  res.json({ ok: true });
});

app.get('/admin/scorpture-reports', requireAdmin, (req, res) => {
  // deleteScorptureVideo() never cleaned up scorpture_reports (unlike comments/likes, which it
  // does) — a report for a video that's since been deleted (including by the reported uploader
  // themselves, right after being reported) used to look identical to one for a still-live video,
  // with no way for the admin to tell the difference. videoDeleted lets admin.html show that.
  const reports = db.getRecentScorptureReports().map((r) => ({ ...r, videoDeleted: !db.getScorptureVideo(r.video_id) }));
  res.json({ reports });
});

app.post('/admin/scorpture-reports/:id/resolve', requireAdmin, (req, res) => {
  db.setScorptureReportStatus(req.params.id, 'resolved');
  res.json({ ok: true });
});

app.post('/admin/scorpture-reports/:id/dismiss', requireAdmin, (req, res) => {
  db.setScorptureReportStatus(req.params.id, 'dismissed');
  res.json({ ok: true });
});

// Gated by the admin key itself (not a session/account) — anyone who can load /admin.html at
// all can opt their device into push, which matches admin.html's existing all-or-nothing access
// model (the key is the only credential the whole panel has).
app.get('/admin/push/vapid-public-key', requireAdmin, (req, res) => {
  res.json({ publicKey: vapidKeys.publicKey });
});

app.post('/admin/push/subscribe', requireAdmin, (req, res) => {
  const subscription = req.body.subscription;
  if (!subscription || !subscription.endpoint) return res.status(400).json({ error: 'Missing subscription' });
  if (!isValidPushEndpoint(subscription.endpoint)) {
    return res.status(400).json({ error: 'Invalid subscription endpoint' });
  }
  db.addAdminPushSubscription(subscription.endpoint, subscription);
  res.json({ ok: true });
});

app.post('/admin/push/unsubscribe', requireAdmin, (req, res) => {
  const endpoint = req.body.endpoint;
  if (endpoint) db.removeAdminPushSubscription(endpoint);
  res.json({ ok: true });
});

app.get('/admin/patches', requireAdmin, (req, res) => {
  const patches = db.getPendingPatchProposals().map((p) => ({
    ...p,
    touchesAuthSensitiveCode: patcher.touchesAuthSensitiveCode(p),
  }));
  res.json({ patches });
});

// This app runs as more than one deployed copy on the same machine, each its own systemd user
// service (chat-app itself on 3001, plus chat-app-dev on 3005 and chat-app-test on 3007 — see
// their .service files) — 'chat-app' was hardcoded here regardless of which copy was actually
// running it. Approving a self-patch on the dev or test sandbox would restart *production*
// instead of the sandbox that actually owns the change: the sandbox's own patched file never
// takes effect (its still-running old process is untouched), and production gets an unplanned,
// unrelated restart. SYSTEMD_SERVICE_NAME is unset in production, so this defaults to the exact
// previous behavior there; each sandbox's .service file should set it to its own unit name.
const SYSTEMD_SERVICE_NAME = process.env.SYSTEMD_SERVICE_NAME || 'chat-app';
app.post('/admin/patches/:id/approve', requireAdmin, (req, res) => {
  try {
    const result = patcher.applyProposal(req.params.id);
    res.json({ ok: true, ...result });
    if (result.restarted) {
      setTimeout(() => {
        exec(`systemctl --user restart ${SYSTEMD_SERVICE_NAME}`, (err) => {
          if (err) console.error('[patcher] Restart failed:', err.message);
        });
      }, 500);
    }
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/admin/patches/:id/reject', requireAdmin, (req, res) => {
  const changed = db.setPatchProposalStatus(req.params.id, 'rejected');
  if (!changed) return res.status(400).json({ error: 'Proposal not found or already decided' });
  res.json({ ok: true });
});

// ---- File uploads (photos/videos) ----
// The saved extension must come from this fixed map, never from file.originalname — the
// client fully controls that filename string independent of the mimetype check below, so
// e.g. Content-Type: image/png (passes the filter) + originalname "x.html" used to save and
// statically serve real attacker HTML/JS from this origin (stored XSS). Also deliberately
// excludes image/svg+xml: SVGs can carry inline <script> that runs when opened directly.
const SAFE_UPLOAD_EXT = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'video/ogg': '.ogv',
  'audio/mpeg': '.mp3',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/ogg': '.ogg',
  'audio/webm': '.weba',
  'audio/mp4': '.m4a',
  'audio/aac': '.aac',
};
// MediaRecorder-produced blobs (voice clips/call recordings) report a mimetype with a codec
// parameter attached, e.g. "audio/webm;codecs=opus" — strip everything after ';' before
// matching against SAFE_UPLOAD_EXT, same as how Content-Type parameters are meant to be read.
function baseMimeType(mimetype) {
  return String(mimetype || '').split(';')[0].trim().toLowerCase();
}
const storage = multer.diskStorage({
  destination: path.join(__dirname, 'public/uploads'),
  filename: (req, file, cb) => {
    // Found by a file-upload storage audit: every other security-relevant identifier in this app
    // (session tokens, message/account ids, the admin key) uses crypto.randomUUID()/randomBytes —
    // this was the one place still using Math.random(), which is not cryptographically secure.
    // Not a practically exploitable hole today (uploaded files aren't otherwise access-controlled
    // by anything except this same unguessability, and 128 bits from randomBytes is a large step
    // up from Math.random()'s ~52), but there's no reason for this one path to be the weak link.
    cb(null, `${Date.now()}-${crypto.randomBytes(16).toString('hex')}${SAFE_UPLOAD_EXT[baseMimeType(file.mimetype)] || ''}`);
  },
});
const upload = multer({
  storage,
  limits: { fileSize: 300 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (Object.prototype.hasOwnProperty.call(SAFE_UPLOAD_EXT, baseMimeType(file.mimetype))) {
      cb(null, true);
    } else {
      cb(new Error('Only images, videos, and audio are allowed'));
    }
  },
});

// Defense-in-depth for /uploads: the upload filter already derives the saved extension from a
// fixed mimetype map rather than trusting the client (see SAFE_UPLOAD_EXT above), so this isn't
// closing a live hole through the UI itself — but nosniff stops a browser from ever second-
// guessing a served file's declared Content-Type based on its bytes, which is the standard
// defense against a crafted direct request landing a mismatched file in /uploads/.
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // This app never frames itself, and there are real single-click state-changing actions —
  // including the admin panel, whose auth token lives in this origin's own localStorage and would
  // still be reachable from inside a same-origin iframe an admin was tricked into clicking through.
  res.setHeader('X-Frame-Options', 'DENY');
  // Deliberately narrow for now: a real script-src policy needs nonces/hashes for the four pages
  // with an inline <script> block (admin/aistudio/index/videoeditor.html), which is a bigger,
  // separate rollout. frame-ancestors/object-src are safe to add immediately regardless of that,
  // and frame-ancestors is the modern (CSP) equivalent of X-Frame-Options above, kept alongside it
  // since older browsers only honor the header form.
  res.setHeader('Content-Security-Policy', "frame-ancestors 'none'; object-src 'none'");
  // Quick-tunnel hostnames rotate on every restart (see chat-app-tunnel.service), so HSTS's
  // host-pinning barely applies here, but it's still correct to send when a request genuinely
  // arrived over HTTPS — trust proxy is scoped to 'loopback' above, so req.secure only reflects a
  // real X-Forwarded-Proto from the tunnel process itself, never an arbitrary client-supplied
  // header — and it's skipped otherwise, since plain-HTTP localhost/LAN access is a real, intended
  // way to reach this app, not something to coerce into HTTPS.
  if (req.secure) res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  // Found by a CORS/headers/transport-trust audit: cheap to add, no functionality depends on
  // either being absent. same-origin keeps the Referer header on same-origin navigation (this app
  // does have internal links between pages) but never leaks it to an external site. The
  // Permissions-Policy list is deliberately unused-features-only — camera/microphone are real,
  // in-use features here (voice calls, Scorpture streaming) and are left unrestricted (their
  // browser-default is already 'self', i.e. only this origin, so there's nothing to tighten
  // without risking breaking them).
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(), payment=(), usb=(), magnetometer=(), gyroscope=(), interest-cohort=()');
  next();
});
// Cache-busting: Cloudflare tells browsers to keep .js/.css for 4 hours, so after a deploy people
// could run old JavaScript against new HTML for hours (even the "update available" reload just
// re-read the browser cache). Every HTML page is served with its local scripts/stylesheets
// stamped ?v=<that file's modified time> — a changed file gets a new URL, an unchanged one keeps
// its cached copy. Rebuilt only when the page or one of its files actually changes.
const PUBLIC_DIR = path.join(__dirname, 'public');
const versionedHtmlCache = new Map(); // abs path -> { key, body }
const ASSET_REF_RE = /(<script\b[^>]*\bsrc="|<link\b[^>]*\bhref=")((?!https?:|\/\/|data:)[^"?#]+\.(?:js|css))"/g;
function servePageWithVersions(absPath, res, next) {
  let stat;
  try { stat = fs.statSync(absPath); } catch { return next(); }
  if (!stat.isFile()) return next();
  try {
    const html = fs.readFileSync(absPath, 'utf8');
    const refs = [];
    const mtimes = [];
    html.replace(ASSET_REF_RE, (m, pre, ref) => {
      const assetAbs = path.join(path.dirname(absPath), ref);
      let mt = 0;
      if (assetAbs.startsWith(PUBLIC_DIR + path.sep)) { try { mt = Math.floor(fs.statSync(assetAbs).mtimeMs); } catch { mt = 0; } }
      refs.push(ref);
      mtimes.push(mt);
      return m;
    });
    const key = `${Math.floor(stat.mtimeMs)}|${mtimes.join(',')}`;
    let cached = versionedHtmlCache.get(absPath);
    if (!cached || cached.key !== key) {
      let i = 0;
      const body = html.replace(ASSET_REF_RE, (m, pre, ref) => {
        const mt = mtimes[i++];
        return mt ? `${pre}${ref}?v=${mt.toString(36)}"` : m;
      });
      cached = { key, body };
      versionedHtmlCache.set(absPath, cached);
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.send(cached.body);
  } catch {
    next();
  }
}
app.get(/^\/(?:[A-Za-z0-9_-]+\.html)?$/, (req, res, next) => {
  const rel = req.path === '/' ? 'index.html' : req.path.slice(1);
  servePageWithVersions(path.join(PUBLIC_DIR, rel), res, next);
});
app.use(express.static(path.join(__dirname, 'public')));

// The WS join-room handler is the only place that used to check a room's PIN — these four plain
// HTTP routes (below) could read or post into a PIN-protected room without ever supplying it.
// Shared here so all four check it the same way join-room already does (join-room itself was
// switched to call this too — see its own comment — so the check now has exactly one implementation).
const INVITE_TOKEN_RE = /^[a-f0-9]{24}$/;
function inviteIsLive(inv, now = Date.now()) {
  return !!inv && (!inv.expires_at || inv.expires_at > now);
}

function roomPinOk(dbRoom, suppliedPin) {
  if (!dbRoom || !dbRoom.pin_required) return true;
  // Someone who came in through an invite link uses the invite token in place of the PIN.
  if (typeof suppliedPin === 'string' && INVITE_TOKEN_RE.test(suppliedPin)) {
    const inv = db.getRoomInvite(suppliedPin);
    if (inviteIsLive(inv) && inv.room_code === dbRoom.code) return true;
  }
  // Same reasoning as verifyPassword/requireAdmin's use of timingSafeEqual — a naive === here would
  // let a remote attacker's response-time samples leak how many leading characters of a guessed PIN
  // were correct. Lower-severity than those two (this feature is explicitly documented elsewhere as
  // "not real security," and every reachable call site is now rate-limited), but a PIN's low entropy
  // relative to a randomUUID session token makes it the more realistic timing-attack target of the
  // two, so it's still worth the same one-line fix rather than leaving the one gap in an otherwise
  // consistently-applied pattern.
  const supplied = Buffer.from(String(suppliedPin || '').trim());
  const real = Buffer.from(dbRoom.pin_required);
  return supplied.length === real.length && crypto.timingSafeEqual(supplied, real);
}

// A message row's account_id (see insertMessage) is a much sturdier ownership check than its
// display name when it's set — names have no persistent identity, so someone who reconnects
// under a name a signed-in account previously posted under could otherwise edit/delete that
// account's messages just by matching the name. Anonymous messages (account_id null) fall back
// to the original name-only check, unchanged.
function ownsMessage(target, ws) {
  if (target.account_id) return target.account_id === ws.accountId;
  return target.name === ws.profile.name;
}

// Lets the AI Studio page (its own tab, no live WebSocket/presence session) drop a
// generated image into a room's chat without going through the join-server/join-room
// flow — which would spuriously fire "X joined the room" for a tab that isn't really
// sitting in the room.
app.post('/post-image', (req, res) => {
  if (isPostMediaRateLimited(req)) return res.status(429).json({ error: 'Too many posts too quickly — slow down a bit.' });
  const code = String(req.body.code || '').toUpperCase().trim();
  const name = String(req.body.name || 'Someone').slice(0, 30).trim() || 'Someone';
  // Every other "attach media" path in this app (the WS 'message' handler, /post-media below,
  // scorpture uploads) requires a real /uploads/ URL, closing off arbitrary external URLs that'd
  // auto-load in every room member's browser as a classic IP/UA-grabbing tracker link. AI Studio's
  // own uncaptioned-image flow legitimately posts a direct image.pollinations.ai URL (only
  // captioned memes get uploaded first) — that's the one external host allowed here.
  const rawMediaUrl = typeof req.body.mediaUrl === 'string' ? req.body.mediaUrl.slice(0, 2000) : null;
  const mediaUrl = rawMediaUrl && (rawMediaUrl.startsWith('/uploads/') || rawMediaUrl.startsWith('https://image.pollinations.ai/'))
    ? rawMediaUrl
    : null;
  const prompt = String(req.body.prompt || '').slice(0, 500).trim();
  if (!code || !mediaUrl) return res.status(400).json({ error: 'Missing room code or image' });
  const room = rooms.get(code);
  if (!room) return res.status(404).json({ error: 'Room not found' });
  // Unlike the WS 'message'/'join-room' paths, this route has no live session to gate on — a
  // banned/muted user could otherwise keep posting images into a room forever just by hitting
  // this endpoint directly, bypassing moderation entirely.
  const postImageAccount = getAccountFromReq(req);
  if (db.isBannedFromRoom(code, postImageAccount ? postImageAccount.id : null, name)) {
    return res.status(403).json({ error: "You've been banned from this room" });
  }
  if (room.muted && room.muted.has(name)) {
    return res.status(403).json({ error: 'You have been muted in this room' });
  }
  if (!roomPinOk(db.getRoom(code), req.body.pin)) return res.status(403).json({ error: 'Incorrect or missing room PIN' });
  // Claimed only once every rejection above has already passed, not the moment the URL is parsed
  // — a muted/banned user (or a stale room/PIN) is a routine, not just theoretical, way to hit one
  // of those returns with a perfectly real, just-uploaded file already sitting in mediaUrl; claiming
  // it before this point would have exempted it from the sweep for good, orphaning it on disk with
  // no path left to ever clean it up (the exact "orphaned Scorpture-style upload" gap this app has
  // flagged and deferred before — this is the same shape and finally gets it right).
  claimUpload(mediaUrl);

  const entry = {
    type: 'message',
    id: crypto.randomUUID(),
    name,
    sub: null,
    text: prompt ? `🎨 AI image: "${prompt}"` : '',
    mediaUrl,
    mediaType: 'image',
    at: Date.now(),
  };
  room.history.push(entry);
  if (room.history.length > HISTORY_LIMIT) room.history.shift();
  db.insertMessage({ id: entry.id, roomCode: code, name: entry.name, text: entry.text, mediaUrl: entry.mediaUrl, mediaType: entry.mediaType, at: entry.at, accountId: postImageAccount ? postImageAccount.id : null });
  db.upsertRoom(code);
  broadcastRoom(code, entry);
  pushNewMessage(code, entry);
  res.json({ ok: true });
});

// Same "own tab, no live WebSocket session" case as /post-image, but generic over
// mediaType so the Video Editor can drop a finished render into the room's chat.
app.post('/post-media', (req, res) => {
  if (isPostMediaRateLimited(req)) return res.status(429).json({ error: 'Too many posts too quickly — slow down a bit.' });
  const code = String(req.body.code || '').toUpperCase().trim();
  const name = String(req.body.name || 'Someone').slice(0, 30).trim() || 'Someone';
  // Same tracker-link concern as /post-image above — this route's only real client (Video
  // Editor's "Send to chat") always uploads first and passes a real /uploads/ URL, so no
  // external-host exception is needed here.
  const rawMediaUrl = typeof req.body.mediaUrl === 'string' ? req.body.mediaUrl.slice(0, 2000) : null;
  const mediaUrl = rawMediaUrl && rawMediaUrl.startsWith('/uploads/') ? rawMediaUrl : null;
  const mediaType = ['video', 'image', 'audio'].includes(req.body.mediaType) ? req.body.mediaType : null;
  const caption = String(req.body.caption || '').slice(0, 500).trim();
  if (!code || !mediaUrl || !mediaType) return res.status(400).json({ error: 'Missing room code or media' });
  const room = rooms.get(code);
  if (!room) return res.status(404).json({ error: 'Room not found' });
  // Same moderation-bypass concern as /post-image above — this route also has no live WS
  // session to check ban/mute status on otherwise.
  const postMediaAccount = getAccountFromReq(req);
  if (db.isBannedFromRoom(code, postMediaAccount ? postMediaAccount.id : null, name)) {
    return res.status(403).json({ error: "You've been banned from this room" });
  }
  if (room.muted && room.muted.has(name)) {
    return res.status(403).json({ error: 'You have been muted in this room' });
  }
  if (!roomPinOk(db.getRoom(code), req.body.pin)) return res.status(403).json({ error: 'Incorrect or missing room PIN' });
  // Claimed only after every rejection above — see the identical fix (and its full explanation)
  // on /post-image just above.
  claimUpload(mediaUrl);

  const entry = {
    type: 'message',
    id: crypto.randomUUID(),
    name,
    sub: null,
    text: caption,
    mediaUrl,
    mediaType,
    at: Date.now(),
  };
  room.history.push(entry);
  if (room.history.length > HISTORY_LIMIT) room.history.shift();
  db.insertMessage({ id: entry.id, roomCode: code, name: entry.name, text: entry.text, mediaUrl: entry.mediaUrl, mediaType: entry.mediaType, at: entry.at, accountId: postMediaAccount ? postMediaAccount.id : null });
  db.upsertRoom(code);
  broadcastRoom(code, entry);
  pushNewMessage(code, entry);
  res.json({ ok: true });
});

// AI Studio's "Generate code" mode — real Claude API call, text in/text out, no room/chat
// involvement at all (that's a separate step below, /post-code, same split as image generation
// vs. /post-image). Same "own tab, no live WebSocket session" page as the picture generator.
app.post('/generate-code', async (req, res) => {
  if (isGenerateCodeRateLimited(req)) return res.status(429).json({ error: 'Too many requests too quickly — slow down a bit.' });
  const prompt = String(req.body.prompt || '').slice(0, 2000).trim();
  if (!prompt) return res.status(400).json({ error: 'Describe what code you want first.' });
  // Found while wiring this up: unlike what patcher.js's own identical try/catch assumes,
  // `new Anthropic()` does NOT throw when no credentials are configured on this SDK version — it
  // only fails later, at actual request time, with "Could not resolve authentication method" (see
  // client.js's validateHeaders). So the missing-key case has to be detected from the real request
  // error below, not from construction — a plain try/catch around `new Anthropic()` alone is dead
  // code that never fires.
  const client = new Anthropic();
  try {
    const message = await client.messages.create({
      model: 'claude-opus-5',
      max_tokens: 4096,
      system: 'You are a helpful coding assistant embedded in a chat app called Valk. Given a request, reply with a short 1-2 sentence explanation followed by exactly one fenced code block tagged with the right language. Keep the code complete and directly usable. Do not pad the explanation or add unrelated caveats.',
      messages: [{ role: 'user', content: prompt }],
    });
    const text = message.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
    if (!text) return res.status(502).json({ error: 'Got an empty response — try rephrasing your request.' });
    res.json({ ok: true, text });
  } catch (err) {
    if (/Could not resolve authentication method/i.test(err.message || '')) {
      return res.status(503).json({ error: 'Code generation isn’t set up yet — no Anthropic API key is configured on the server.' });
    }
    reportError('generate-code', err, { prompt });
    res.status(502).json({ error: 'Code generation failed — try again in a moment.' });
  }
});

// AI Studio's "Ask AI" mode — a real multi-turn chat with Claude for general help, not just code
// (that's /generate-code above). Stateless server-side: the client resends the whole conversation
// each turn (same pattern most chat UIs over a plain REST endpoint use), so there's nothing to
// clean up here if the user just closes the tab.
// "Hey Valk" voice assistant: the browser listens + talks, this just answers the question text.
// See assistant.js for the skill order (math/time/jokes → Claude if keyed → weather/dictionary/Wikipedia).
const valkAssistant = require('./assistant');
const assistantRateLimits = new Map();
app.post('/api/assistant', async (req, res) => {
  const ip = req.ip || 'unknown';
  const now = Date.now();
  const recent = (assistantRateLimits.get(ip) || []).filter((t) => now - t < 60000);
  if (recent.length >= 30) return res.status(429).json({ error: 'Slow down a little — too many questions at once.' });
  recent.push(now);
  assistantRateLimits.set(ip, recent);
  if (assistantRateLimits.size > 5000) assistantRateLimits.clear();
  const body = req.body || {};
  const lat = Number(body.lat), lon = Number(body.lon);
  const ctx = {
    tz: typeof body.tz === 'string' ? body.tz.slice(0, 60) : undefined,
    lat: Number.isFinite(lat) && Math.abs(lat) <= 90 ? lat : null,
    lon: Number.isFinite(lon) && Math.abs(lon) <= 180 ? lon : null,
    history: Array.isArray(body.history) ? body.history.slice(-6) : [],
    platform: typeof body.platform === 'string' ? body.platform.slice(0, 12) : '',
  };
  try {
    const out = await valkAssistant.answer(String(body.q || ''), ctx);
    res.json({ ok: true, text: out.text, source: out.source || 'valk', link: out.link || null, game: out.game || null });
  } catch (err) {
    reportError('assistant', err, {});
    res.json({ ok: true, text: 'Oops, something went wrong on my end. Try again!' });
  }
});

app.post('/chat-with-ai', async (req, res) => {
  if (isChatWithAiRateLimited(req)) return res.status(429).json({ error: 'Too many requests too quickly — slow down a bit.' });
  const rawMessages = Array.isArray(req.body.messages) ? req.body.messages : [];
  // Capped at 20 turns / 4000 chars each — generous for a real back-and-forth, tight enough that
  // one request can't smuggle an unbounded prompt (and therefore unbounded cost) through.
  const messages = rawMessages
    .slice(-20)
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
    .map((m) => ({ role: m.role, content: m.content.slice(0, 4000) }));
  if (!messages.length || messages[messages.length - 1].role !== 'user') {
    return res.status(400).json({ error: 'Say something to ask the AI first.' });
  }
  const client = new Anthropic();
  try {
    const message = await client.messages.create({
      model: 'claude-opus-5',
      max_tokens: 2048,
      system: 'You are a helpful, friendly assistant embedded in a chat app called Valk. Answer questions, explain things, brainstorm, or help with whatever the user asks. Keep replies conversational and to the point — this is a chat window, not a report.',
      messages,
    });
    const text = message.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
    if (!text) return res.status(502).json({ error: 'Got an empty response — try asking again.' });
    res.json({ ok: true, text });
  } catch (err) {
    if (/Could not resolve authentication method/i.test(err.message || '')) {
      return res.status(503).json({ error: 'AI chat isn’t set up yet — no Anthropic API key is configured on the server.' });
    }
    reportError('chat-with-ai', err, { messageCount: messages.length });
    res.status(502).json({ error: 'The AI didn’t respond — try again in a moment.' });
  }
});

// Lets the AI Studio page drop a generated code snippet into a room's chat, same
// "own tab, no live WebSocket session" reasoning as /post-image just above (posting through the
// WS join flow would spuriously fire "X joined the room" for a tab that isn't really in the room).
app.post('/post-code', (req, res) => {
  if (isPostMediaRateLimited(req)) return res.status(429).json({ error: 'Too many posts too quickly — slow down a bit.' });
  const code = String(req.body.code || '').toUpperCase().trim();
  const name = String(req.body.name || 'Someone').slice(0, 30).trim() || 'Someone';
  const snippet = String(req.body.snippet || '').slice(0, 8000).trim();
  if (!code || !snippet) return res.status(400).json({ error: 'Missing room code or code snippet' });
  const room = rooms.get(code);
  if (!room) return res.status(404).json({ error: 'Room not found' });
  // Same moderation-bypass concern as /post-image — this route also has no live WS session to
  // check ban/mute status on otherwise.
  const postCodeAccount = getAccountFromReq(req);
  if (db.isBannedFromRoom(code, postCodeAccount ? postCodeAccount.id : null, name)) {
    return res.status(403).json({ error: "You've been banned from this room" });
  }
  if (room.muted && room.muted.has(name)) {
    return res.status(403).json({ error: 'You have been muted in this room' });
  }
  if (!roomPinOk(db.getRoom(code), req.body.pin)) return res.status(403).json({ error: 'Incorrect or missing room PIN' });

  const entry = {
    type: 'message',
    id: crypto.randomUUID(),
    name,
    sub: null,
    text: `💻 AI code:\n${snippet}`,
    mediaUrl: null,
    mediaType: null,
    at: Date.now(),
  };
  room.history.push(entry);
  if (room.history.length > HISTORY_LIMIT) room.history.shift();
  db.insertMessage({ id: entry.id, roomCode: code, name: entry.name, text: entry.text, mediaUrl: entry.mediaUrl, mediaType: entry.mediaType, at: entry.at, accountId: postCodeAccount ? postCodeAccount.id : null });
  db.upsertRoom(code);
  broadcastRoom(code, entry);
  pushNewMessage(code, entry);
  res.json({ ok: true });
});

// AI Studio's "Ask AI" chat mode — same "own tab, no live WebSocket session" pattern as
// /post-code just above, but posts the AI's reply as an ordinary plain-text message rather than
// code-wrapped (a prose answer doesn't belong in a backtick block the way a code snippet does).
app.post('/post-ai-chat', (req, res) => {
  if (isPostMediaRateLimited(req)) return res.status(429).json({ error: 'Too many posts too quickly — slow down a bit.' });
  const code = String(req.body.code || '').toUpperCase().trim();
  const name = String(req.body.name || 'Someone').slice(0, 30).trim() || 'Someone';
  const text = String(req.body.text || '').slice(0, 4000).trim();
  if (!code || !text) return res.status(400).json({ error: 'Missing room code or message' });
  const room = rooms.get(code);
  if (!room) return res.status(404).json({ error: 'Room not found' });
  // Same moderation-bypass concern as /post-code/post-image — this route also has no live WS
  // session to check ban/mute status on otherwise.
  const postAiChatAccount = getAccountFromReq(req);
  if (db.isBannedFromRoom(code, postAiChatAccount ? postAiChatAccount.id : null, name)) {
    return res.status(403).json({ error: "You've been banned from this room" });
  }
  if (room.muted && room.muted.has(name)) {
    return res.status(403).json({ error: 'You have been muted in this room' });
  }
  if (!roomPinOk(db.getRoom(code), req.body.pin)) return res.status(403).json({ error: 'Incorrect or missing room PIN' });

  const entry = {
    type: 'message',
    id: crypto.randomUUID(),
    name,
    sub: null,
    text: `🤖 AI:\n${text}`,
    mediaUrl: null,
    mediaType: null,
    at: Date.now(),
  };
  room.history.push(entry);
  if (room.history.length > HISTORY_LIMIT) room.history.shift();
  db.insertMessage({ id: entry.id, roomCode: code, name: entry.name, text: entry.text, mediaUrl: entry.mediaUrl, mediaType: entry.mediaType, at: entry.at, accountId: postAiChatAccount ? postAiChatAccount.id : null });
  db.upsertRoom(code);
  broadcastRoom(code, entry);
  pushNewMessage(code, entry);
  res.json({ ok: true });
});

// Full-history search (unlike the 50-message in-memory window) — this is why SQLite
// persistence was built first, since search over just the last 50 messages wouldn't
// be very useful.
app.post('/search', (req, res) => {
  // No throttle at all before this — real DB query cost per call, and (like /export below) an
  // oracle for brute-forcing a PIN-protected room's PIN if the code is already known. The PIN
  // check itself is documented elsewhere as "not real security", but a rate limit still raises
  // the practical cost of automated guessing for free, same as every other content route in this
  // file that got this treatment.
  if (isPostMediaRateLimited(req)) return res.status(429).json({ error: 'Too many requests too quickly' });
  const body = req.body || {};
  const code = String(body.code || '').toUpperCase().trim();
  const q = String(body.q || '').trim().slice(0, 200);
  const parsedQuery = parseSearchQuery(q);
  if (!code || (!parsedQuery.text && !parsedQuery.from && !parsedQuery.has && !parsedQuery.before && !parsedQuery.after)) return res.json({ results: [] });
  const dbRoom = db.getRoom(code);
  if (!rooms.has(code) && !dbRoom) return res.status(404).json({ error: 'Room not found' });
  // Same "no live WS session to check ban status on" fix as /export just below — found by the
  // same room-export-authorization audit, which flagged this route as having the identical gap.
  const searchAccount = getAccountFromReq(req);
  const searchName = String(body.name || '').slice(0, 30).trim();
  if (db.isBannedFromRoom(code, searchAccount ? searchAccount.id : null, searchName)) {
    return res.status(403).json({ error: "You've been banned from this room" });
  }
  if (!roomPinOk(dbRoom, body.pin)) return res.status(403).json({ error: 'Incorrect or missing room PIN' });
  res.json({ results: db.searchMessages(code, parsedQuery, 50) });
});

// Search filters: from:name (or from:"two words"), has:image|video|audio|link|poll|media,
// before:2026-11-01, after:2026-10-01 — everything else is the text to look for.
function parseSearchQuery(q) {
  const out = { text: '', from: null, has: null, before: null, after: null };
  const rest = q.replace(/\b(from|has|before|after):(?:"([^"]+)"|(\S+))/gi, (_, key, quoted, plain) => {
    const v = (quoted || plain || '').trim();
    const k = key.toLowerCase();
    if (k === 'from') out.from = v.replace(/^@/, '').slice(0, 30);
    else if (k === 'has') {
      const h = v.toLowerCase().replace(/s$/, '');
      out.has = { photo: 'image', picture: 'image', pic: 'image', image: 'image', video: 'video', audio: 'audio', voice: 'audio', link: 'link', url: 'link', poll: 'poll', media: 'media', file: 'media' }[h] || null;
    } else {
      const t = Date.parse(v);
      if (Number.isFinite(t)) {
        if (k === 'before') out.before = t;
        else out.after = t;
      }
    }
    return ' ';
  });
  out.text = rest.replace(/\s+/g, ' ').trim();
  return out;
}

// Plain-text transcript download — reuses the same room-existence check as /search,
// and reads full history from SQLite rather than the in-memory 50-message window.
// POST, not GET — a room PIN traveling in a query string (the old /export?code=&pin= shape)
// leaks into browser history and any Referer header, same concern already fixed for /search.
// Kept as a real download (Content-Disposition), just reached via fetch()+blob from the client
// now instead of a plain <a href> navigation, since a GET-only <a> can't carry a POST body.
app.post('/export', (req, res) => {
  // Same PIN-oracle/no-throttle reasoning as /search above — this one also dumps a room's entire
  // message history per call, real DB read cost on top of the PIN-guessing concern.
  if (isPostMediaRateLimited(req)) return res.status(429).json({ error: 'Too many requests too quickly' });
  const code = String(req.body.code || '').toUpperCase().trim();
  const dbRoom = db.getRoom(code);
  if (!code || (!rooms.has(code) && !dbRoom)) return res.status(404).json({ error: 'Room not found' });
  // Same "no live WS session to check ban status on" shape /post-image and /post-media already
  // solve — this route had neither the check nor even the identity fields needed to run one,
  // found by a room-export-authorization audit. A banned user could otherwise still pull a
  // room's entire message history through this side door.
  const exportAccount = getAccountFromReq(req);
  const exportName = String(req.body.name || '').slice(0, 30).trim();
  if (db.isBannedFromRoom(code, exportAccount ? exportAccount.id : null, exportName)) {
    return res.status(403).json({ error: "You've been banned from this room" });
  }
  if (!roomPinOk(dbRoom, req.body.pin)) return res.status(403).json({ error: 'Incorrect or missing room PIN' });
  const messages = db.getAllMessagesForExport(code);
  const roomLabel = dbRoom && dbRoom.name ? `${dbRoom.name} (${code})` : code;
  const lines = [`Valk chat export — ${roomLabel}`, `Exported ${new Date().toISOString()}`, ''];
  messages.forEach((m) => {
    const time = new Date(m.at).toISOString();
    if (m.deleted) { lines.push(`[${time}] ${m.name}: (message deleted)`); return; }
    let line = `[${time}] ${m.name}: ${m.text || ''}`;
    if (m.mediaUrl && m.mediaType !== 'poll') line += ` [${m.mediaType}: ${m.mediaUrl}]`;
    if (m.mediaType === 'poll') {
      try {
        const p = JSON.parse(m.text);
        line = `[${time}] ${m.name}: [POLL] ${p.question} (${p.options.join(', ')})`;
      } catch {}
    }
    lines.push(line);
  });
  const text = lines.join('\n');
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="valk-${code}.txt"`);
  res.send(text);
});

// Room join QR code — encodes a URL (not just the bare code) so scanning it lands directly
// on the join screen with the room pre-filled, same deep-link param the rejoin-on-reload flow
// already reads (?room=).
app.get('/room-qr/:code', async (req, res) => {
  // Unlike every other content-serving route in this file, this had no throttle at all — cheap
  // per call, but still a real CPU-amplification vector for anyone who already knows one valid
  // room code (repeated requests to a fixed URL are trivial to script). Same shared per-IP gate
  // every other previously-unprotected route this session got.
  if (isPostMediaRateLimited(req)) return res.status(429).end();
  const code = String(req.params.code || '').toUpperCase().trim();
  if (!code || (!rooms.has(code) && !db.getRoom(code))) return res.status(404).end();
  const url = `${req.protocol}://${req.get('host')}/?room=${encodeURIComponent(code)}`;
  try {
    const png = await QRCode.toBuffer(url, { width: 300, margin: 1 });
    res.setHeader('Content-Type', 'image/png');
    res.send(png);
  } catch {
    res.status(500).end();
  }
});

// ---- Link previews (og:title/og:image unfurling) ----
const LINK_PREVIEW_TTL_MS = 60 * 60 * 1000;
const LINK_PREVIEW_FAILURE_TTL_MS = 5 * 60 * 1000;
const linkPreviewCache = new Map(); // url -> { data, expiresAt }
// Every other cache/rate-limit Map in this file (authRateLimits, usernameFailLimits,
// postMediaRateLimits, errorReportRateLimits, friendsActionRateLimits, wsConnectRateLimits,
// pendingUploads) caps its worst-case size the same crude way — this one was missing it. Unlike
// those, this cache is keyed by an arbitrary caller-supplied URL string rather than an IP, so the
// existing per-IP rate limit on /link-preview doesn't bound the number of distinct keys at all:
// one IP pasting many different URLs over time (or an attacker doing it deliberately) could grow
// this Map without limit, since expired entries are only skipped on read, never actively evicted.
function cacheLinkPreview(url, entry) {
  linkPreviewCache.set(url, entry);
  if (linkPreviewCache.size > 10000) linkPreviewCache.clear();
}

// String-level denylist for obvious localhost/private targets — not exhaustive SSRF protection
// (doesn't resolve DNS before fetching), but blocks the easy cases for a hobby app with no
// accounts/auth surface behind it.
function isPrivateHost(hostname) {
  if (!hostname) return true;
  const h = hostname.toLowerCase();
  if (h === 'localhost' || h === '0.0.0.0' || h === '::1') return true;
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(h)) return true;
  return false;
}

// fetch() with redirect: 'follow' only validates the *initial* URL — a public URL that
// redirects to a private/internal address (e.g. the cloud metadata IP, or a localhost admin
// route) would sail straight through unchecked, since fetch never re-runs isPrivateHost on
// each hop. Handles redirects manually instead, re-validating the target host every time.
async function fetchNoSsrf(startUrl, options = {}, maxRedirects = 5) {
  let currentUrl = startUrl;
  for (let i = 0; i <= maxRedirects; i++) {
    const parsed = new URL(currentUrl);
    if (!['http:', 'https:'].includes(parsed.protocol) || isPrivateHost(parsed.hostname)) {
      throw new Error('URL not allowed');
    }
    const response = await fetch(currentUrl, { ...options, redirect: 'manual' });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      if (!location) throw new Error('Redirect with no location');
      currentUrl = new URL(location, currentUrl).href;
      continue;
    }
    return response;
  }
  throw new Error('Too many redirects');
}

function extractMetaTag(html, name) {
  const patterns = [
    new RegExp(`<meta[^>]+property=["']${name}["'][^>]+content=["']([^"']*)["']`, 'i'),
    new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+property=["']${name}["']`, 'i'),
    new RegExp(`<meta[^>]+name=["']${name}["'][^>]+content=["']([^"']*)["']`, 'i'),
    new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+name=["']${name}["']`, 'i'),
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m) return m[1];
  }
  return null;
}

function decodeHtmlEntities(str) {
  return str.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}

app.get('/link-preview', async (req, res) => {
  // Unlike every other route that reaches out to a client-chosen resource, this had no throttle
  // at all — worse than most, since it's not just cheap-per-call like /room-qr: this makes the
  // SERVER issue an outbound fetch (up to 5s) to a URL of the caller's choosing, unauthenticated,
  // no prior knowledge needed (no room code, no anything). Varying the URL bypasses the existing
  // per-URL cache entirely, so an attacker could turn this into an open outbound-request relay or
  // just tie up server resources with many concurrent slow fetches. Same shared per-IP gate.
  if (isPostMediaRateLimited(req)) return res.status(429).json({ error: 'Too many requests too quickly' });
  const url = String(req.query.url || '');
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return res.status(400).json({ error: 'Invalid URL' });
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || isPrivateHost(parsed.hostname)) {
    return res.status(400).json({ error: 'URL not allowed' });
  }
  const cached = linkPreviewCache.get(url);
  if (cached && cached.expiresAt > Date.now()) return res.json(cached.data);

  const empty = { url, title: null, description: null, image: null };
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    const response = await fetchNoSsrf(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; ValkLinkPreview/1.0)' },
    });
    clearTimeout(timeout);
    const contentType = response.headers.get('content-type') || '';
    if (!contentType.includes('text/html')) {
      cacheLinkPreview(url, { data: empty, expiresAt: Date.now() + LINK_PREVIEW_TTL_MS });
      return res.json(empty);
    }
    // og:/title tags live in <head>, near the top — read a bounded prefix instead of the whole
    // page (pages can be huge, and we only need the first ~200KB).
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let html = '';
    while (html.length < 200000) {
      const { done, value } = await reader.read();
      if (done) break;
      html += decoder.decode(value, { stream: true });
    }
    reader.cancel().catch(() => {});
    const title = extractMetaTag(html, 'og:title') || (html.match(/<title[^>]*>([^<]*)<\/title>/i) || [])[1] || null;
    const description = extractMetaTag(html, 'og:description') || extractMetaTag(html, 'description');
    let image = extractMetaTag(html, 'og:image');
    if (image) {
      try { image = new URL(image, url).href; } catch { image = null; }
    }
    const data = {
      url,
      title: title ? decodeHtmlEntities(title.trim()).slice(0, 200) : null,
      description: description ? decodeHtmlEntities(description.trim()).slice(0, 300) : null,
      image,
    };
    cacheLinkPreview(url, { data, expiresAt: Date.now() + LINK_PREVIEW_TTL_MS });
    res.json(data);
  } catch {
    cacheLinkPreview(url, { data: empty, expiresAt: Date.now() + LINK_PREVIEW_FAILURE_TTL_MS });
    res.json(empty);
  }
});

// Built from the actual files on disk (rather than duplicating public/stickers.js's list here)
// so the two can't silently drift — a sticker added to one and not the other would otherwise
// either 404 in the picker or get rejected below with no error, the same "one list missed a
// mediaUrl format" shape as the /uploads/ prefix checks elsewhere in this file.
const STICKER_URLS = new Set(
  fs.readdirSync(path.join(__dirname, 'public/images/stickers')).map((f) => `/images/stickers/${f}`)
);

// /upload is the single shared, public, unauthenticated endpoint every "attach media" feature in
// this app funnels through — but nothing ever required the returned URL to actually get used for
// anything. A file uploaded and never attached to a message/video/avatar/etc. was invisible to
// cleanupInactiveRooms below (which only ever finds files by walking messages/videos that
// reference them) and lived on disk forever, with no size quota anywhere: an anonymous script
// hitting POST /upload in a loop — rate-limited to 8 requests/6s, but each one can be up to the
// existing 300MB cap — could fill this app's disk in minutes from a single IP with zero login and
// zero further action. Tracks every upload's URL + timestamp; claimUpload() (called from every
// route below that actually persists a client-supplied /uploads/ URL somewhere real) removes the
// entry, and sweepOrphanedUploads() near cleanupInactiveRooms deletes anything still unclaimed
// after a generous grace period. In-memory only (resets on restart) — same "simple bound, not
// perfect accounting" tradeoff this file's other in-memory rate-limit maps already make; the
// worst case on a restart is a handful of pre-restart orphans going unswept, not a new hole.
const pendingUploads = new Map(); // url -> uploadedAt
function claimUpload(url) {
  if (typeof url === 'string') pendingUploads.delete(url);
}

app.post('/upload', (req, res) => {
  // Unlike every other HTTP room-content route, this had zero throttling and needs no auth/room
  // membership — a scripted burst (up to the existing 300MB-per-file cap, no login required)
  // could fill disk fast. Checked before multer touches the request so a rate-limited call never
  // even gets as far as writing a file to disk.
  if (isPostMediaRateLimited(req)) return res.status(429).json({ error: 'Too many uploads too quickly — slow down a bit.' });
  upload.single('file')(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.message });
    if (!req.file) return res.status(400).json({ error: 'No file' });
    const mediaType = req.file.mimetype.startsWith('video/')
      ? 'video'
      : req.file.mimetype.startsWith('audio/')
      ? 'audio'
      : 'image';
    const url = `/uploads/${req.file.filename}`;
    pendingUploads.set(url, Date.now());
    // Same crude bound every other in-memory rate-limit Map in this file already has — normal
    // use never comes close (each upload is itself rate-limited, and every entry is removed
    // within a grace+sweep-interval window at most), but a large-scale sustained attack from many
    // distinct IPs could otherwise grow this unboundedly between sweeps. Clearing wholesale rather
    // than partially evicting "fails open" (some currently-pending uploads lose tracking and
    // become un-sweepable, i.e. safe by accident) rather than risking a more complex eviction bug.
    if (pendingUploads.size > 10000) pendingUploads.clear();
    res.json({ url, mediaType });
  });
});

// Lets a client keep an uploaded file alive without ever attaching it to a message/video/avatar/
// etc. — needed for AI Studio's gallery, which is entirely client-side (localStorage, no server
// row at all) and explicitly meant to keep a captioned meme's uploaded composite around
// indefinitely (it has its own "remove from gallery" control, so it's a real managed collection,
// not a throwaway). Without this, a gallery-only image (generated, kept locally, never posted to
// a room) would silently 404 once sweepOrphanedUploads caught up to it — a real regression this
// endpoint exists specifically to prevent. Harmless to call on a URL that was never pending (a
// raw Pollinations.ai URL, or one already claimed) — claimUpload no-ops either way.
app.post('/claim-upload', (req, res) => {
  if (isPostMediaRateLimited(req)) return res.status(429).json({ error: 'Too many requests too quickly' });
  const url = typeof req.body.url === 'string' ? req.body.url.slice(0, 500) : '';
  if (url.startsWith('/uploads/')) claimUpload(url);
  res.json({ ok: true });
});

// Reads `Authorization: Bearer <token>`, returns the account row or null — never throws, so
// route handlers can treat "not signed in" the same as "bad/expired token". Defined ahead of
// the push routes below (moved out of the Accounts section further down) since /push/subscribe
// needs it to tie a subscription to an account for cross-room mention pushes.
function getAccountFromReq(req) {
  const header = req.get('authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) return null;
  return db.getSessionAccount(token) || null;
}

// ---- Page Builder (builder.html): only devs and admins ----
// Allowed: the admin key (the same Bearer key admin.html uses), or a signed-in account on this list.
// (the owner + everyone on the developer list: db.hasDevPowers — see set-dev.js / the `supdid67` command)
function builderUser(req) {
  const header = req.get('authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) return null;
  const tokenBuf = Buffer.from(token);
  const keyBuf = Buffer.from(adminKey);
  if (tokenBuf.length === keyBuf.length && crypto.timingSafeEqual(tokenBuf, keyBuf)) return 'admin';
  const account = db.getSessionAccount(token);
  if (account && db.hasDevPowers(account.username)) return account.username;
  return null;
}
function requireBuilder(req, res, next) {
  const who = builderUser(req);
  if (!who) return res.status(403).json({ error: 'The page builder is only for devs and admins.' });
  req.builderUser = who;
  next();
}
const BUILDER_TYPES = new Set(['frame', 'nav', 'clock']);
const isHex = (c) => typeof c === 'string' && /^#[0-9a-fA-F]{6}$/.test(c);
const num = (v, lo, hi, d) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
};
// Only our own uploads or https images (never javascript:/data: URLs — they end up in src/url()).
const builderImage = (u) => (typeof u === 'string' && (/^\/uploads\/[\w.-]+$/.test(u) || /^https:\/\/[^\s"'()<>\\]+$/.test(u)) && u.length <= 500 ? u : '');
function cleanBuilderPage(data) {
  const d = data && typeof data === 'object' ? data : {};
  const out = {
    bg: isHex(d.bg) ? d.bg : '#0b0b12',
    bgImage: builderImage(d.bgImage),
    bgFit: d.bgFit === 'contain' ? 'contain' : 'cover',
    elements: [],
  };
  const list = Array.isArray(d.elements) ? d.elements.slice(0, 300) : [];
  for (const e of list) {
    if (!e || typeof e !== 'object' || !BUILDER_TYPES.has(e.type)) continue;
    out.elements.push({
      id: String(e.id || '').replace(/[^\w-]/g, '').slice(0, 40) || crypto.randomBytes(6).toString('hex'),
      type: e.type,
      x: num(e.x, -50, 150, 10), y: num(e.y, -50, 150, 10),
      w: num(e.w, 0.5, 200, 20), h: num(e.h, 0.5, 200, 20),
      color: isHex(e.color) ? e.color : '#2a2a3a',
      opacity: num(e.opacity, 0, 1, 1),
      radius: num(e.radius, 0, 50, 0),
      image: builderImage(e.image),
      imageFit: e.imageFit === 'contain' ? 'contain' : 'cover',
      text: typeof e.text === 'string' ? e.text.slice(0, 500) : '',
      textColor: isHex(e.textColor) ? e.textColor : '#ffffff',
      fontSize: num(e.fontSize, 6, 160, 20),
      target: typeof e.target === 'string' ? e.target.replace(/[^\w-]/g, '').slice(0, 40) : '',
      hidden: !!e.hidden,
      // clock: shows the live time (12/24 hour, optional seconds and date), in the visitor's time zone
      clockFormat: e.clockFormat === '24' ? '24' : '12',
      clockSeconds: e.clockSeconds !== false,
      clockDate: !!e.clockDate,
    });
  }
  return out;
}
const newBuilderId = () => crypto.randomBytes(6).toString('hex');
app.get('/api/builder/me', (req, res) => {
  const who = builderUser(req);
  res.json({ allowed: !!who, user: who || null });
});
app.get('/api/builder/pages', requireBuilder, (req, res) => res.json({ pages: db.listBuilderPages() }));
app.get('/api/builder/pages/:id', requireBuilder, (req, res) => {
  const page = db.getBuilderPage(String(req.params.id));
  if (!page) return res.status(404).json({ error: 'No such page' });
  res.json(page);
});
app.post('/api/builder/pages', requireBuilder, (req, res) => {
  if (db.listBuilderPages().length >= 200) return res.status(400).json({ error: 'That is a lot of pages - delete some first.' });
  const name = String((req.body && req.body.name) || '').trim().slice(0, 60) || 'Untitled page';
  const id = newBuilderId();
  db.createBuilderPage(id, name, cleanBuilderPage({}), req.builderUser);
  res.json(db.getBuilderPage(id));
});
app.put('/api/builder/pages/:id', requireBuilder, (req, res) => {
  const id = String(req.params.id);
  const body = req.body || {};
  const name = String(body.name || '').trim().slice(0, 60) || 'Untitled page';
  const data = cleanBuilderPage(body.data);
  // keep the uploads this page uses (unclaimed uploads get swept after a while)
  for (const u of [data.bgImage, ...data.elements.map((e) => e.image)]) if (u && u.startsWith('/uploads/')) claimUpload(u);
  if (!db.saveBuilderPage(id, name, data, req.builderUser)) return res.status(404).json({ error: 'No such page' });
  res.json({ ok: true, page: db.getBuilderPage(id) });
});
app.delete('/api/builder/pages/:id', requireBuilder, (req, res) => {
  if (!db.deleteBuilderPage(String(req.params.id))) return res.status(404).json({ error: 'No such page' });
  res.json({ ok: true });
});
// Publish: everyone can see the page at /p/<id>. {linked: true} also publishes every page you can
// reach through its Move-to-page buttons, so a visitor never clicks into a page they can't see.
const navTargets = (page) => (page && page.data && page.data.elements || []).filter((e) => e.type === 'nav' && e.target).map((e) => e.target);
app.post('/api/builder/pages/:id/publish', requireBuilder, (req, res) => {
  const start = db.getBuilderPage(String(req.params.id));
  if (!start) return res.status(404).json({ error: 'No such page' });
  const wantLinked = !!(req.body && req.body.linked);
  const seen = new Set([start.id]);
  const queue = [start];
  const published = [];
  const unpublishedLinks = [];
  while (queue.length) {
    const p = queue.shift();
    if (p === start || wantLinked) { db.publishBuilderPage(p.id); published.push({ id: p.id, name: p.name }); }
    for (const t of navTargets(p)) {
      if (seen.has(t)) continue;
      seen.add(t);
      const next = db.getBuilderPage(t);
      if (!next) continue;
      if (wantLinked) queue.push(next);
      else if (!db.getPublishedPage(t)) unpublishedLinks.push({ id: next.id, name: next.name });
    }
  }
  res.json({ ok: true, url: `/p/${start.id}`, published, unpublishedLinks });
});
app.post('/api/builder/pages/:id/unpublish', requireBuilder, (req, res) => {
  if (!db.unpublishBuilderPage(String(req.params.id))) return res.status(404).json({ error: 'No such page' });
  res.json({ ok: true });
});
// What everyone can see: only published pages, and only their published copy.
app.get('/api/pages', (req, res) => res.json({ pages: db.listPublishedPages() }));
app.get('/api/pages/:id', (req, res) => {
  const page = db.getPublishedPage(String(req.params.id));
  if (!page) return res.status(404).json({ error: "That page isn't published." });
  res.json(page);
});
app.get(['/p', '/p/:id'], (req, res) => res.sendFile(path.join(__dirname, 'public', 'page.html')));

// ---- Premium plans ----
// No real payments yet: a plan only ever gets turned on from the admin panel (/admin/premium/*).
// premium.html shows these same numbers, fetched from /api/premium/tiers, so this object is the
// single place to change a price or a perk. Higher tiers include everything below them.
const TIERS = {
  hobbyist: {
    name: 'Hobbyist', badge: '🥉', monthly: 10, annual: 96,
    roomCapacity: 50, galleryLimit: 150, extraShapes: true, hd: false, batchSize: 4,
    nameColor: true, bubbleThemes: false, rainbowName: false,
    permanentRooms: false, animatedWallpaper: false, roomExport: false,
  },
  power: {
    name: 'Power Creator', badge: '🥈', monthly: 30, annual: 288,
    roomCapacity: 100, galleryLimit: 500, extraShapes: true, hd: true, batchSize: 4,
    nameColor: true, bubbleThemes: true, rainbowName: false,
    permanentRooms: true, animatedWallpaper: true, roomExport: true,
  },
  studio: {
    name: 'Studio', badge: '🥇', monthly: 60, annual: 576,
    roomCapacity: 250, galleryLimit: 2000, extraShapes: true, hd: true, batchSize: 6,
    nameColor: true, bubbleThemes: true, rainbowName: true,
    permanentRooms: true, animatedWallpaper: true, roomExport: true,
  },
};
const FREE_PERKS = {
  name: 'Free', badge: '', monthly: 0, annual: 0,
  roomCapacity: Number(process.env.FREE_ROOM_CAPACITY ?? 30), galleryLimit: 40, extraShapes: false, hd: false, batchSize: 4,
  nameColor: false, bubbleThemes: false, rainbowName: false,
  permanentRooms: false, animatedWallpaper: false, roomExport: false,
};
const NAME_COLORS = ['gold', 'rose', 'sky', 'mint', 'violet', 'flame', 'rainbow'];
const BUBBLE_THEMES = ['galaxy', 'sunset', 'ocean', 'neon', 'candy'];
const PERMANENT_TIERS = Object.keys(TIERS).filter((t) => TIERS[t].permanentRooms);

function perksFor(accountId, guestPass) {
  const p = db.getActivePremium(accountId) || db.getGuestPass(guestPass);
  return p && TIERS[p.tier] ? TIERS[p.tier] : FREE_PERKS;
}

// ---- Limited-time promo code (shown as a "Premium code" tab on the landing screen) ----
// Typing the code gives the top tier until PROMO.endsAt: a signed-in account gets it on the
// account; a guest gets a guest pass (db.createGuestPass) kept in their browser. The code itself
// only lives here on the server — the page never contains it.
const PROMO = {
  code: 'cookiewookie',            // compared after lowercasing and dropping spaces/punctuation
  tier: 'studio',
  // Midnight at the end of Nov 12 2026, Pacific time (PST = UTC-8). PROMO_ENDS_AT env overrides for tests.
  endsAt: Number(process.env.PROMO_ENDS_AT ?? Date.parse('2026-11-13T08:00:00Z')),
};
const promoActive = () => Date.now() < PROMO.endsAt;
const normalizePromoCode = (c) => String(c || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 60);
const promoRateLimits = new Map();
function isPromoRateLimited(req) {
  const ip = req.ip || 'unknown'; const now = Date.now();
  const ts = (promoRateLimits.get(ip) || []).filter((t) => now - t < 60 * 1000);
  if (ts.length >= Number(process.env.PROMO_LIMIT_MAX ?? 10)) { promoRateLimits.set(ip, ts); return true; }
  ts.push(now); promoRateLimits.set(ip, ts);
  if (promoRateLimits.size > 10000) promoRateLimits.clear();
  return false;
}
const guestPassFromReq = (req) => { const t = req.get('X-Valk-Pass'); return t ? String(t).slice(0, 100) : null; };

// Flair for a live connection: the account's plan, else a guest pass (rainbow name for Studio).
function flairForWs(ws) {
  const f = db.accountFlair(ws && ws.accountId);
  if (f) return f;
  const g = ws && ws.guestPass ? db.getGuestPass(ws.guestPass) : null;
  if (!g) return null;
  return { tier: g.tier, nameColor: TIERS[g.tier] && TIERS[g.tier].rainbowName ? 'rainbow' : (TIERS[g.tier] && TIERS[g.tier].nameColor ? 'gold' : null), bubble: null };
}

// 📅 Valk Daily: the same three puzzles for everyone each (UTC) day — a word scramble, an emoji
// quiz and a flag. Answers go out only as SHA-256 fingerprints, so peeking at the page doesn't
// give them away; the browser hashes what you type and compares.
const DAILY_EPOCH = Date.UTC(2026, 11, 1); // Valk Daily #1 = 2026-12-01 (UTC)
function dailySeed(date, part) { return crypto.createHash('sha256').update(`valk-daily|${date}|${part}`).digest().readUInt32BE(0); }
function dailyRng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function dailyHash(answer) { return crypto.createHash('sha256').update(`valk-daily|${quizNorm(answer)}`).digest('hex'); }
// In December the word is a holiday one — a different word each day of the month.
const DAILY_HOLIDAY_WORDS = ['snowman', 'sleigh', 'reindeer', 'mittens', 'candle', 'cookie', 'present', 'ribbon',
  'winter', 'tinsel', 'carols', 'wreath', 'stocking', 'chimney', 'icicle', 'blizzard', 'cocoa', 'scarf', 'jingle',
  'holly', 'elves', 'ornament', 'festive', 'mistletoe', 'snowflake', 'gingerbread', 'lantern', 'parcel', 'frosty',
  'penguin', 'firework', 'midnight'];
function dailyWord(date) {
  const [y, m, d] = date.split('-').map(Number);
  if (m === 12 && date >= '2026-12-02') return DAILY_HOLIDAY_WORDS[(d - 1 + (y % 3) * 7) % DAILY_HOLIDAY_WORDS.length];
  return SCRAMBLE_WORDS[dailySeed(date, 'word') % SCRAMBLE_WORDS.length];
}
function dailyPuzzles(date) {
  const word = dailyWord(date);
  const holiday = date.slice(5, 7) === '12' && date >= '2026-12-02'; // Daily #1 (Dec 1) was already live with a regular word
  const rng = dailyRng(dailySeed(date, 'shuffle'));
  let letters = word.split('');
  for (let tries = 0; tries < 10; tries++) {
    for (let i = letters.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [letters[i], letters[j]] = [letters[j], letters[i]]; }
    if (letters.join('') !== word) break;
  }
  const [emoji, what, emojiAnswers] = EMOJI_QUIZ[dailySeed(date, 'emoji') % EMOJI_QUIZ.length];
  const [flag, flagAnswers] = FLAG_QUIZ[dailySeed(date, 'flag') % FLAG_QUIZ.length];
  return [
    { type: 'scramble', title: holiday ? '🎄 Unscramble the holiday word' : '🔤 Unscramble', prompt: letters.join('').toUpperCase(), hint: `${word.length} letters, starts with ${word[0].toUpperCase()}`, hashes: [dailyHash(word)] },
    { type: 'emoji', title: '🧩 Emoji quiz', prompt: emoji, hint: `It's ${what}`, hashes: emojiAnswers.map(dailyHash), reveal: null },
    { type: 'flag', title: '🏳️ Flag', prompt: flag, hint: 'Which country?', hashes: flagAnswers.map(dailyHash) },
  ];
}
function dailyToday() { return process.env.DAILY_TODAY || new Date().toISOString().slice(0, 10); } // env: tests only
// 🎁 What can be inside a /gift (emoji, thing)
const GIFT_ITEMS = [
  ['🧸', 'a cuddly teddy bear'], ['🐧', 'a fluffy penguin plushie'], ['🚀', 'a toy rocket'], ['🎮', 'a brand-new game'],
  ['🍪', 'a box of warm cookies'], ['🧦', 'cosy striped socks'], ['🦖', 'a dinosaur that roars'], ['🎨', 'a giant set of paints'],
  ['⚽', 'a shiny football'], ['🛹', 'a skateboard'], ['🍫', 'a mountain of chocolate'], ['🎧', 'cool headphones'],
  ['🦄', 'a sparkly unicorn'], ['🪁', 'a rainbow kite'], ['📚', 'a stack of comic books'], ['🧩', 'a 1000-piece puzzle'],
  ['🐶', 'a puppy plushie that wags'], ['🪀', 'a glow-in-the-dark yo-yo'], ['🧁', 'a cupcake with sprinkles'], ['💎', 'a (pretend) giant diamond'],
  ['🪨', 'a… rock. A very nice rock.'], ['🧦', 'one sock. Just one.'],
];
// 🎄 Advent calendar: Dec 1–24, one door a day. Only doors whose day has come are sent, so
// nobody can peek ahead from the browser.
const ADVENT = [
  ['🎁', 'Welcome to December!', 'Every day until Christmas a new door opens here. Come back tomorrow!'],
  ['😂', 'Joke', 'What do snowmen eat for breakfast? Snowflakes! ❄️'],
  ['🦌', 'Fun fact', 'Reindeer eyes change colour — golden in summer and blue in winter, to see better in the dark.'],
  ['💌', 'Try this', 'Make a holiday card for your room — ☰ menu → 💌 Holiday card maker, or type /card.'],
  ['😂', 'Joke', 'Why did the Christmas tree go to the barber? It needed a trim! ✂️'],
  ['🌍', 'Fun fact', 'In Japan, lots of families eat fried chicken on Christmas Day.'],
  ['❄️', 'Try this', 'Turn on ❄️ Let it snow in ☰ menu → My settings.'],
  ['😂', 'Joke', 'What do you call an elf who sings? A wrapper! 🎤'],
  ['🍪', 'Fun fact', 'The world’s biggest gingerbread house was big enough for people to walk inside.'],
  ['🎡', 'Try this', 'Can’t decide what to play? Type /wheel chess, bingo, word hunt and let the wheel pick.'],
  ['😂', 'Joke', 'What’s every elf’s favourite kind of music? Wrap music! 🎶'],
  ['🔒', 'Try this', 'Seal a time capsule for your room: /capsule Next year I want to… — it opens on New Year’s Day!'],
  ['🐣', 'Try this', 'Does your room have a pet yet? Type /adopt and help it hatch.'],
  ['😂', 'Joke', 'Why was the snowman looking through the carrots? He was picking his nose! 🥕'],
  ['🎄', 'Fun fact', 'Christmas trees take about 7–10 years to grow before they’re ready.'],
  ['🎅', 'Try this', 'Start a Secret Santa: everyone types /santa join, then the host types /santa draw.'],
  ['😂', 'Joke', 'What do you get if you cross a snowman and a vampire? Frostbite! 🧛'],
  ['🐧', 'Fun fact', 'Penguins live in the south — there are no penguins at the North Pole!'],
  ['☃️', 'Try this', 'Challenge a friend (or Valk Bot) to ☃️ Snowball Duel — pick where to throw and where to stand!'],
  ['😂', 'Joke', 'How does a snowman get to work? By icicle! 🚲'],
  ['🌌', 'Fun fact', 'December 21st is the shortest day of the year in the northern half of the world.'],
  ['📅', 'Try this', 'Do today’s 📅 Valk Daily and see who in your room is fastest.'],
  ['😂', 'Joke', 'What did one Christmas light say to the other? “You light up my life!” 💡'],
  ['🌟', 'Merry Christmas Eve!', 'Thanks for chatting on Valk this year. Have a wonderful holiday! 🎄✨'],
];
app.get('/api/advent', (req, res) => {
  const today = dailyToday();
  const [y, mo, d] = today.split('-').map(Number);
  const open = mo === 12 ? Math.min(24, d) : 0;
  res.set('Cache-Control', 'no-store');
  res.json({ year: y, month: mo, today: mo === 12 ? d : null, open, doors: ADVENT.slice(0, open).map(([emoji, title, text], i) => ({ day: i + 1, emoji, title, text })) });
});

app.get('/api/daily', (req, res) => {
  const date = dailyToday();
  const dayStart = Date.parse(`${date}T00:00:00Z`);
  const number = Math.floor((dayStart - DAILY_EPOCH) / 86400000) + 1;
  const nextAt = dayStart + 86400000;
  res.set('Cache-Control', 'no-store');
  res.json({ date, number, nextAt, puzzles: dailyPuzzles(date) });
});
// Yesterday's answers can be shown openly (the day is over).
app.get('/api/daily/answers', (req, res) => {
  const date = String(req.query.date || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date >= dailyToday()) { res.status(400).json({ error: 'Only past days' }); return; }
  const word = dailyWord(date);
  const emoji = EMOJI_QUIZ[dailySeed(date, 'emoji') % EMOJI_QUIZ.length];
  const flag = FLAG_QUIZ[dailySeed(date, 'flag') % FLAG_QUIZ.length];
  res.json({ date, answers: [word, emoji[2][0], flag[1][0]] });
});

app.get('/api/bb/admin', (req, res) => {
  const account = getAccountFromReq(req);
  const admin = isBbHackAdmin(account);
  // Aimbot + Auto Shoot are the owner's own (supdid67) — nobody else's panel shows them.
  res.json({ admin, owner: admin && String(account.username).toLowerCase() === 'supdid67' });
});

app.get('/api/premium/promo', (req, res) => {
  res.json({ active: promoActive(), endsAt: PROMO.endsAt, tier: PROMO.tier });
});

app.post('/api/premium/redeem', (req, res) => {
  if (isPromoRateLimited(req)) return res.status(429).json({ error: 'Too many tries — wait a minute and try again.' });
  if (!promoActive()) return res.status(410).json({ error: 'Sorry, this premium code has expired.' });
  const code = normalizePromoCode(req.body && req.body.code);
  if (!code || code !== PROMO.code) return res.status(400).json({ error: "That code doesn't work. Check the spelling and try again." });
  const account = getAccountFromReq(req);
  if (account) {
    const current = db.getActivePremium(account.id);
    // Never shorten or downgrade a plan someone already has for longer.
    if (current && (!current.until || current.until >= PROMO.endsAt)) {
      return res.json({ ok: true, alreadyPremium: true, tier: current.tier, until: current.until });
    }
    db.setPremium(account.id, PROMO.tier, PROMO.endsAt, 'code');
    return res.json({ ok: true, tier: PROMO.tier, until: PROMO.endsAt });
  }
  const existing = db.getGuestPass(guestPassFromReq(req));
  if (existing) return res.json({ ok: true, alreadyPremium: true, tier: existing.tier, until: existing.until, guestPass: guestPassFromReq(req) });
  const guestPass = db.createGuestPass(PROMO.tier, PROMO.endsAt, 'code');
  res.json({ ok: true, tier: PROMO.tier, until: PROMO.endsAt, guestPass });
});

// Drops any cosmetic the tier doesn't include, e.g. after an admin downgrades someone.
function allowedCosmetics(perks, nameColor, bubble) {
  let color = NAME_COLORS.includes(nameColor) ? nameColor : null;
  if (!perks.nameColor || (color === 'rainbow' && !perks.rainbowName)) color = null;
  const theme = perks.bubbleThemes && BUBBLE_THEMES.includes(bubble) ? bubble : null;
  return { nameColor: color, bubble: theme };
}

app.get('/api/premium/tiers', (req, res) => {
  res.json({ tiers: TIERS, free: FREE_PERKS, nameColors: NAME_COLORS, bubbleThemes: BUBBLE_THEMES, payments: stripeReady, supportEmail: stripeConfig.supportEmail || null });
});

app.get('/api/premium/me', (req, res) => {
  const account = getAccountFromReq(req);
  if (!account) {
    const g = db.getGuestPass(guestPassFromReq(req));
    if (g) return res.json({ signedIn: false, guestPass: true, tier: g.tier, until: g.until, perks: TIERS[g.tier] || FREE_PERKS, source: 'code' });
    return res.json({ signedIn: false, tier: null, perks: FREE_PERKS });
  }
  const p = db.getActivePremium(account.id);
  res.json({
    signedIn: true,
    username: account.username,
    tier: p ? p.tier : null,
    until: p ? p.until : null,
    perks: perksFor(account.id),
    nameColor: account.premium_name_color || null,
    bubble: account.premium_bubble || null,
    source: p ? account.premium_source || 'admin' : null,
    // Anyone who's ever paid can open Stripe's page to see receipts, cancel, or update their card.
    canManageBilling: stripeReady && !!account.stripe_customer_id,
  });
});

// ---- Stripe checkout / billing portal / webhook ----
// Talks to Stripe's REST API directly with fetch (form-encoded, like Stripe's own docs' curl
// examples) instead of adding the stripe npm package. Prices are sent inline as price_data, so
// there's nothing to set up in the Stripe dashboard first — TIERS above stays the one price list.
function stripeForm(obj, prefix = '', out = new URLSearchParams()) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === 'object') stripeForm(v, key, out);
    else out.append(key, String(v));
  }
  return out;
}

async function stripeRequest(method, endpoint, params) {
  const res = await fetch(`${STRIPE_API_BASE}${endpoint}`, {
    method,
    headers: { Authorization: `Bearer ${stripeConfig.secretKey}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params ? stripeForm(params).toString() : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Stripe ${endpoint} failed (${res.status}): ${data.error && data.error.message}`);
  return data;
}

// Where Stripe sends people back to. publicBaseUrl in stripe-config.json wins (set it to
// https://valk.chat on the server); otherwise built from the request, which is right for localhost.
function publicBaseUrl(req) {
  if (stripeConfig.publicBaseUrl) return stripeConfig.publicBaseUrl.replace(/\/$/, '');
  return `${req.protocol}://${req.get('host')}`;
}

async function ensureStripeCustomer(account) {
  if (account.stripe_customer_id) return account.stripe_customer_id;
  const customer = await stripeRequest('POST', '/v1/customers', {
    email: account.email || undefined,
    name: account.username,
    metadata: { account_id: account.id, username: account.username },
  });
  db.setStripeCustomer(account.id, customer.id);
  return customer.id;
}

app.post('/api/premium/checkout', async (req, res) => {
  if (!stripeReady) return res.status(503).json({ error: "Online payment isn't switched on yet" });
  const account = getAccountFromReq(req);
  if (!account) return res.status(401).json({ error: 'Sign in to a Valk account first' });
  const body = req.body || {};
  const tier = String(body.tier || '');
  const billing = body.billing === 'annual' ? 'annual' : 'monthly';
  if (!TIERS[tier]) return res.status(400).json({ error: 'Unknown plan' });
  const current = db.getActivePremium(account.id);
  // Two live subscriptions would charge twice. Switching plans = cancel in the billing page, then
  // pick the new one (the old plan keeps working until its paid time runs out either way).
  if (current && account.premium_source === 'stripe' && account.stripe_subscription_id) {
    return res.status(409).json({ error: 'You already have a paid plan. Use "Manage subscription" to cancel it before picking a different one.' });
  }
  try {
    const customer = await ensureStripeCustomer(account);
    const t = TIERS[tier];
    const base = publicBaseUrl(req);
    const meta = { account_id: account.id, tier };
    const session = await stripeRequest('POST', '/v1/checkout/sessions', {
      mode: 'subscription',
      customer,
      client_reference_id: account.id,
      line_items: { 0: {
        quantity: 1,
        price_data: {
          currency: 'usd',
          unit_amount: Math.round((billing === 'annual' ? t.annual : t.monthly) * 100),
          recurring: { interval: billing === 'annual' ? 'year' : 'month' },
          product_data: { name: `Valk ${t.name} (${billing === 'annual' ? 'yearly' : 'monthly'})` },
        },
      } },
      metadata: meta,
      subscription_data: { metadata: meta },
      success_url: `${base}/premium.html?checkout=success`,
      cancel_url: `${base}/premium.html?checkout=cancel`,
    });
    res.json({ url: session.url });
  } catch (err) {
    reportError('server', err, { path: req.path, method: req.method });
    res.status(502).json({ error: 'Could not start checkout — try again in a moment' });
  }
});

app.post('/api/premium/portal', async (req, res) => {
  if (!stripeReady) return res.status(503).json({ error: "Online payment isn't switched on yet" });
  const account = getAccountFromReq(req);
  if (!account) return res.status(401).json({ error: 'Sign in first' });
  if (!account.stripe_customer_id) return res.status(404).json({ error: "You haven't paid for a plan yet" });
  try {
    const session = await stripeRequest('POST', '/v1/billing_portal/sessions', {
      customer: account.stripe_customer_id,
      return_url: `${publicBaseUrl(req)}/premium.html`,
    });
    res.json({ url: session.url });
  } catch (err) {
    reportError('server', err, { path: req.path, method: req.method });
    res.status(502).json({ error: 'Could not open the billing page — try again in a moment' });
  }
});

// Stripe-Signature is "t=<unix time>,v1=<hex hmac>[,v1=...]": an HMAC-SHA256 of "<t>.<raw body>"
// keyed with the webhook signing secret. The 5-minute window stops an old captured event being
// replayed later.
function verifyStripeSignature(rawBody, header, secret, toleranceSec = 300) {
  if (!header || !secret) return false;
  let timestamp = null;
  const sigs = [];
  for (const piece of String(header).split(',')) {
    const [k, v] = piece.split('=');
    if (k === 't') timestamp = Number(v);
    if (k === 'v1' && v) sigs.push(v);
  }
  if (!timestamp || !sigs.length) return false;
  if (Math.abs(Date.now() / 1000 - timestamp) > toleranceSec) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest();
  return sigs.some((s) => {
    const got = Buffer.from(s, 'hex');
    return got.length === expected.length && crypto.timingSafeEqual(got, expected);
  });
}

// A few days past the paid-through date, so a renewal that's a little late (card retry, webhook
// delay) doesn't flicker someone's plan off. Stripe sends subscription.updated on every renewal,
// which pushes this forward again.
const STRIPE_GRACE_MS = 3 * 24 * 60 * 60 * 1000;

function applyStripeSubscription(sub, eventType) {
  const meta = sub.metadata || {};
  const account = (meta.account_id && db.getAccountById(meta.account_id)) || db.getAccountByStripeCustomer(sub.customer);
  if (!account) {
    console.log(`[stripe] ${eventType} for unknown customer ${sub.customer} — ignored`);
    return;
  }
  if (!account.stripe_customer_id && sub.customer) db.setStripeCustomer(account.id, sub.customer);
  const tier = TIERS[meta.tier] ? meta.tier : null;
  const live = ['active', 'trialing', 'past_due'].includes(sub.status) && eventType !== 'customer.subscription.deleted';
  if (live && tier) {
    // current_period_end moved onto the subscription item in newer Stripe API versions.
    const periodEnd = sub.current_period_end || (sub.items && sub.items.data && sub.items.data[0] && sub.items.data[0].current_period_end);
    const until = periodEnd ? periodEnd * 1000 + STRIPE_GRACE_MS : null;
    db.setPremium(account.id, tier, until, 'stripe');
    db.setStripeSubscription(account.id, sub.id);
    const ok = allowedCosmetics(TIERS[tier], account.premium_name_color, account.premium_bubble);
    db.setPremiumCosmetics(account.id, ok.nameColor, ok.bubble);
    console.log(`[stripe] ${account.username} -> ${tier} (${sub.status})`);
  } else if (account.stripe_subscription_id === sub.id || !account.stripe_subscription_id) {
    if (account.premium_source === 'stripe') {
      db.setPremium(account.id, null, null);
      console.log(`[stripe] ${account.username} -> free (${sub.status})`);
    }
    db.setStripeSubscription(account.id, null);
  }
}

app.post('/stripe/webhook', express.raw({ type: '*/*', limit: '1mb' }), (req, res) => {
  if (!stripeReady) return res.status(503).send('Stripe not configured');
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
  if (!verifyStripeSignature(raw, req.get('stripe-signature'), stripeConfig.webhookSecret)) {
    return res.status(400).send('Bad signature');
  }
  let event;
  try { event = JSON.parse(raw.toString('utf8')); } catch { return res.status(400).send('Bad JSON'); }
  try {
    const obj = event.data && event.data.object;
    if (event.type === 'checkout.session.completed' && obj && obj.client_reference_id && obj.customer) {
      const account = db.getAccountById(obj.client_reference_id);
      if (account && !account.stripe_customer_id) db.setStripeCustomer(account.id, obj.customer);
    } else if (/^customer\.subscription\.(created|updated|deleted)$/.test(event.type) && obj) {
      applyStripeSubscription(obj, event.type);
    }
  } catch (err) {
    reportError('server', err, { path: req.path, method: req.method, stripeEvent: event.type });
    return res.status(500).send('Handler error'); // Stripe retries on non-2xx
  }
  res.json({ received: true });
});

app.post('/api/premium/cosmetics', (req, res) => {
  const account = getAccountFromReq(req);
  if (!account) return res.status(401).json({ error: 'Sign in first' });
  const perks = perksFor(account.id);
  if (!perks.nameColor) return res.status(403).json({ error: 'Name colors come with any Premium plan' });
  const body = req.body || {};
  const wanted = { nameColor: body.nameColor || null, bubble: body.bubble || null };
  const ok = allowedCosmetics(perks, wanted.nameColor, wanted.bubble);
  if (wanted.nameColor && ok.nameColor !== wanted.nameColor) return res.status(403).json({ error: 'That name color needs a higher plan' });
  if (wanted.bubble && ok.bubble !== wanted.bubble) return res.status(403).json({ error: 'Bubble themes come with Power Creator and Studio' });
  db.setPremiumCosmetics(account.id, ok.nameColor, ok.bubble);
  res.json({ ok: true, ...ok });
});

app.get('/admin/premium', requireAdmin, (req, res) => {
  res.json({ accounts: db.listPremiumAccounts(), tiers: Object.keys(TIERS) });
});

app.post('/admin/premium/grant', requireAdmin, (req, res) => {
  const body = req.body || {};
  const account = db.getAccountByUsername(String(body.username || '').trim());
  if (!account) return res.status(404).json({ error: 'No account with that username' });
  const tier = String(body.tier || '');
  if (!TIERS[tier]) return res.status(400).json({ error: 'Unknown plan' });
  const days = Number(body.days) || 0; // 0 = no end date
  if (days < 0 || days > 3650) return res.status(400).json({ error: 'Days must be 0–3650' });
  const until = days ? Date.now() + days * 24 * 60 * 60 * 1000 : null;
  db.setPremium(account.id, tier, until, 'admin');
  const ok = allowedCosmetics(TIERS[tier], account.premium_name_color, account.premium_bubble);
  db.setPremiumCosmetics(account.id, ok.nameColor, ok.bubble);
  console.log(`[premium] ${account.username} -> ${tier}${until ? ` until ${new Date(until).toISOString()}` : ' (no end date)'}`);
  res.json({ ok: true, username: account.username, tier, until });
});

app.post('/admin/premium/revoke', requireAdmin, (req, res) => {
  const account = db.getAccountByUsername(String((req.body || {}).username || '').trim());
  if (!account) return res.status(404).json({ error: 'No account with that username' });
  db.setPremium(account.id, null, null);
  console.log(`[premium] ${account.username} -> free`);
  res.json({ ok: true });
});

// Power Creator/Studio room hosts can download the room's whole history as a .zip: a readable
// transcript.html, messages.json, and every uploaded file the room's messages point at.
const EXPORT_MEDIA_MAX_BYTES = 500 * 1024 * 1024;
app.get('/api/rooms/:code/export', (req, res) => {
  const account = getAccountFromReq(req);
  if (!account) return res.status(401).json({ error: 'Sign in first' });
  const code = String(req.params.code || '').toUpperCase();
  const dbRoom = db.getRoom(code);
  if (!dbRoom) return res.status(404).json({ error: 'Room not found' });
  if (dbRoom.host_account_id !== account.id) return res.status(403).json({ error: 'Only the room host can export it' });
  if (!perksFor(account.id).roomExport) return res.status(403).json({ error: 'Room export comes with Power Creator and Studio' });
  try {
    const messages = db.getAllRoomMessages(code);
    const files = [];
    let mediaBytes = 0;
    const skipped = [];
    const seen = new Set();
    for (const m of messages) {
      const url = m.mediaUrl;
      if (!url || !url.startsWith('/uploads/') || seen.has(url)) continue;
      seen.add(url);
      const filePath = path.join(__dirname, 'public', url);
      if (!filePath.startsWith(path.join(__dirname, 'public/uploads') + path.sep)) continue;
      let stat;
      try { stat = fs.statSync(filePath); } catch { continue; }
      if (mediaBytes + stat.size > EXPORT_MEDIA_MAX_BYTES) { skipped.push(url); continue; }
      mediaBytes += stat.size;
      files.push({ name: `media/${path.basename(filePath)}`, data: fs.readFileSync(filePath) });
    }
    const roomTitle = dbRoom.name || code;
    const mediaLink = (url) => (seen.has(url) && !skipped.includes(url) ? `media/${path.basename(url)}` : url);
    const rows = messages.map((m) => {
      const when = new Date(m.at).toLocaleString('en-US');
      let body = escapeHtmlServer(m.text || '');
      if (m.mediaUrl) {
        const href = escapeHtmlServer(mediaLink(m.mediaUrl));
        body += m.mediaType === 'image' ? `<br><img src="${href}" alt="">` : `<br><a href="${href}">${escapeHtmlServer(m.mediaType || 'file')}</a>`;
      }
      return `<div class="m"><b>${escapeHtmlServer(m.name)}</b> <small>${when}</small><div>${body}</div></div>`;
    }).join('\n');
    const html = `<!doctype html><meta charset="utf-8"><title>${escapeHtmlServer(roomTitle)} — Valk export</title>
<style>body{font-family:sans-serif;max-width:760px;margin:24px auto;padding:0 16px;background:#0b1520;color:#eaf6ff}.m{padding:8px 0;border-bottom:1px solid #223}small{color:#8fa7bd}img{max-width:100%;border-radius:8px;margin-top:4px}a{color:#7cc4ff}</style>
<h1>${escapeHtmlServer(roomTitle)}</h1><p>Room ${code} · ${messages.length} messages · exported ${new Date().toLocaleString('en-US')}</p>
${skipped.length ? `<p>${skipped.length} large file(s) were left out to keep the download under 500MB.</p>` : ''}
${rows}`;
    files.unshift(
      { name: 'transcript.html', data: Buffer.from(html) },
      { name: 'messages.json', data: Buffer.from(JSON.stringify({ room: code, name: dbRoom.name || null, exportedAt: Date.now(), messages }, null, 2)) },
    );
    const zip = buildZip(files);
    res.set('Content-Type', 'application/zip');
    res.set('Content-Disposition', `attachment; filename="valk-room-${code}.zip"`);
    res.send(zip);
  } catch (err) {
    reportError('server', err, { path: req.path, method: req.method });
    res.status(500).json({ error: 'Export failed' });
  }
});

function escapeHtmlServer(s) {
  return String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Minimal store-only (uncompressed) .zip writer — media is already compressed, and this avoids a
// new dependency. Node 18 has no zlib.crc32, hence the table.
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function buildZip(files) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.name);
    const crc = crc32(f.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(f.data.length, 18);
    local.writeUInt32LE(f.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    parts.push(local, name, f.data);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(f.data.length, 20);
    cen.writeUInt32LE(f.data.length, 24);
    cen.writeUInt16LE(name.length, 28);
    cen.writeUInt32LE(offset, 42);
    central.push(cen, name);
    offset += 30 + name.length + f.data.length;
  }
  const centralSize = central.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, ...central, end]);
}

app.get('/push/vapid-public-key', (req, res) => {
  res.json({ publicKey: vapidKeys.publicKey });
});

// roomCode is optional — an account-only subscribe (not currently in any room, e.g. right after
// sign-in) still needs a row so friend-DM push notifications below have somewhere to deliver to.
app.post('/push/subscribe', (req, res) => {
  // Unauthenticated (works with no account) row-creating route with no throttle — each call
  // upserts a push_subscriptions row, an unbounded-growth vector otherwise unlike the toggle/
  // single-row-per-account routes elsewhere in this file.
  if (isPostMediaRateLimited(req)) return res.status(429).json({ error: 'Too many requests too quickly' });
  const roomCode = String(req.body.roomCode || '').toUpperCase().trim();
  const name = String(req.body.name || '').slice(0, 30).trim();
  const subscription = req.body.subscription;
  if (!name || !subscription || !subscription.endpoint) {
    return res.status(400).json({ error: 'Missing name or subscription' });
  }
  if (!isValidPushEndpoint(subscription.endpoint)) {
    return res.status(400).json({ error: 'Invalid subscription endpoint' });
  }
  const account = getAccountFromReq(req);
  db.savePushSubscription(roomCode || null, name, subscription, account ? account.id : null);
  res.json({ ok: true });
});

app.post('/push/unsubscribe', (req, res) => {
  // Its sibling /push/subscribe just above already has this — unauthenticated, no ownership
  // check on the endpoint (not really meaningful here; endpoints are long random push-service
  // URLs, not guessable), but still an unthrottled DB query on every call with no gate at all.
  if (isPostMediaRateLimited(req)) return res.status(429).json({ error: 'Too many requests too quickly' });
  const endpoint = String(req.body.endpoint || '');
  if (endpoint) db.removePushSubscription(endpoint);
  res.json({ ok: true });
});

// ---- Accounts (optional — plain name-only chat still works with no account at all; signing in
// just lets your recent-rooms list follow you to another device instead of living only in this
// browser's localStorage). Passwords hashed with scrypt (Node's built-in, no extra dependency —
// bcrypt would need a native module on top of the one better-sqlite3 already brings in).
function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}

function verifyPassword(password, salt, hash) {
  const candidate = crypto.scryptSync(password, salt, 64);
  const stored = Buffer.from(hash, 'hex');
  return candidate.length === stored.length && crypto.timingSafeEqual(candidate, stored);
}

const USERNAME_RE = /^[a-zA-Z0-9_]{3,20}$/;
const EMAIL_RE = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
// One email (e.g. one Gmail address) can back up to this many separate accounts/usernames.
const MAX_ACCOUNTS_PER_EMAIL = 10;

// scryptSync (used by both hashPassword and verifyPassword below) is synchronous and CPU-bound —
// on Node's single thread, a burst of concurrent auth requests would serialize and stall every
// other request (including all WebSocket message handling) for the whole process. Keyed by IP
// since these routes are unauthenticated by definition. authRateLimits is capped in size (see
// isAuthRateLimited) rather than ever fully cleared, so long-running uptime doesn't leak memory
// across many distinct IPs.
const authRateLimits = new Map();
function isAuthRateLimited(req) {
  const ip = req.ip || 'unknown';
  const now = Date.now();
  const timestamps = (authRateLimits.get(ip) || []).filter((t) => now - t < AUTH_LIMIT_WINDOW_MS);
  if (timestamps.length >= AUTH_LIMIT_MAX) {
    authRateLimits.set(ip, timestamps);
    return true;
  }
  timestamps.push(now);
  authRateLimits.set(ip, timestamps);
  if (authRateLimits.size > 10000) authRateLimits.clear(); // crude bound on worst-case memory
  return false;
}

// isAuthRateLimited above only throttles per-IP — a distributed attacker (many IPs/a botnet) can
// brute-force one specific account's password at unlimited aggregate rate with that alone, since
// nothing tracks failures *per account*. This does, but deliberately doesn't fully lock the
// account out at the threshold — an attacker could otherwise cheaply deny a real user service
// just by feeding wrong passwords for their username from anywhere, with no password of their own
// needed. A generous threshold instead: only kicks in under genuine sustained/distributed brute-
// forcing, never affects a real user who fat-fingers their password a few times. Only failed
// attempts count — a successful login never touches this.
const usernameFailLimits = new Map();
const USERNAME_FAIL_WINDOW_MS = 10 * 60 * 1000;
// Overridable via env, same as the upload-sweep timers above, so the regression suite can verify
// this fires without needing 20 real requests (which would trip the stricter per-IP auth limiter
// first, since every test request comes from the same IP). Unset in production, no effect there.
// `?? ` (not `||`) on every env-overridable constant below and elsewhere in this file — found by
// a sweep for this exact footgun (already independently discovered and fixed once for
// FG_RESPAWN_GRACE_MS/BB_RESPAWN_GRACE_MS above: `Number(process.env.X) || default` silently
// ignores a real, intentional `X=0` override, since 0 is falsy). None of these currently have a
// test that needs a literal 0, so this was latent, not live — fixed anyway since it's a one-token
// change with zero behavior difference for every value except 0/unset, closing off the same class
// of bug before it bites a future test the way it already did for the two constants above.
const USERNAME_FAIL_MAX = Number(process.env.USERNAME_FAIL_MAX ?? 20);
function isUsernameFailRateLimited(username) {
  const key = username.toLowerCase();
  const now = Date.now();
  const timestamps = (usernameFailLimits.get(key) || []).filter((t) => now - t < USERNAME_FAIL_WINDOW_MS);
  return timestamps.length >= USERNAME_FAIL_MAX;
}
function recordUsernameFail(username) {
  const key = username.toLowerCase();
  const now = Date.now();
  const timestamps = (usernameFailLimits.get(key) || []).filter((t) => now - t < USERNAME_FAIL_WINDOW_MS);
  timestamps.push(now);
  usernameFailLimits.set(key, timestamps);
  if (usernameFailLimits.size > 10000) usernameFailLimits.clear(); // crude bound on worst-case memory, same pattern as authRateLimits
}

// /post-image and /post-media are the only two ways to create a chat message that don't go
// through a WebSocket connection (AI Studio / Video Editor posting from their own tab), so they
// never hit the ws.msgTimestamps flood gate every other message-creation path shares (see
// RATE_LIMIT_WINDOW_MS/RATE_LIMIT_MAX_MESSAGES below, and the 'send-group-dm'/'scorpture-live-chat'
// fixes earlier tonight that closed the same gap elsewhere) — each call is a synchronous DB write
// plus a room-wide broadcast plus a push notification to every offline subscriber, all
// unthrottled otherwise. Same per-IP Map pattern as isAuthRateLimited above.
const postMediaRateLimits = new Map();
function isPostMediaRateLimited(req) {
  const ip = req.ip || 'unknown';
  const now = Date.now();
  const timestamps = (postMediaRateLimits.get(ip) || []).filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  if (timestamps.length >= RATE_LIMIT_MAX_MESSAGES) {
    postMediaRateLimits.set(ip, timestamps);
    return true;
  }
  timestamps.push(now);
  postMediaRateLimits.set(ip, timestamps);
  if (postMediaRateLimits.size > 10000) postMediaRateLimits.clear();
  return false;
}

// /generate-code hits the real Claude API (billed, unlike everything else in this file), so it
// gets its own tighter per-IP limit rather than sharing postMediaRateLimits' generous chat-message
// budget — same Map/filter/prune pattern as every other rate limiter here.
const GENERATE_CODE_WINDOW_MS = 5 * 60 * 1000;
const GENERATE_CODE_MAX = 5;
const generateCodeRateLimits = new Map();
function isGenerateCodeRateLimited(req) {
  const ip = req.ip || 'unknown';
  const now = Date.now();
  const timestamps = (generateCodeRateLimits.get(ip) || []).filter((t) => now - t < GENERATE_CODE_WINDOW_MS);
  if (timestamps.length >= GENERATE_CODE_MAX) {
    generateCodeRateLimits.set(ip, timestamps);
    return true;
  }
  timestamps.push(now);
  generateCodeRateLimits.set(ip, timestamps);
  if (generateCodeRateLimits.size > 10000) generateCodeRateLimits.clear();
  return false;
}

// /chat-with-ai is the same billed-API concern as /generate-code above, but a real back-and-forth
// conversation needs far more requests than one-shot code generation (one per message sent), so it
// gets its own, more generous cap rather than sharing GENERATE_CODE_MAX.
const CHAT_WITH_AI_WINDOW_MS = 5 * 60 * 1000;
const CHAT_WITH_AI_MAX = 20;
const chatWithAiRateLimits = new Map();
function isChatWithAiRateLimited(req) {
  const ip = req.ip || 'unknown';
  const now = Date.now();
  const timestamps = (chatWithAiRateLimits.get(ip) || []).filter((t) => now - t < CHAT_WITH_AI_WINDOW_MS);
  if (timestamps.length >= CHAT_WITH_AI_MAX) {
    chatWithAiRateLimits.set(ip, timestamps);
    return true;
  }
  timestamps.push(now);
  chatWithAiRateLimits.set(ip, timestamps);
  if (chatWithAiRateLimits.size > 10000) chatWithAiRateLimits.clear();
  return false;
}

// /errors/report is public/unauthenticated by necessity (anonymous clients need to report their
// own errors) — unlike every other public route, though, it had no rate limit at all, and a
// message/stack/url that resolves to a real source file triggers a real (billed) Anthropic API
// call in patcher.js. Without this, a scripted loop could both run up real API cost and spam
// attacker-authored text into the self-healing pipeline's prompt at unlimited speed. Same
// per-IP Map pattern as the limiters above, just its own bucket/window.
const errorReportRateLimits = new Map();
const ERROR_REPORT_WINDOW_MS = 60000;
const ERROR_REPORT_MAX = 10; // generous for a real client hitting several distinct bugs in a minute
function isErrorReportRateLimited(req) {
  const ip = req.ip || 'unknown';
  const now = Date.now();
  const timestamps = (errorReportRateLimits.get(ip) || []).filter((t) => now - t < ERROR_REPORT_WINDOW_MS);
  if (timestamps.length >= ERROR_REPORT_MAX) {
    errorReportRateLimits.set(ip, timestamps);
    return true;
  }
  timestamps.push(now);
  errorReportRateLimits.set(ip, timestamps);
  if (errorReportRateLimits.size > 10000) errorReportRateLimits.clear();
  return false;
}

// /friends/* actions require a signed-in account but were otherwise unthrottled — unlike
// /auth/signup itself, accounts are cheap and self-service, so this was still reachable at full
// speed. Each 404-vs-non-404 response is also a fast username-enumeration oracle; this doesn't
// close that (would need a uniform response either way, a bigger behavior change), just stops it
// from being queried at unlimited speed. Same per-IP Map pattern as the limiters above.
const friendsActionRateLimits = new Map();
const FRIENDS_ACTION_WINDOW_MS = 60000;
const FRIENDS_ACTION_MAX = Number(process.env.FRIENDS_ACTION_MAX ?? 20);
function isFriendsActionRateLimited(req) {
  const ip = req.ip || 'unknown';
  const now = Date.now();
  const timestamps = (friendsActionRateLimits.get(ip) || []).filter((t) => now - t < FRIENDS_ACTION_WINDOW_MS);
  if (timestamps.length >= FRIENDS_ACTION_MAX) {
    friendsActionRateLimits.set(ip, timestamps);
    return true;
  }
  timestamps.push(now);
  friendsActionRateLimits.set(ip, timestamps);
  if (friendsActionRateLimits.size > 10000) friendsActionRateLimits.clear();
  return false;
}

app.post('/auth/signup', (req, res) => {
  if (isAuthRateLimited(req)) return res.status(429).json({ error: 'Too many attempts — try again in a minute' });
  const username = String(req.body.username || '').trim();
  const email = String(req.body.email || '').trim();
  const password = String(req.body.password || '');
  if (!USERNAME_RE.test(username)) {
    return res.status(400).json({ error: 'Username must be 3-20 letters, numbers, or underscores' });
  }
  // Email is optional now (sign-up only asks for a username + password). Still validated and
  // capped if some older client sends one.
  if (email && !EMAIL_RE.test(email)) return res.status(400).json({ error: 'Enter a valid email address' });
  if (password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
  if (db.getAccountByUsername(username)) return res.status(409).json({ error: 'That username is taken' });
  if (email && db.countAccountsByEmail(email) >= MAX_ACCOUNTS_PER_EMAIL) {
    return res.status(409).json({ error: `This email already has the maximum of ${MAX_ACCOUNTS_PER_EMAIL} accounts` });
  }

  const id = crypto.randomUUID();
  const salt = crypto.randomBytes(16).toString('hex');
  db.createAccount(id, username, email || null, hashPassword(password, salt), salt);
  const token = crypto.randomUUID();
  db.createSession(token, id);
  res.json({ token, username });
});

app.post('/auth/login', (req, res) => {
  if (isAuthRateLimited(req)) return res.status(429).json({ error: 'Too many attempts — try again in a minute' });
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  if (username && isUsernameFailRateLimited(username)) {
    return res.status(429).json({ error: 'Too many attempts — try again in a few minutes' });
  }
  const account = db.getAccountByUsername(username);
  if (!account || !verifyPassword(password, account.salt, account.password_hash)) {
    if (username) recordUsernameFail(username);
    return res.status(401).json({ error: 'Wrong username or password' });
  }
  if (db.isAccountBanned(account.id)) return res.status(403).json({ error: '🚫 This account has been banned from Valk.' });
  const token = crypto.randomUUID();
  db.createSession(token, account.id);
  res.json({ token, username: account.username });
});

// Public — the client checks this before rendering the Google button at all, so an unconfigured
// server just shows plain username/password (no broken button, no console errors about a missing
// Client ID).
app.get('/auth/google-client-id', (req, res) => {
  res.json({ clientId: googleConfig.clientId || null });
});

// Derives a valid, unique USERNAME_RE-matching username from a Google profile's name/email —
// Google accounts don't come with a username of their own, and we still want one for @mentions,
// display, etc. to work the same as password accounts.
function uniqueUsernameFrom(seed) {
  let base = String(seed).replace(/[^a-zA-Z0-9_]/g, '').slice(0, 16) || 'user';
  if (base.length < 3) base = (base + '000').slice(0, 3);
  let candidate = base;
  let n = 0;
  while (db.getAccountByUsername(candidate)) {
    n += 1;
    candidate = `${base}${n}`.slice(0, 20);
  }
  return candidate;
}

app.post('/auth/google', async (req, res) => {
  // Its siblings /auth/signup and /auth/login both share this same gate — this route does real
  // cryptographic verification work (verifyIdToken) per call and had no throttle of its own,
  // inconsistent with the rest of the auth surface.
  if (isAuthRateLimited(req)) return res.status(429).json({ error: 'Too many attempts — try again in a minute' });
  if (!googleClient) return res.status(400).json({ error: 'Google sign-in is not configured on this server' });
  const credential = String(req.body.credential || '');
  if (!credential) return res.status(400).json({ error: 'Missing credential' });

  let payload;
  try {
    const ticket = await googleClient.verifyIdToken({ idToken: credential, audience: googleConfig.clientId });
    payload = ticket.getPayload();
  } catch {
    return res.status(401).json({ error: 'Could not verify Google sign-in' });
  }

  const googleId = payload.sub;
  // verifyIdToken only proves the token was really issued by Google for this app — it does NOT
  // mean Google itself has confirmed the holder controls this email address (Google's own
  // documented guidance is that callers must check email_verified themselves before trusting the
  // address for anything security-sensitive). Without this check, an attacker who can obtain a
  // legitimately-signed token carrying an unverified victim email (possible via some federated-
  // IdP-backed or admin-provisioned Google accounts) could get it silently linked to the victim's
  // existing password account below — full account takeover, no password needed.
  const email = payload.email_verified ? payload.email || null : null;

  let account = db.getAccountByGoogleId(googleId);
  if (!account && email) {
    // Someone who already has a password account under this email — link rather than duplicate.
    // Found by a Google-linking-security audit: only safe to auto-link when that existing
    // account has NO password set and NO Google identity already linked. This app's /auth/signup
    // never verifies email ownership (anyone can sign up claiming any address), so an attacker
    // could pre-register the victim's real email with an attacker-chosen password — a later
    // genuine Google sign-in for that email must NOT silently bind onto that account, or the
    // attacker keeps permanent access via their own known password (full account takeover, no
    // credential of the victim's needed). Similarly, an account that already has a DIFFERENT
    // google_id linked must not be silently reassigned (email reuse after a real identity
    // change, e.g. an employer handing an old mailbox to a new hire, would hijack the PREVIOUS
    // Google user's account). Either way, "not safely claimable" falls through to creating a
    // brand-new account for this Google identity below, instead of merging into someone else's.
    const existing = db.getAccountByEmail(email);
    if (existing && !existing.password_hash && !existing.google_id) {
      db.linkGoogleId(existing.id, googleId);
      account = db.getAccountById(existing.id);
    }
  }
  if (!account) {
    const id = crypto.randomUUID();
    const username = uniqueUsernameFrom(payload.name || (email ? email.split('@')[0] : 'user'));
    try {
      db.createAccountWithGoogle(id, username, email, googleId);
      account = db.getAccountById(id);
    } catch (err) {
      // Two tabs finishing Google sign-in for the same brand-new account at once can both pass the
      // "no existing account" checks above before either insert lands — the DB's own UNIQUE index
      // on google_id (see db.js) is what actually closes the race, but nothing here used to catch
      // that constraint violation, so the losing request fell through to Express's generic 500
      // instead of completing sign-in the way the winner did. Re-checking here turns "the second
      // tab silently fails to log in" into "both tabs end up signed in to the same account" — the
      // actually-correct outcome for two concurrent submissions of the same credential.
      account = db.getAccountByGoogleId(googleId);
      if (!account) return res.status(500).json({ error: 'Could not complete sign-in — try again' });
    }
  }

  if (db.isAccountBanned(account.id)) return res.status(403).json({ error: '🚫 This account has been banned from Valk.' });
  const token = crypto.randomUUID();
  db.createSession(token, account.id);
  res.json({ token, username: account.username });
});

// Delete my account. Password accounts must re-enter their password; Google-only accounts type
// their username instead. Everything personal goes (see db.deleteAccountCascade), every open tab
// for this account is signed out, and the uploaded files tied to it are removed from disk.
app.post('/auth/delete-account', (req, res) => {
  if (isAuthRateLimited(req)) return res.status(429).json({ error: 'Too many attempts — try again in a minute' });
  const account = getAccountFromReq(req);
  if (!account) return res.status(401).json({ error: 'Not signed in' });
  const full = db.getAccountById ? db.getAccountById(account.id) : null;
  const acct = full || db.getAccountByUsername(account.username);
  if (!acct) return res.status(404).json({ error: 'Account not found' });
  const body = req.body || {};
  if (acct.password_hash && acct.salt) {
    if (!verifyPassword(String(body.password || ''), acct.salt, acct.password_hash)) {
      recordUsernameFail(acct.username);
      return res.status(401).json({ error: 'That password isn\'t right' });
    }
  } else if (String(body.confirmUsername || '').trim().toLowerCase() !== acct.username.toLowerCase()) {
    return res.status(400).json({ error: 'Type your username to confirm' });
  }
  const result = db.deleteAccountCascade(acct.id);
  if (!result) return res.status(404).json({ error: 'Account not found' });
  for (const u of result.files) deleteUploadFile(u);
  for (const c of [...(accountConnections.get(acct.id) || [])]) {
    try { send(c, { type: 'account-deleted' }); } catch {}
    c.accountId = null;
  }
  accountConnections.delete(acct.id);
  console.log(`[account] deleted account ${acct.id} (${result.username}), ${result.files.length} files`);
  res.json({ ok: true });
});

app.post('/auth/logout', (req, res) => {
  const header = req.get('authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  // "everywhere" mode: found by a credential-change-security audit — this used to only ever be
  // able to kill the single token the caller already holds, giving a user no way to respond to a
  // leaked/stolen token for their own account (the only alternative, a password change, didn't
  // exist as a route at all until the fix alongside this one). Resolves the account from the
  // presented token first so an arbitrary/forged accountId in the body can't be used to log
  // someone else out.
  if (req.body && req.body.everywhere && token) {
    const account = db.getSessionAccount(token);
    if (account) {
      db.deleteSessionsForAccount(account.id);
      return res.json({ ok: true });
    }
  }
  if (token) db.deleteSession(token);
  res.json({ ok: true });
});

app.get('/auth/me', (req, res) => {
  const account = getAccountFromReq(req);
  if (!account) return res.status(401).json({ error: 'Not signed in' });
  res.json({ username: account.username });
});

app.get('/account/recent-rooms', (req, res) => {
  const account = getAccountFromReq(req);
  if (!account) return res.status(401).json({ error: 'Not signed in' });
  res.json({ rooms: db.getAccountRecentRooms(account.id) });
});

const gifSearchRateLimits = new Map();
function isGifSearchRateLimited(req) {
  const ip = req.ip || 'unknown';
  const now = Date.now();
  const recent = (gifSearchRateLimits.get(ip) || []).filter((t) => now - t < 60 * 1000);
  recent.push(now);
  gifSearchRateLimits.set(ip, recent);
  if (gifSearchRateLimits.size > 10000) gifSearchRateLimits.clear();
  return recent.length > 40;
}

app.get('/api/gifs/status', (req, res) => {
  res.json({ enabled: !!gifConfig.giphyApiKey });
});

// ?q= searches; no q = trending. Returns [{ id, preview, width, height }].
app.get('/api/gifs/search', async (req, res) => {
  if (!gifConfig.giphyApiKey) return res.status(503).json({ error: 'GIFs are not set up on this server yet' });
  if (isGifSearchRateLimited(req)) return res.status(429).json({ error: 'Too many searches — wait a moment' });
  const q = String(req.query.q || '').slice(0, 50).trim();
  const params = new URLSearchParams({ api_key: gifConfig.giphyApiKey, limit: '24', rating: 'pg', bundle: 'messaging_non_clips' });
  if (q) { params.set('q', q); params.set('lang', 'en'); }
  try {
    const r = await fetch(`${GIPHY_API_BASE}/v1/gifs/${q ? 'search' : 'trending'}?${params}`, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) return res.status(502).json({ error: 'GIF search is having trouble right now' });
    const data = await r.json();
    const gifs = (Array.isArray(data.data) ? data.data : [])
      .filter((g) => g && GIF_ID_RE.test(String(g.id)))
      .map((g) => {
        const img = (g.images && (g.images.fixed_width_small || g.images.fixed_width || g.images.downsized)) || {};
        const preview = typeof img.url === 'string' && /^https:\/\/media\d?\.giphy\.com\//.test(img.url) ? img.url : gifUrlForId(g.id);
        return { id: g.id, preview, width: +img.width || 100, height: +img.height || 100, title: String(g.title || '').slice(0, 100) };
      });
    res.json({ gifs });
  } catch {
    res.status(502).json({ error: 'GIF search is having trouble right now' });
  }
});

// Do Not Disturb settings: saved on the account when signed in (every device), otherwise on this
// device's push endpoint.
function dndKeyForReq(req, endpoint) {
  const account = getAccountFromReq(req);
  if (account) return `acct:${account.id}`;
  if (typeof endpoint === 'string' && endpoint.startsWith('https://') && endpoint.length < 1000) return `ep:${endpoint}`;
  return null;
}

app.get('/dnd', (req, res) => {
  const key = dndKeyForReq(req, req.query.endpoint);
  if (!key) return res.json({ settings: null, active: false });
  const s = dndSettings.get(key) || null;
  res.json({ settings: s, active: isDndActive(s) });
});

app.post('/dnd', (req, res) => {
  if (isFriendsActionRateLimited(req)) return res.status(429).json({ error: 'Too many attempts — try again in a minute' });
  const key = dndKeyForReq(req, req.body.endpoint);
  if (!key) return res.status(400).json({ error: 'Turn on notifications or sign in first' });
  const until = Number(req.body.until) || 0;
  const mins = (v) => (v === null || v === undefined || v === '' ? null : Number.isInteger(+v) && +v >= 0 && +v < 1440 ? +v : NaN);
  const schedStart = mins(req.body.schedStart);
  const schedEnd = mins(req.body.schedEnd);
  if (Number.isNaN(schedStart) || Number.isNaN(schedEnd) || until < 0 || until > Date.now() + 31 * 24 * 60 * 60 * 1000) {
    return res.status(400).json({ error: 'Invalid Do Not Disturb settings' });
  }
  const tz = String(req.body.tz || 'UTC').slice(0, 64);
  if (minutesNowInTz(tz, Date.now()) == null) return res.status(400).json({ error: 'Unknown time zone' });
  const s = { until: until > Date.now() ? until : 0, schedStart, schedEnd, tz };
  const empty = !s.until && (schedStart == null || schedEnd == null);
  if (empty) dndSettings.delete(key); else dndSettings.set(key, s);
  db.saveDndSetting(key, empty ? null : s);
  res.json({ settings: empty ? null : s, active: isDndActive(s) });
});

// Saved (🔖) messages, synced per account. The client sends its own snapshot of the message.
app.get('/account/saved-messages', (req, res) => {
  const account = getAccountFromReq(req);
  if (!account) return res.status(401).json({ error: 'Not signed in' });
  res.json({ messages: db.getAccountSavedMessages(account.id) });
});

app.post('/account/saved-messages', (req, res) => {
  if (isFriendsActionRateLimited(req)) return res.status(429).json({ error: 'Too many attempts — try again in a minute' });
  const account = getAccountFromReq(req);
  if (!account) return res.status(401).json({ error: 'Not signed in' });
  const m = req.body || {};
  const id = String(m.id || '').slice(0, 100);
  if (!id) return res.status(400).json({ error: 'Missing message id' });
  const mediaType = ['video', 'image', 'audio', 'poll'].includes(m.mediaType) ? m.mediaType : null;
  const mediaUrl = typeof m.mediaUrl === 'string' && (m.mediaUrl.startsWith('/') || m.mediaUrl.startsWith('https://')) ? m.mediaUrl.slice(0, 500) : null;
  const savedAt = Number.isFinite(+m.savedAt) ? Math.min(+m.savedAt, Date.now()) : Date.now();
  const snapshot = {
    id,
    name: String(m.name || '').slice(0, 60),
    text: String(m.text || '').slice(0, 2000),
    mediaUrl,
    mediaType,
    at: Number.isFinite(+m.at) ? +m.at : null,
    roomCode: m.roomCode ? String(m.roomCode).slice(0, 20) : null,
    savedAt,
  };
  db.saveAccountMessage(account.id, id, JSON.stringify(snapshot), savedAt);
  res.json({ ok: true });
});

app.delete('/account/saved-messages/:id', (req, res) => {
  const account = getAccountFromReq(req);
  if (!account) return res.status(401).json({ error: 'Not signed in' });
  db.unsaveAccountMessage(account.id, String(req.params.id));
  res.json({ ok: true });
});

app.post('/account/recent-rooms', (req, res) => {
  const account = getAccountFromReq(req);
  if (!account) return res.status(401).json({ error: 'Not signed in' });
  const code = String(req.body.code || '').toUpperCase().trim();
  const name = String(req.body.name || '').slice(0, 60).trim();
  if (!code) return res.status(400).json({ error: 'Missing room code' });
  db.upsertAccountRecentRoom(account.id, code, name);
  res.json({ ok: true });
});

// Changing an account's login username. Friends/friend-DMs/push are all account-id based (see
// db.js friendships/group_dm_members) so nothing there needs migrating — this only affects future
// lookups by username (sign-in, friend requests, @mentions of the new name). Past content that
// denormalized the old username at write time (chat messages, Scorpture uploads/comments) keeps
// showing it, same as a room display-name rename leaves old messages alone.
app.post('/account/username', (req, res) => {
  // Found by a credential-change-security audit: this was the one /account/* mutation with no
  // rate limit at all — reusing isAuthRateLimited since it's the same "authenticated but still
  // shouldn't be hammerable" profile (a username-taken 409 is a token-gated but still unbounded
  // enumeration oracle without this).
  if (isAuthRateLimited(req)) return res.status(429).json({ error: 'Too many attempts — try again in a minute' });
  const account = getAccountFromReq(req);
  if (!account) return res.status(401).json({ error: 'Not signed in' });
  const username = String(req.body.username || '').trim();
  if (!USERNAME_RE.test(username)) {
    return res.status(400).json({ error: 'Username must be 3-20 letters, numbers, or underscores' });
  }
  const existing = db.getAccountByUsername(username);
  if (existing && existing.id !== account.id) return res.status(409).json({ error: 'That username is taken' });
  db.updateAccountUsername(account.id, username);
  res.json({ username });
});

// Found by the same audit as the fixes above: there was no way to change a password at all,
// meaning a leaked/stolen session token was a permanent, unrecoverable full account takeover —
// the real owner had no in-app way to invalidate it. Requires the current password (same
// verifyPassword call login itself uses), then invalidates every OTHER session for this account
// so a stolen token stops working the moment the real owner notices and changes their password —
// a fresh token is minted so the tab/device that just made this request stays signed in.
app.post('/account/password', (req, res) => {
  if (isAuthRateLimited(req)) return res.status(429).json({ error: 'Too many attempts — try again in a minute' });
  const account = getAccountFromReq(req);
  if (!account) return res.status(401).json({ error: 'Not signed in' });
  if (!account.password_hash) {
    return res.status(400).json({ error: 'This account signed in with Google and has no password to change' });
  }
  const currentPassword = String(req.body.currentPassword || '');
  const newPassword = String(req.body.newPassword || '');
  if (!verifyPassword(currentPassword, account.salt, account.password_hash)) {
    return res.status(401).json({ error: 'Current password is incorrect' });
  }
  if (newPassword.length < 6) return res.status(400).json({ error: 'New password must be at least 6 characters' });
  const salt = crypto.randomBytes(16).toString('hex');
  db.updateAccountPassword(account.id, hashPassword(newPassword, salt), salt);
  db.deleteSessionsForAccount(account.id);
  const token = crypto.randomUUID();
  db.createSession(token, account.id);
  res.json({ token });
});

// ---- Friends (account-only — an anonymous per-room display name isn't a stable enough
// identity to hang a friends list off of) ----

app.get('/friends', (req, res) => {
  // Found by a friends/DM authorization audit: every /friends/* mutation route (and the separate
  // /friends/presence, which got its own copy of this same limiter — see its comment) is
  // rate-limited, but this base listing route (3 DB queries: friends+incoming+outgoing+blocked)
  // was left out. No cross-account exposure either way — just closing the one gap in an otherwise
  // consistently-limited route family.
  if (isFriendsActionRateLimited(req)) return res.status(429).json({ error: 'Too many attempts — try again in a minute' });
  const account = getAccountFromReq(req);
  if (!account) return res.status(401).json({ error: 'Not signed in' });
  const unread = db.getDirectMessageUnreadCounts(account.id);
  res.json({
    friends: db.getFriends(account.id).map((f) => ({ ...f, unreadDms: unread[f.accountId] || 0 })),
    incoming: db.getIncomingFriendRequests(account.id),
    outgoing: db.getOutgoingFriendRequests(account.id),
    blocked: db.getBlockedUsers(account.id),
  });
});

// Rate-limit + auth + target-lookup preamble shared by every /friends/* action below (request,
// accept, remove, block, unblock) — was copy-pasted verbatim at all five call sites. Sends the
// appropriate error response itself and returns null when any check fails, so callers just do
// `const r = resolveFriendsAction(req, res); if (!r) return;`.
function resolveFriendsAction(req, res) {
  if (isFriendsActionRateLimited(req)) {
    res.status(429).json({ error: 'Too many attempts — try again in a minute' });
    return null;
  }
  const account = getAccountFromReq(req);
  if (!account) {
    res.status(401).json({ error: 'Not signed in' });
    return null;
  }
  const target = db.getAccountByUsername(String(req.body.username || '').trim());
  if (!target) {
    res.status(404).json({ error: 'No account with that username' });
    return null;
  }
  return { account, target };
}

app.post('/friends/request', (req, res) => {
  const r = resolveFriendsAction(req, res);
  if (!r) return;
  const { account, target } = r;
  if (target.id === account.id) return res.status(400).json({ error: "You can't add yourself" });
  if (db.isBlockedBetween(account.id, target.id)) {
    return res.status(403).json({ error: 'Unable to send a friend request to this user' });
  }
  const existing = db.getFriendshipBetween(account.id, target.id);
  if (existing && existing.status === 'accepted') return res.status(409).json({ error: 'Already friends' });
  if (existing && existing.status === 'pending' && existing.requester_id === target.id) {
    // They already sent us a request — this "add" completes it instead of creating a duplicate.
    db.acceptFriendRequest(target.id, account.id);
    return res.json({ status: 'accepted' });
  }
  db.upsertFriendRequest(account.id, target.id);
  notifyFriendRequest(account, target.id);
  res.json({ status: 'pending' });
});

app.post('/friends/accept', (req, res) => {
  const r = resolveFriendsAction(req, res);
  if (!r) return;
  const { account, target } = r;
  const existing = db.getFriendshipBetween(account.id, target.id);
  if (!existing || existing.status !== 'pending' || existing.requester_id !== target.id) {
    return res.status(400).json({ error: 'No pending request from that user' });
  }
  db.acceptFriendRequest(target.id, account.id);
  res.json({ ok: true });
});

// Also used to decline an incoming request and to cancel one you sent — same "remove whatever
// relationship exists" operation either way.
app.post('/friends/remove', (req, res) => {
  const r = resolveFriendsAction(req, res);
  if (!r) return;
  const { account, target } = r;
  db.removeFriendship(account.id, target.id);
  res.json({ ok: true });
});

app.post('/friends/block', (req, res) => {
  const r = resolveFriendsAction(req, res);
  if (!r) return;
  const { account, target } = r;
  if (target.id === account.id) return res.status(400).json({ error: "You can't block yourself" });
  db.setBlocked(account.id, target.id);
  res.json({ ok: true });
});

app.post('/friends/unblock', (req, res) => {
  const r = resolveFriendsAction(req, res);
  if (!r) return;
  const { account, target } = r;
  db.unblock(account.id, target.id);
  res.json({ ok: true });
});

app.get('/friends/presence', (req, res) => {
  // Every other /friends/* route rate-limits via resolveFriendsAction — this one bypasses that
  // shared preamble (it doesn't take a target username, so most of resolveFriendsAction doesn't
  // apply) and was left with no rate limit at all as a result. Found by a presence-exposure
  // audit — not reachable against arbitrary accounts (the target list only ever comes from the
  // caller's own db.getFriends, never client input), but nothing stopped a friend from polling
  // far faster than the real client's own 8s interval to build a higher-resolution room-hopping
  // log of another friend than the UI intends.
  if (isFriendsActionRateLimited(req)) return res.status(429).json({ error: 'Too many attempts — try again in a minute' });
  const account = getAccountFromReq(req);
  if (!account) return res.status(401).json({ error: 'Not signed in' });
  // getFriends already JOINs accounts for the username — it now also selects the id directly,
  // so this no longer needs a second getAccountByUsername lookup per friend (an N+1 that ran on
  // every 8s presence poll while the friends panel is open).
  const presence = db.getFriends(account.id).map((f) => {
    const p = getAccountPresence(f.accountId);
    return { username: f.username, ...p };
  });
  res.json({ presence });
});

// ---- Scorpture (account-based video sharing app) — browsing/watching works signed-out,
// uploading/commenting/liking/subscribing all require an account, same split as Friends above.
// Video/thumbnail files themselves go through the existing generic /upload endpoint (already
// accepts video/* mimetypes, 300MB limit) — these routes only ever handle the metadata rows.
const VERIFIED_SUBSCRIBER_THRESHOLD = 1000000;
const SCORPTURE_CATEGORIES = ['Gaming', 'Music', 'Education', 'Comedy', 'Vlogs', 'Tech', 'Sports', 'Other'];

app.get('/api/scorpture/categories', (req, res) => {
  res.json({ categories: SCORPTURE_CATEGORIES });
});

app.get('/api/scorpture/videos', (req, res) => {
  const search = String(req.query.search || '').slice(0, 100).trim();
  const channel = String(req.query.channel || '').trim();
  const category = SCORPTURE_CATEGORIES.includes(req.query.category) ? req.query.category : null;
  let uploaderId = null;
  if (channel) {
    const channelAccount = db.getAccountByUsername(channel);
    if (!channelAccount) return res.json({ videos: [] });
    uploaderId = channelAccount.id;
  }
  const videos = db.listScorptureVideos({ search: search || null, uploaderId, category });
  // Cached per-request — a channel page lists many videos from the same one uploader, no need to
  // re-fetch their account row/subscriber count for every single one.
  const avatarCache = new Map();
  function uploaderAvatar(id) {
    if (!avatarCache.has(id)) {
      const acc = db.getAccountById(id);
      avatarCache.set(id, acc ? acc.scorpture_avatar_url || null : null);
    }
    return avatarCache.get(id);
  }
  const verifiedCache = new Map();
  function uploaderVerified(id) {
    if (!verifiedCache.has(id)) {
      verifiedCache.set(id, db.getScorptureSubscriberCount(id) >= VERIFIED_SUBSCRIBER_THRESHOLD);
    }
    return verifiedCache.get(id);
  }
  res.json({
    videos: videos.map((v) => ({
      id: v.id,
      title: v.title,
      thumbnailUrl: v.thumbnail_url,
      uploaderUsername: v.uploader_username,
      uploaderAvatarUrl: uploaderAvatar(v.uploader_id),
      uploaderVerified: uploaderVerified(v.uploader_id),
      category: v.category,
      views: v.views,
      createdAt: v.created_at,
      uploaderLive: liveStreams.has(v.uploader_id),
    })),
  });
});

app.get('/api/scorpture/videos/:id/chat-replay', (req, res) => {
  res.json({ messages: db.getChatReplay(String(req.params.id)) });
});

app.get('/api/scorpture/chat-bans', (req, res) => {
  const account = getAccountFromReq(req);
  if (!account) return res.status(401).json({ error: 'Not signed in' });
  res.json({ bans: db.getScorptureChatBans(account.id) });
});
app.post('/api/scorpture/chat-bans/remove', (req, res) => {
  const account = getAccountFromReq(req);
  if (!account) return res.status(401).json({ error: 'Not signed in' });
  const target = db.getAccountByUsername(String((req.body && req.body.username) || ''));
  if (target) db.setScorptureChatBan(account.id, target.id, target.username, false);
  res.json({ ok: true, bans: db.getScorptureChatBans(account.id) });
});

// 🚀 Raid: send everyone watching your stream over to another live channel.
const raidCooldown = new Map();
app.post('/api/scorpture/raid', (req, res) => {
  const account = getAccountFromReq(req);
  if (!account) return res.status(401).json({ error: 'Not signed in' });
  const mine = liveStreams.get(account.id);
  if (!mine) return res.status(400).json({ error: 'You need to be live to raid' });
  const target = db.getAccountByUsername(String((req.body && req.body.username) || '').trim().replace(/^@/, ''));
  if (!target || target.id === account.id) return res.status(404).json({ error: 'No such channel' });
  if (!liveStreams.has(target.id)) return res.status(400).json({ error: `${target.username} isn’t live right now` });
  if (db.isBlockedBetween(account.id, target.id)) return res.status(403).json({ error: 'You can’t raid that channel' });
  if (Date.now() - (raidCooldown.get(account.id) || 0) < 60000) return res.status(429).json({ error: 'You just raided — wait a minute' });
  raidCooldown.set(account.id, Date.now());
  const n = mine.viewers.size;
  for (const v of mine.viewers.values()) send(v, { type: 'scorpture-raid', to: target.username, from: account.username });
  send(mine.ws, { type: 'scorpture-raid', to: target.username, from: account.username, self: true });
  streamBotSay(account.id, `🚀 Raiding ${target.username}! See you there!`);
  broadcastOverlay(target.id, { type: 'ov-raid', from: account.username, viewers: n });
  streamBotSay(target.id, `🚀 ${account.username} is raiding with ${n} viewer${n === 1 ? '' : 's'}!`);
  res.json({ ok: true, viewers: n });
});

// ✂️ Clips: anyone signed in can save the last 30 seconds of a live OBS stream (cut from the
// replay recording that's already being written) as a video on the streamer's channel.
const clipCooldown = new Map(); // clipper account id -> last clip time
const CLIP_SECONDS = 30;
app.post('/api/scorpture/live/:username/clip', (req, res) => {
  const account = getAccountFromReq(req);
  if (!account) return res.status(401).json({ error: 'Sign in to make clips' });
  const streamer = db.getAccountByUsername(req.params.username);
  const live = streamer && liveStreams.get(streamer.id);
  if (!live || !live.obs) return res.status(400).json({ error: 'This stream isn’t live right now' });
  if (db.isBlockedBetween(account.id, streamer.id) || (account.id !== streamer.id && db.isScorptureChatBanned(streamer.id, account.id))) return res.status(403).json({ error: 'You can’t clip this stream' });
  const session = [...obsSessions.values()].find((s) => s.accountId === streamer.id);
  if (!session || !session.replayFile) return res.status(400).json({ error: 'Clips are off for this stream (the streamer turned replays off)' });
  const now = Date.now();
  if (now - (clipCooldown.get(account.id) || 0) < 30000) return res.status(429).json({ error: 'Wait a little before making another clip' });
  const elapsed = (now - session.recordStartedAt) / 1000;
  if (elapsed < 8) return res.status(400).json({ error: 'The stream just started — try again in a few seconds' });
  clipCooldown.set(account.id, now);
  const base = `clip-${crypto.randomUUID()}`;
  const out = path.join(__dirname, 'public/uploads', `${base}.mp4`);
  const thumb = path.join(__dirname, 'public/uploads', `${base}.jpg`);
  const start = Math.max(0, elapsed - CLIP_SECONDS - 1);
  const { execFile } = require('child_process');
  execFile('ffmpeg', ['-loglevel', 'error', '-y', '-ss', start.toFixed(2), '-i', session.replayFile, '-t', String(CLIP_SECONDS), '-c', 'copy', '-movflags', '+faststart', out], { timeout: 60000 }, (err) => {
    let size = 0;
    try { size = fs.statSync(out).size; } catch { /* missing */ }
    if (err || size < 20 * 1024) { fs.rm(out, { force: true }, () => {}); return res.status(500).json({ error: 'Couldn’t make that clip — try again' }); }
    execFile('ffmpeg', ['-loglevel', 'error', '-y', '-ss', '1', '-i', out, '-frames:v', '1', '-vf', 'scale=640:-2', thumb], { timeout: 30000 }, (terr) => {
      const id = crypto.randomUUID();
      db.insertScorptureVideo({
        id,
        uploaderId: streamer.id,
        uploaderUsername: streamer.username,
        title: `✂️ ${String(live.title || 'Clip').slice(0, 90)}`,
        description: `✂️ Clipped by ${account.username} during a live stream.`,
        videoUrl: `/uploads/${base}.mp4`,
        thumbnailUrl: !terr && fs.existsSync(thumb) ? `/uploads/${base}.jpg` : null,
        category: null,
        createdAt: Date.now(),
      });
      streamBotSay(streamer.id, `✂️ ${account.username} clipped that!`);
      res.json({ ok: true, id });
    });
  });
});

app.get('/api/scorpture/videos/:id', (req, res) => {
  const account = getAccountFromReq(req);
  const video = db.getScorptureVideo(req.params.id);
  if (!video) return res.status(404).json({ error: 'Video not found' });
  // No auth, no prior rate limit on this route at all — unlike its siblings (/comments,
  // /report), which both already got isPostMediaRateLimited this session. A scripted loop could
  // otherwise inflate any video's view count arbitrarily with unbounded DB writes. Skipping just
  // the write (not the whole route) when rate-limited, rather than 429ing the response, so a
  // real user quickly browsing several videos never sees the page itself fail to load — only
  // the vanity view-counter silently stops incrementing past the burst.
  const countedView = !isPostMediaRateLimited(req);
  if (countedView) db.bumpScorptureViews(video.id);
  const uploaderAccount = db.getAccountById(video.uploader_id);
  const subscriberCount = db.getScorptureSubscriberCount(video.uploader_id);
  res.json({
    id: video.id,
    title: video.title,
    description: video.description,
    videoUrl: video.video_url,
    thumbnailUrl: video.thumbnail_url,
    category: video.category,
    uploaderUsername: video.uploader_username,
    uploaderAvatarUrl: uploaderAccount ? uploaderAccount.scorpture_avatar_url || null : null,
    uploaderVerified: subscriberCount >= VERIFIED_SUBSCRIBER_THRESHOLD,
    views: video.views + (countedView ? 1 : 0),
    createdAt: video.created_at,
    likeCount: db.getScorptureLikeCount(video.id),
    liked: account ? db.hasScorptureLiked(video.id, account.id) : false,
    subscriberCount,
    subscribed: account ? db.isScorptureSubscribed(account.id, video.uploader_id) : false,
    isOwner: account ? account.id === video.uploader_id : false,
    live: liveStreams.has(video.uploader_id),
  });
});

// Fans a push notification out to every subscriber of a channel — shared by "new video" (below)
// and "went live" (scorpture-go-live handler). Same webpush.sendNotification + 404/410 cleanup
// pattern as pushMentionNotifications above, just fed from getScorptureSubscriberIds instead of
// an @mention match.
function notifyScorptureSubscribers(channelId, payload) {
  const subscriberIds = db.getScorptureSubscriberIds(channelId);
  for (const subscriberId of subscriberIds) {
    // Same block enforcement every other cross-account push channel already respects (friend-DM,
    // group-DM) — a subscription predates a block, so without this a channel owner's new-video/
    // went-live push would keep reaching someone they'd since blocked (or been blocked by).
    if (db.isBlockedBetween(channelId, subscriberId)) continue;
    sendPushToSubs(db.getPushSubscriptionsForAccount(subscriberId), payload);
  }
}

app.post('/api/scorpture/videos', (req, res) => {
  const account = getAccountFromReq(req);
  if (!account) return res.status(401).json({ error: 'Not signed in' });
  // Unlike its siblings (.../comments, .../report — both already rate-limited), this insert-a-
  // new-row-with-no-cap route had no throttle of its own. Uploading the video file itself is
  // already rate-limited (POST /upload), but nothing stopped reusing that same already-uploaded
  // videoUrl across unlimited create calls, each one a fresh unbounded row in scorpture_videos.
  if (isPostMediaRateLimited(req)) return res.status(429).json({ error: 'Too many uploads too quickly — slow down a bit.' });
  const title = String(req.body.title || '').slice(0, 100).trim();
  const description = String(req.body.description || '').slice(0, 2000).trim();
  const videoUrl = typeof req.body.videoUrl === 'string' ? req.body.videoUrl.slice(0, 2000) : '';
  // Same /uploads/ prefix requirement the PUT (edit) route already enforces below and every
  // other "store this URL" route in the app (banner, avatar) enforces — this create route was
  // the one place a thumbnail could be set to an arbitrary external URL, letting an uploaded
  // video silently act as a tracking pixel against everyone who ever sees it listed.
  const thumbnailUrl = typeof req.body.thumbnailUrl === 'string' && req.body.thumbnailUrl.startsWith('/uploads/')
    ? req.body.thumbnailUrl.slice(0, 2000)
    : null;
  const category = SCORPTURE_CATEGORIES.includes(req.body.category) ? req.body.category : null;
  if (!title || !videoUrl.startsWith('/uploads/')) return res.status(400).json({ error: 'Missing title or video file' });
  // Claimed only after the title/videoUrl check above — a missing title (a real, plausible client
  // bug or user slip, not just a hypothetical) used to reject here *after* the video/thumbnail were
  // already marked claimed, orphaning a genuinely-uploaded file on disk forever with no sweep able
  // to reach it. Same fix as /post-image and /post-media above.
  claimUpload(videoUrl);
  claimUpload(thumbnailUrl);
  const id = crypto.randomUUID();
  db.insertScorptureVideo({
    id,
    uploaderId: account.id,
    uploaderUsername: account.username,
    title,
    description,
    videoUrl,
    thumbnailUrl,
    category,
    createdAt: Date.now(),
  });
  notifyScorptureSubscribers(account.id, { title: `${account.username} uploaded a new video`, body: title });
  makeVideoWebPlayable(videoUrl);
  res.json({ id });
});

// 📱 Phones (iPhones by default) film in HEVC/H.265, which Chrome/Firefox on most PCs can't decode —
// the video plays as sound only. After a Scorpture upload, check the codec and, if it isn't one
// every browser plays, re-encode it to H.264 in the background and swap it in under the SAME file
// name, so the stored URL never changes. One conversion at a time to keep the server responsive.
const WEB_PLAYABLE_CODECS = new Set(['h264', 'vp8', 'vp9', 'av1']);
const videoConvertQueue = [];
let videoConvertBusy = false;
function makeVideoWebPlayable(videoUrl) {
  if (typeof videoUrl !== 'string' || !videoUrl.startsWith('/uploads/')) return;
  const uploadsDir = path.join(__dirname, 'public/uploads');
  const file = path.join(__dirname, 'public', videoUrl);
  if (!file.startsWith(uploadsDir + path.sep)) return;
  videoConvertQueue.push(file);
  runVideoConvertQueue();
}
function runVideoConvertQueue() {
  if (videoConvertBusy || !videoConvertQueue.length) return;
  videoConvertBusy = true;
  const file = videoConvertQueue.shift();
  const done = () => { videoConvertBusy = false; runVideoConvertQueue(); };
  const { execFile } = require('child_process');
  execFile('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', file], { timeout: 30000 }, (perr, out) => {
    const codec = String(out || '').trim();
    if (perr || !codec || WEB_PLAYABLE_CODECS.has(codec)) return done();
    const tmp = path.join(path.dirname(file), `.converting-${path.basename(file)}.mp4`);
    console.log(`[scorpture] Converting ${path.basename(file)} from ${codec} to h264 so every browser can show it`);
    execFile('nice', ['ffmpeg', '-loglevel', 'error', '-y', '-i', file, '-map', '0:v:0', '-map', '0:a:0?',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', '-f', 'mp4', tmp], { timeout: 30 * 60 * 1000 }, (ferr) => {
      // Deleted while converting? Then don't resurrect it — just drop the converted copy.
      if (ferr || !fs.existsSync(file)) {
        if (ferr) console.error(`[scorpture] Couldn't convert ${path.basename(file)}:`, ferr.message);
        fs.unlink(tmp, () => {});
        return done();
      }
      fs.rename(tmp, file, (rerr) => {
        if (rerr) { console.error('[scorpture] Swap after convert failed:', rerr.message); fs.unlink(tmp, () => {}); }
        done();
      });
    });
  });
}

// Metadata-only edit (title/description/category, optionally a re-uploaded thumbnail) — the
// video file itself stays fixed once published, same split delete has vs. what it can't undo.
app.put('/api/scorpture/videos/:id', (req, res) => {
  const account = getAccountFromReq(req);
  if (!account) return res.status(401).json({ error: 'Not signed in' });
  // Bounded to the caller's own video, but its sibling create route (POST /videos/:id/comments
  // below) already has this same gate — an unthrottled authenticated edit loop is still real DB
  // write pressure, just not unbounded growth like the view-counter above.
  if (isPostMediaRateLimited(req)) return res.status(429).json({ error: 'Too many edits too quickly — slow down a bit.' });
  const video = db.getScorptureVideo(req.params.id);
  if (!video) return res.status(404).json({ error: 'Video not found' });
  if (video.uploader_id !== account.id) return res.status(403).json({ error: 'Not your video' });
  const title = String(req.body.title || '').slice(0, 100).trim();
  if (!title) return res.status(400).json({ error: 'Title required' });
  const description = String(req.body.description || '').slice(0, 2000).trim();
  const category = SCORPTURE_CATEGORIES.includes(req.body.category) ? req.body.category : null;
  const thumbnailUrl = typeof req.body.thumbnailUrl === 'string' && req.body.thumbnailUrl.startsWith('/uploads/')
    ? req.body.thumbnailUrl.slice(0, 2000)
    : video.thumbnail_url;
  claimUpload(thumbnailUrl);
  db.updateScorptureVideo(video.id, { title, description, category, thumbnailUrl });
  // Found by a file-upload storage audit: replacing the thumbnail here never deleted the file it
  // superseded — claimUpload only stops the NEW url from being swept as orphaned, it does nothing
  // for the old one, which nothing else ever references again. Same unbounded-disk-fill shape as
  // the video-delete route just above (upload near the cap, re-edit the thumbnail, repeat).
  if (thumbnailUrl !== video.thumbnail_url) deleteUploadFile(video.thumbnail_url);
  res.json({ ok: true, title, description, category, thumbnailUrl });
});

app.delete('/api/scorpture/videos/:id', (req, res) => {
  const account = getAccountFromReq(req);
  if (!account) return res.status(401).json({ error: 'Not signed in' });
  const video = db.getScorptureVideo(req.params.id);
  if (!video) return res.status(404).json({ error: 'Video not found' });
  if (video.uploader_id !== account.id) return res.status(403).json({ error: 'Not your video' });
  db.deleteScorptureVideo(video.id);
  // deleteScorptureVideo only removes the DB rows — without this, the actual video/thumbnail
  // files stay in public/uploads/ forever (an easy unbounded disk-fill: upload near the 300MB
  // cap, delete, repeat). Same deleteUploadFile() helper the room-retention cleanup job uses.
  deleteUploadFile(video.video_url);
  deleteUploadFile(video.thumbnail_url);
  res.json({ ok: true });
});

app.get('/api/scorpture/videos/:id/comments', (req, res) => {
  res.json({ comments: db.getScorptureComments(req.params.id) });
});

app.post('/api/scorpture/videos/:id/comments', (req, res) => {
  const account = getAccountFromReq(req);
  if (!account) return res.status(401).json({ error: 'Not signed in' });
  // Same missing-flood-gate class of bug as /post-image /post-media above — a plain HTTP route
  // with no WebSocket, so it never hit the ws.msgTimestamps limiter every other message-creation
  // path shares.
  if (isPostMediaRateLimited(req)) return res.status(429).json({ error: 'Too many comments too quickly — slow down a bit.' });
  const video = db.getScorptureVideo(req.params.id);
  if (!video) return res.status(404).json({ error: 'Video not found' });
  const text = String(req.body.text || '').slice(0, 1000).trim();
  if (!text) return res.status(400).json({ error: 'Empty comment' });
  const comment = {
    id: crypto.randomUUID(),
    videoId: video.id,
    accountId: account.id,
    username: account.username,
    text,
    createdAt: Date.now(),
  };
  db.insertScorptureComment(comment);
  res.json({ comment: { id: comment.id, username: comment.username, text: comment.text, created_at: comment.createdAt } });
});

app.put('/api/scorpture/comments/:id', (req, res) => {
  const account = getAccountFromReq(req);
  if (!account) return res.status(401).json({ error: 'Not signed in' });
  // Same gap as PUT /videos/:id above — its sibling create route already has this.
  if (isPostMediaRateLimited(req)) return res.status(429).json({ error: 'Too many edits too quickly — slow down a bit.' });
  const text = String(req.body.text || '').slice(0, 1000).trim();
  if (!text) return res.status(400).json({ error: 'Empty comment' });
  // updateScorptureComment's WHERE clause is the ownership check — a comment id that exists but
  // belongs to someone else updates zero rows, same 403 either way as one that doesn't exist.
  const updated = db.updateScorptureComment(req.params.id, account.id, text);
  if (!updated) return res.status(403).json({ error: "Comment not found or not yours" });
  res.json({ ok: true, text });
});

app.post('/api/scorpture/videos/:id/like', (req, res) => {
  const account = getAccountFromReq(req);
  if (!account) return res.status(401).json({ error: 'Not signed in' });
  const video = db.getScorptureVideo(req.params.id);
  if (!video) return res.status(404).json({ error: 'Video not found' });
  const liked = db.toggleScorptureLike(video.id, account.id);
  res.json({ liked, likeCount: db.getScorptureLikeCount(video.id) });
});

app.post('/api/scorpture/videos/:id/report', (req, res) => {
  const account = getAccountFromReq(req);
  if (!account) return res.status(401).json({ error: 'Not signed in' });
  // Unlike its sibling /like just above (a toggle — one row per account, bounded), every call
  // here inserts a brand-new report row with no cap, an unbounded-growth/admin-queue-spam vector.
  if (isPostMediaRateLimited(req)) return res.status(429).json({ error: 'Too many reports too quickly' });
  const video = db.getScorptureVideo(req.params.id);
  if (!video) return res.status(404).json({ error: 'Video not found' });
  db.insertScorptureReport({
    id: crypto.randomUUID(),
    videoId: video.id,
    reporterAccountId: account.id,
    reporterUsername: account.username,
    uploaderUsername: video.uploader_username,
    reason: String(req.body.reason || '').slice(0, 300).trim() || null,
  });
  res.json({ ok: true });
});

// Newest videos across every channel this account subscribes to — the actual payoff for
// subscribing, see getScorptureSubscriptionFeed's comment in db.js.
app.get('/api/scorpture/subscriptions/feed', (req, res) => {
  const account = getAccountFromReq(req);
  if (!account) return res.status(401).json({ error: 'Not signed in' });
  const videos = db.getScorptureSubscriptionFeed(account.id);
  const avatarCache = new Map();
  function uploaderAvatar(id) {
    if (!avatarCache.has(id)) {
      const acc = db.getAccountById(id);
      avatarCache.set(id, acc ? acc.scorpture_avatar_url || null : null);
    }
    return avatarCache.get(id);
  }
  res.json({
    videos: videos.map((v) => ({
      id: v.id,
      title: v.title,
      thumbnailUrl: v.thumbnail_url,
      uploaderUsername: v.uploader_username,
      uploaderAvatarUrl: uploaderAvatar(v.uploader_id),
      uploaderVerified: db.getScorptureSubscriberCount(v.uploader_id) >= VERIFIED_SUBSCRIBER_THRESHOLD,
      category: v.category,
      views: v.views,
      createdAt: v.created_at,
      uploaderLive: liveStreams.has(v.uploader_id),
    })),
  });
});

app.get('/api/scorpture/channels/:username', (req, res) => {
  const account = getAccountFromReq(req);
  const channelAccount = db.getAccountByUsername(req.params.username);
  if (!channelAccount) return res.status(404).json({ error: 'No such channel' });
  const liveStream = liveStreams.get(channelAccount.id);
  const subscriberCount = db.getScorptureSubscriberCount(channelAccount.id);
  res.json({
    username: channelAccount.username,
    subscriberCount,
    verified: subscriberCount >= VERIFIED_SUBSCRIBER_THRESHOLD,
    subscribed: account ? db.isScorptureSubscribed(account.id, channelAccount.id) : false,
    isOwner: account ? account.id === channelAccount.id : false,
    live: !!liveStream,
    liveTitle: liveStream ? liveStream.title : null,
    bannerUrl: channelAccount.scorpture_banner_url || null,
    avatarUrl: channelAccount.scorpture_avatar_url || null,
    description: channelAccount.scorpture_description || null,
    nextStream: (() => { const st = publicStreamSettings(channelAccount.id); return st.nextStreamAt ? { at: st.nextStreamAt, text: st.nextStreamText } : null; })(),
  });
});

app.post('/api/scorpture/channels/:username/subscribe', (req, res) => {
  const account = getAccountFromReq(req);
  if (!account) return res.status(401).json({ error: 'Not signed in' });
  const channelAccount = db.getAccountByUsername(req.params.username);
  if (!channelAccount) return res.status(404).json({ error: 'No such channel' });
  if (channelAccount.id === account.id) return res.status(400).json({ error: "Can't subscribe to your own channel" });
  const subscribed = db.toggleScorptureSubscription(account.id, channelAccount.id);
  const subscriberCount = db.getScorptureSubscriberCount(channelAccount.id);
  if (subscribed) {
    // 🔔 On-stream alert (only once per person per stream, so unsub/resub can't spam it).
    const stream = liveStreams.get(channelAccount.id);
    const already = stream && stream.newSubs && stream.newSubs.includes(account.username);
    if (stream && !already) (stream.newSubs = stream.newSubs || []).push(account.username);
    if (!already) broadcastOverlay(channelAccount.id, { type: 'ov-sub', username: account.username, total: subscriberCount });
  }
  res.json({ subscribed, subscriberCount });
});

// Banner image is set for your own channel only (there's no username in the URL — it always
// targets whichever account the bearer token resolves to), same "already uploaded via /upload,
// this just records the URL" pattern as posting a video.
app.post('/api/scorpture/banner', (req, res) => {
  const account = getAccountFromReq(req);
  if (!account) return res.status(401).json({ error: 'Not signed in' });
  const bannerUrl = typeof req.body.bannerUrl === 'string' ? req.body.bannerUrl.slice(0, 2000) : '';
  claimUpload(bannerUrl);
  if (!bannerUrl.startsWith('/uploads/')) return res.status(400).json({ error: 'Missing banner image' });
  const oldBannerUrl = account.scorpture_banner_url;
  db.setScorptureBanner(account.id, bannerUrl);
  // Found by a file-upload storage audit: replacing a banner/avatar never deleted the file it
  // superseded, letting an account re-upload near the 300MB cap indefinitely with no cleanup —
  // same unbounded-disk-fill shape as the video-delete/thumbnail-edit fixes above.
  if (bannerUrl !== oldBannerUrl) deleteUploadFile(oldBannerUrl);
  res.json({ ok: true, bannerUrl });
});

// Same "own account only" shape as /api/scorpture/banner — replaces the auto-generated
// initial-letter avatar (see avatarHtml() client-side) with an uploaded picture.
app.post('/api/scorpture/avatar', (req, res) => {
  const account = getAccountFromReq(req);
  if (!account) return res.status(401).json({ error: 'Not signed in' });
  const avatarUrl = typeof req.body.avatarUrl === 'string' ? req.body.avatarUrl.slice(0, 2000) : '';
  claimUpload(avatarUrl);
  if (!avatarUrl.startsWith('/uploads/')) return res.status(400).json({ error: 'Missing avatar image' });
  const oldAvatarUrl = account.scorpture_avatar_url;
  db.setScorptureAvatar(account.id, avatarUrl);
  // Same leaked-file-on-replace fix as /api/scorpture/banner above.
  if (avatarUrl !== oldAvatarUrl) deleteUploadFile(oldAvatarUrl);
  res.json({ ok: true, avatarUrl });
});

// Same "own account only" shape as banner/avatar above — plain text, no upload involved.
app.post('/api/scorpture/description', (req, res) => {
  const account = getAccountFromReq(req);
  if (!account) return res.status(401).json({ error: 'Not signed in' });
  const description = typeof req.body.description === 'string' ? req.body.description.trim().slice(0, 1000) : '';
  db.setScorptureDescription(account.id, description || null);
  res.json({ ok: true, description: description || null });
});

// Cosmetic-only admin panel, hardcoded to one specific account by its immutable id. Originally
// checked username *and* email instead — found by an account-recovery/email-flow audit to be a
// latent gap: email is never verified at signup (self-reported, and MAX_ACCOUNTS_PER_EMAIL even
// permits several accounts sharing one email), so it adds no real defense-in-depth, and account
// deletion doesn't exist in this app (confirmed by that same audit) so there was never actually a
// "deleted/recreated account" case to defend against in the first place — a username IS
// permanently reserved the moment its original owner holds it, but only for as long as they don't
// rename away from it, at which point anyone could reclaim 'supdid67' and self-declare the same
// email at signup, passing the old check outright. account.id is this app's one truly immutable,
// non-reusable identifier (a session-verified accounts.id, never reassigned), so it's the only
// safe thing to hardcode a permanent identity check against. The right-click-the-logo UI gate in
// videos.js is purely a discovery mechanic; this check here is the actual boundary, same
// getAccountFromReq(req) auth every other route uses, so there is no way to hit this by guessing
// a URL — it 403s anyone whose token doesn't resolve to this exact account.
const SCORPTURE_ADMIN_ACCOUNT_ID = '6b108ee9-cd84-44dc-a50f-823066886f9a';
function isScorptureAdmin(account) {
  return !!account && account.id === SCORPTURE_ADMIN_ACCOUNT_ID;
}

app.get('/api/scorpture/admin/bonus-subscribers', (req, res) => {
  const account = getAccountFromReq(req);
  if (!isScorptureAdmin(account)) return res.status(403).json({ error: 'Not authorized' });
  res.json({ bonusSubscribers: db.getScorptureBonusSubscribers(account.id) });
});

app.post('/api/scorpture/admin/bonus-subscribers', (req, res) => {
  const account = getAccountFromReq(req);
  if (!isScorptureAdmin(account)) return res.status(403).json({ error: 'Not authorized' });
  const count = Math.max(0, Math.min(1000000000, Math.floor(Number(req.body.count))));
  if (!Number.isFinite(count)) return res.status(400).json({ error: 'Invalid count' });
  db.setScorptureBonusSubscribers(account.id, count);
  res.json({ ok: true, bonusSubscribers: count });
});

// ---- Stream overlays — text/image graphics a broadcaster composites onto their own video
// client-side (see startGoLive/drawOverlaysOnCanvas in videos.js) before it ever reaches a
// viewer, so nothing server-side renders these; this is just the saved list of what to draw.
// Always your own account only, same "own account only" shape as banner/avatar above. ----
const OVERLAY_TYPES = ['text', 'image'];
const OVERLAY_POSITIONS = ['top-left', 'top-right', 'bottom-left', 'bottom-right', 'center'];
const MAX_OVERLAYS = 10;

app.get('/api/scorpture/overlays', (req, res) => {
  const account = getAccountFromReq(req);
  if (!account) return res.status(401).json({ error: 'Not signed in' });
  res.json({ overlays: db.getScorptureOverlays(account.id) });
});

app.post('/api/scorpture/overlays', (req, res) => {
  const account = getAccountFromReq(req);
  if (!account) return res.status(401).json({ error: 'Not signed in' });
  const input = Array.isArray(req.body.overlays) ? req.body.overlays : null;
  if (!input) return res.status(400).json({ error: 'Missing overlays list' });
  if (input.length > MAX_OVERLAYS) return res.status(400).json({ error: `Max ${MAX_OVERLAYS} overlays` });
  const overlays = [];
  for (const raw of input) {
    // A non-object entry (null, a bare string, etc.) previously threw reading raw.type below,
    // caught only by the global error handler as a generic 500 — a real 400 is more honest about
    // what actually went wrong (a malformed request body, not a server-side failure).
    if (!raw || typeof raw !== 'object') return res.status(400).json({ error: 'Each overlay must be an object' });
    const type = OVERLAY_TYPES.includes(raw.type) ? raw.type : null;
    const position = OVERLAY_POSITIONS.includes(raw.position) ? raw.position : 'top-left';
    const content = String(raw.content || '').slice(0, type === 'text' ? 200 : 2000).trim();
    if (!type || !content) return res.status(400).json({ error: 'Each overlay needs a type and content' });
    if (type === 'image' && !content.startsWith('/uploads/')) {
      return res.status(400).json({ error: 'Image overlays must reference an uploaded file' });
    }
    overlays.push({ id: crypto.randomUUID(), type, content, position });
  }
  // Claimed only once every overlay in the list has passed validation — claiming inside the loop
  // above (as this used to) left earlier images in the list permanently claimed (exempt from the
  // orphan sweep forever) whenever a later item's validation failure aborted the whole request
  // before any of them were actually saved to setScorptureOverlays below. Same "claim only after
  // every rejection has already passed" ordering /post-image's fix elsewhere in this file already
  // established — this loop just hadn't gotten it.
  for (const o of overlays) {
    if (o.type === 'image') claimUpload(o.content);
  }
  // Found by a file-upload storage audit: this route replaces the whole overlay list every call,
  // but an old image overlay dropped from the new list (removed, or replaced with a fresh upload)
  // was never deleted — nothing else ever references it again once it drops out of this row. Same
  // unbounded-disk-fill shape as the banner/avatar/thumbnail fixes above; diffed against the new
  // list (not deleted unconditionally) so an image kept unchanged across saves survives.
  const keptUrls = new Set(overlays.filter((o) => o.type === 'image').map((o) => o.content));
  for (const old of db.getScorptureOverlays(account.id)) {
    if (old.type === 'image' && !keptUrls.has(old.content)) deleteUploadFile(old.content);
  }
  db.setScorptureOverlays(account.id, overlays);
  res.json({ overlays });
});

// roomCode -> { history: [], clients: Set<ws>, bc?: {...}, gw?: Map<level, {...}> }
const rooms = new Map();

// accountId -> Set<ws> — every live connection an account is signed into (a friend can have
// several tabs/devices open), used for the online dot / "join their room" in the friends panel.
// Populated from join-server (below) when the client includes its account token; anonymous
// (no-account) connections never appear here since there's no stable identity to key on.
const accountConnections = new Map();

function registerAccountConnection(ws, accountId) {
  // A connection can call join-server more than once with a *different* account's token without
  // ever disconnecting in between — signing out and into a different account in the same tab
  // (see app.js's signOutAccount, which only clears client-side state, no server message) then
  // sending a fresh join-server for the new account. Without unregistering the old association
  // first, that connection stays permanently stuck in the *old* account's accountConnections set
  // too — the old account would show as online (see getAccountPresence, which drives the friends
  // list's online indicator) forever, or until this connection eventually closes and
  // unregisterAccountConnection runs using whatever ws.accountId is *by then* (the new account),
  // still never cleaning up the stale old-account entry. Same stale-identity-mapping bug class as
  // voice's leaveVoice fix elsewhere in this file, just via ws.accountId instead of a sub key.
  // Same reassignment also has to tear down a live Scorpture broadcast under the OLD account id
  // first — liveStreams is keyed by accountId, so switching ws.accountId out from under an active
  // broadcaster (found by a signaling-authorization audit) would otherwise leave that stream
  // permanently orphaned: scorpture-end-live and the eventual close-handler cleanup both look up
  // liveStreams by *current* ws.accountId, so neither could ever reach it again, and its real
  // viewers would keep waiting on signaling that can never arrive.
  if (ws.accountId && ws.accountId !== accountId) {
    const oldStream = liveStreams.get(ws.accountId);
    if (oldStream && oldStream.ws === ws) endScorptureLive(ws.accountId);
    unregisterAccountConnection(ws);
  }
  ws.accountId = accountId;
  if (!accountConnections.has(accountId)) accountConnections.set(accountId, new Set());
  accountConnections.get(accountId).add(ws);
}

function unregisterAccountConnection(ws) {
  if (!ws.accountId) return;
  const set = accountConnections.get(ws.accountId);
  if (!set) return;
  set.delete(ws);
  if (set.size === 0) accountConnections.delete(ws.accountId);
}

// Every minigame opens its own independent WebSocket from its own page (see the bc-join comment
// above), so kick-user/ban-user closing the *chat* connection never touched a target's
// already-open minigame tab for the same room — they'd stay a fully live participant (and, for
// ban, remain rejoinable-proof only against a *future* join, per the isBannedFromRoom checks
// added above, not evicted from a session already in progress). Reuses the exact same ws.on('close')
// cleanup every other disconnect already goes through — this just triggers it — rather than
// duplicating each game's own leave*() call here.
const MINIGAME_ROOM_FIELDS = ['bcRoom', 'gwRoom', 'swRoom', 'fgRoom', 'bbRoom', 'tvRoom', 'ttRoom', 'chRoom', 'hmRoom', 'dgRoom', 'wbRoom', 'arcadeRoom'];
function evictAccountFromRoomSessions(targetAccountId, roomCode) {
  if (!targetAccountId) return;
  const conns = accountConnections.get(targetAccountId);
  if (!conns) return;
  for (const c of [...conns]) {
    if (MINIGAME_ROOM_FIELDS.some((field) => c[field] === roomCode)) c.close(4000, 'Removed from room');
  }
}

// Online = has any live connection at all; roomCode/roomName come from the room tab the person
// most recently joined/typed/chatted in (roomActiveAt). Picking the first room-bearing connection
// in Set order used to show a stale idle tab's room when someone had two rooms open.
function getAccountPresence(accountId) {
  const set = accountConnections.get(accountId);
  if (!set || set.size === 0) return { online: false, roomCode: null, roomName: null };
  let roomCode = null;
  let bestAt = -1;
  for (const c of set) {
    if (c.room && (c.roomActiveAt || 0) > bestAt) {
      roomCode = c.room;
      bestAt = c.roomActiveAt || 0;
    }
  }
  const dbRoom = roomCode ? db.getRoom(roomCode) : null;
  return { online: true, roomCode, roomName: dbRoom ? dbRoom.name : null };
}

// ---- Scorpture live streaming — one-to-many WebRTC, entirely in-memory/ephemeral (no DB rows,
// a stream that isn't currently running has nothing to persist). Star topology, not a mesh like
// Voice Call: the broadcaster holds one RTCPeerConnection per viewer, each viewer holds exactly
// one connection back to the broadcaster. Scoped by account id (accountId -> stream), not by
// room, since Scorpture channels are account-based — see scorpture-hello below for how a
// videos.html tab gets registered in accountConnections without going through join-server's
// room-oriented profile setup.
// accountId -> { ws, username, title, startedAt, viewers: Map<viewerId, ws> }
const liveStreams = new Map();

// Channel account id -> Set of chat-overlay sockets (OBS browser sources).
const chatOverlays = new Map();
// 🎬 Stream extras: everything the stream-overlay.html widgets need, pushed to a channel's overlays.
const streamPolls = new Map(); // accountId -> { question, options, votes: Map<username, idx>, open }
const lastStreamSummary = new Map(); // accountId -> { chatters, newSubs, endedAt }
function broadcastOverlay(accountId, msg) {
  for (const ows of chatOverlays.get(accountId) || []) send(ows, msg);
}
function pollStateMsg(accountId) {
  const p = streamPolls.get(accountId);
  if (!p) return { type: 'ov-poll', poll: null };
  const counts = p.options.map((_, i) => [...p.votes.values()].filter((v) => v === i).length);
  return { type: 'ov-poll', poll: { question: p.question, options: p.options, counts, open: p.open } };
}
function overlayStatus(accountId) {
  const stream = liveStreams.get(accountId);
  const summary = stream ? { chatters: [...(stream.chatters || [])], newSubs: [...(stream.newSubs || [])] } : lastStreamSummary.get(accountId) || { chatters: [], newSubs: [] };
  return {
    type: 'ov-status',
    live: !!stream,
    viewers: stream ? stream.viewers.size : 0,
    startedAt: stream ? stream.startedAt : null,
    title: stream ? stream.title : null,
    subscribers: db.getScorptureSubscriberCount(accountId),
    settings: publicStreamSettings(accountId),
    chatters: summary.chatters.slice(-60),
    newSubs: summary.newSubs.slice(-30),
  };
}
function publicStreamSettings(accountId) {
  const st = db.getStreamSettings(accountId);
  return { nowPlaying: st.nowPlaying || '', goal: st.goal || 0, goalLabel: st.goalLabel || 'Subscriber goal', startsAt: st.startsAt || null, brbText: st.brbText || '',
    nextStreamAt: st.nextStreamAt && st.nextStreamAt > Date.now() ? st.nextStreamAt : null, nextStreamText: st.nextStreamText || '' };
}
// Viewer counts, timers etc. change constantly — a light push every 3s to channels with overlays open.
setInterval(() => {
  for (const accountId of chatOverlays.keys()) broadcastOverlay(accountId, overlayStatus(accountId));
}, Number(process.env.OVERLAY_TICK_MS) || 3000).unref();
// "ValkBot" reply in a channel's live chat (seen by the streamer, viewers and the chat box).
function streamBotSay(accountId, text) {
  const stream = liveStreams.get(accountId);
  const m = { type: 'scorpture-live-chat', username: 'ValkBot', bot: true, text: String(text).slice(0, 300), at: Date.now() };
  if (stream) { send(stream.ws, m); for (const v of stream.viewers.values()) send(v, m); }
  broadcastOverlay(accountId, m);
}
function streamChatCommand(accountId, text) {
  const m = text.match(/^!([a-z0-9_]{1,20})\b/i);
  if (!m) return null;
  const cmd = m[1].toLowerCase();
  const st = db.getStreamSettings(accountId);
  const custom = (st.commands || []).find((c) => c.cmd === cmd);
  if (custom) return custom.reply;
  const stream = liveStreams.get(accountId);
  if (cmd === 'uptime') {
    if (!stream) return 'Not live right now.';
    const mins = Math.floor((Date.now() - stream.startedAt) / 60000);
    return `Live for ${mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins} min`} ⏱️`;
  }
  if (cmd === 'game' && st.nowPlaying) return `Playing: ${st.nowPlaying} 🎮`;
  if (cmd === 'commands') {
    const list = ['!uptime', ...(st.nowPlaying ? ['!game'] : []), ...(st.commands || []).map((c) => `!${c.cmd}`)];
    return `Commands: ${list.join(' ')}`;
  }
  return null;
}
function leaveChatOverlay(ws) {
  if (!ws.chatOverlayFor) return;
  const set = chatOverlays.get(ws.chatOverlayFor);
  if (set) { set.delete(ws); if (!set.size) chatOverlays.delete(ws.chatOverlayFor); }
  ws.chatOverlayFor = null;
}

function endScorptureLive(accountId) {
  const stream = liveStreams.get(accountId);
  if (!stream) return;
  liveStreams.delete(accountId);
  lastStreamSummary.set(accountId, { chatters: [...(stream.chatters || [])], newSubs: [...(stream.newSubs || [])], endedAt: Date.now() });
  broadcastOverlay(accountId, overlayStatus(accountId));
  for (const viewerWs of stream.viewers.values()) {
    send(viewerWs, { type: 'scorpture-stream-ended' });
    viewerWs.scorptureStreamerAccountId = null;
    viewerWs.scorptureViewerId = null;
    viewerWs._scorptureViewerIp = null;
  }
}

// A viewer's own connection dropping — tell the streamer so it can close that one peer connection
// instead of leaving a dead RTCPeerConnection open forever.
function leaveScorptureLive(ws) {
  if (!ws.scorptureStreamerAccountId) return;
  const stream = liveStreams.get(ws.scorptureStreamerAccountId);
  if (stream && ws.scorptureViewerId) {
    stream.viewers.delete(ws.scorptureViewerId);
    if (stream.viewerIps && ws._scorptureViewerIp) {
      const n = (stream.viewerIps.get(ws._scorptureViewerIp) || 1) - 1;
      if (n <= 0) stream.viewerIps.delete(ws._scorptureViewerIp);
      else stream.viewerIps.set(ws._scorptureViewerIp, n);
    }
    send(stream.ws, { type: 'scorpture-viewer-left', viewerId: ws.scorptureViewerId });
  }
  ws._scorptureViewerIp = null;
  ws.scorptureStreamerAccountId = null;
  ws.scorptureViewerId = null;
}

app.get('/api/scorpture/live', (req, res) => {
  const streams = [...liveStreams.values()].map((s) => ({
    username: s.username,
    title: s.title,
    startedAt: s.startedAt,
    viewerCount: s.viewers.size,
  }));
  res.json({ streams });
});

// Found by a TURN-credential-abuse audit: the shared relay's own port pool (~/valk-turn) is only
// 10 UDP ports, shared across every local Valk instance (prod/dev/test) — the generic per-IP
// isPostMediaRateLimited gate below (8/6s, sized for image/media uploads) was generous enough
// that one signed-in account could mint all 10 credentials in ~7 seconds and hold hour-long
// relay allocations open, starving every real cross-NAT viewer on every environment. A dedicated,
// tighter, per-ACCOUNT limit (not just per-IP, since the whole point is one account doing this)
// closes the fast-mint path while still comfortably covering a real broadcaster's page opening
// several viewer connections in a normal burst.
const turnCredentialRateLimits = new Map();
const TURN_CREDENTIAL_WINDOW_MS = 10000;
const TURN_CREDENTIAL_MAX = 5;
function isTurnCredentialRateLimited(accountId) {
  const now = Date.now();
  const timestamps = (turnCredentialRateLimits.get(accountId) || []).filter((t) => now - t < TURN_CREDENTIAL_WINDOW_MS);
  if (timestamps.length >= TURN_CREDENTIAL_MAX) {
    turnCredentialRateLimits.set(accountId, timestamps);
    return true;
  }
  timestamps.push(now);
  turnCredentialRateLimits.set(accountId, timestamps);
  if (turnCredentialRateLimits.size > 10000) turnCredentialRateLimits.clear();
  return false;
}

// Mints a short-lived TURN credential from the local valk-turn service (see ~/valk-turn — a
// separate always-on process shared by every local Valk instance) so live-stream viewers/
// broadcasters can relay through it when a direct WebRTC P2P path can't be found (e.g. across
// unrelated networks). Ephemeral rather than a single static secret baked into client JS — a
// leaked static TURN credential would let anyone use this connection as an open relay forever.
// Shared by Scorpture and voice calls. When the relay isn't running (e.g. not installed on this
// server yet) it backs off for 5 minutes instead of retrying on every call, and only logs the
// failure once an hour — it used to file an error report on every single attempt.
let turnDownUntil = 0;
let turnLastReportedAt = 0;
async function mintTurnCredential() {
  if (Date.now() < turnDownUntil) return null;
  try {
    const turnRes = await fetch('http://127.0.0.1:3479/credential', { method: 'POST', signal: AbortSignal.timeout(2000) });
    if (!turnRes.ok) throw new Error('valk-turn admin API returned ' + turnRes.status);
    const cred = await turnRes.json();
    return { username: cred.username, credential: cred.credential, urls: cred.urls };
  } catch (err) {
    turnDownUntil = Date.now() + 5 * 60 * 1000;
    if (Date.now() - turnLastReportedAt > 60 * 60 * 1000) {
      turnLastReportedAt = Date.now();
      reportError('server', { message: 'turn-credentials: valk-turn unreachable: ' + err.message }, {});
    }
    return null;
  }
}

app.post('/api/scorpture/turn-credentials', async (req, res) => {
  const account = getAccountFromReq(req);
  if (!account) return res.status(401).json({ error: 'Not signed in' });
  if (isTurnCredentialRateLimited(account.id)) return res.status(429).json({ error: 'Too many requests too quickly' });
  if (isPostMediaRateLimited(req)) return res.status(429).json({ error: 'Too many requests too quickly' });
  // valk-turn being down shouldn't break live streaming entirely — callers fall back to
  // STUN-only (works when a direct P2P path exists) rather than getting a hard error.
  const cred = await mintTurnCredential();
  if (!cred) return res.status(503).json({ error: 'TURN relay unavailable' });
  res.json(cred);
});

// ---- Scorpture OBS streaming — OBS (or any RTMP encoder) publishes to
// rtmp://<host>:RTMP_PORT/live with the account's stream key; ffmpeg repackages that into HLS
// under live-hls/<accountId>/ and viewers play it with hls.js. The stream then shows up in
// liveStreams exactly like a browser broadcast (obs: true, ws: null) so the live list, channel
// LIVE badge, viewer count and live chat all just work. HLS paths are keyed by account id and
// served by username, never by stream key, so watching can't leak the key.
const RTMP_PORT = Number(process.env.RTMP_PORT ?? 1935);
// Address OBS should connect to when it isn't on this machine. Defaults to the first non-loopback
// IPv4 (a LAN address at home, the public IP on a cloud server); override if that guess is wrong.
const RTMP_PUBLIC_HOST = process.env.RTMP_PUBLIC_HOST || '';
const HLS_ROOT = path.join(__dirname, 'live-hls');
const obsSessions = new Map(); // rtmp session id -> { accountId, ffmpeg }

function newStreamKey() {
  return 'valk_' + crypto.randomBytes(18).toString('base64url');
}

function lanAddress() {
  for (const list of Object.values(require('os').networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) return a.address;
  }
  return 'localhost';
}

app.get('/api/scorpture/stream-key', (req, res) => {
  const account = getAccountFromReq(req);
  if (!account) return res.status(401).json({ error: 'Not signed in' });
  let info = db.getScorptureStreamKey(account.id);
  if (!info.key) {
    db.setScorptureStreamKey(account.id, newStreamKey());
    info = db.getScorptureStreamKey(account.id);
  }
  const stream = liveStreams.get(account.id);
  res.json({
    streamKey: info.key,
    title: info.title,
    rtmpEnabled: RTMP_PORT > 0,
    serverUrl: `rtmp://${RTMP_PUBLIC_HOST || lanAddress()}:${RTMP_PORT}/live`,
    localServerUrl: `rtmp://localhost:${RTMP_PORT}/live`,
    obsLive: !!(stream && stream.obs),
    saveReplays: info.saveReplays,
    // replays are skipped when the server is low on space — say so instead of failing silently
    replayDiskFull: !hasDiskRoomForReplay(),
  });
});

// 🎬 Stream extras settings (now playing, goal, chat commands, starting-soon countdown, BRB text).
app.get('/api/scorpture/stream-settings', (req, res) => {
  const account = getAccountFromReq(req);
  if (!account) return res.status(401).json({ error: 'Not signed in' });
  const st = db.getStreamSettings(account.id);
  res.json({ ...publicStreamSettings(account.id), commands: st.commands || [], poll: pollStateMsg(account.id).poll });
});
app.post('/api/scorpture/stream-settings', (req, res) => {
  const account = getAccountFromReq(req);
  if (!account) return res.status(401).json({ error: 'Not signed in' });
  if (isPostMediaRateLimited(req)) return res.status(429).json({ error: 'Too many changes too quickly' });
  const b = req.body || {};
  const st = db.getStreamSettings(account.id);
  if (typeof b.nowPlaying === 'string') st.nowPlaying = b.nowPlaying.trim().slice(0, 60);
  if (typeof b.goalLabel === 'string') st.goalLabel = b.goalLabel.trim().slice(0, 40) || 'Subscriber goal';
  if (b.goal !== undefined) st.goal = Math.max(0, Math.min(10000000, Math.floor(Number(b.goal) || 0)));
  if (typeof b.brbText === 'string') st.brbText = b.brbText.trim().slice(0, 80);
  // 📅 Next scheduled stream (shown on the channel page).
  if (b.nextStreamAt !== undefined) {
    const at = Number(b.nextStreamAt);
    st.nextStreamAt = Number.isFinite(at) && at > Date.now() && at < Date.now() + 90 * 86400000 ? Math.round(at) : null;
  }
  if (typeof b.nextStreamText === 'string') st.nextStreamText = b.nextStreamText.trim().slice(0, 60);
  if (b.startsInMinutes !== undefined) {
    const mins = Number(b.startsInMinutes);
    st.startsAt = Number.isFinite(mins) && mins > 0 && mins <= 240 ? Date.now() + Math.round(mins * 60000) : null;
  }
  if (Array.isArray(b.commands)) {
    const seen = new Set(['uptime', 'game', 'commands']);
    st.commands = b.commands.slice(0, 15).map((c) => ({
      cmd: String((c && c.cmd) || '').replace(/^!/, '').toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 20),
      reply: String((c && c.reply) || '').trim().slice(0, 200),
    })).filter((c) => c.cmd && c.reply && !seen.has(c.cmd) && seen.add(c.cmd));
  }
  db.setStreamSettings(account.id, st);
  broadcastOverlay(account.id, overlayStatus(account.id));
  res.json({ ok: true, ...publicStreamSettings(account.id), commands: st.commands || [] });
});
// 📊 On-stream poll: viewers vote by typing 1, 2, 3… in the live chat.
app.post('/api/scorpture/stream-poll', (req, res) => {
  const account = getAccountFromReq(req);
  if (!account) return res.status(401).json({ error: 'Not signed in' });
  if (isPostMediaRateLimited(req)) return res.status(429).json({ error: 'Too many changes too quickly' });
  if (req.body && req.body.action === 'end') {
    const p = streamPolls.get(account.id);
    if (p) p.open = false;
    broadcastOverlay(account.id, pollStateMsg(account.id));
    return res.json({ ok: true, poll: pollStateMsg(account.id).poll });
  }
  if (req.body && req.body.action === 'clear') {
    streamPolls.delete(account.id);
    broadcastOverlay(account.id, pollStateMsg(account.id));
    return res.json({ ok: true, poll: null });
  }
  const question = String((req.body && req.body.question) || '').trim().slice(0, 100);
  const options = (Array.isArray(req.body && req.body.options) ? req.body.options : []).map((o) => String(o || '').trim().slice(0, 40)).filter(Boolean).slice(0, 5);
  if (!question || options.length < 2) return res.status(400).json({ error: 'Add a question and at least 2 options' });
  streamPolls.set(account.id, { question, options, votes: new Map(), open: true });
  broadcastOverlay(account.id, pollStateMsg(account.id));
  streamBotSay(account.id, `📊 ${question} — vote by typing ${options.map((o, i) => `${i + 1} for ${o}`).join(', ')}`);
  res.json({ ok: true, poll: pollStateMsg(account.id).poll });
});

app.post('/api/scorpture/stream-key/replays', (req, res) => {
  const account = getAccountFromReq(req);
  if (!account) return res.status(401).json({ error: 'Not signed in' });
  db.setSaveStreamReplays(account.id, !!req.body.on);
  res.json({ ok: true, saveReplays: !!req.body.on });
});

app.post('/api/scorpture/stream-key/reset', (req, res) => {
  const account = getAccountFromReq(req);
  if (!account) return res.status(401).json({ error: 'Not signed in' });
  if (isPostMediaRateLimited(req)) return res.status(429).json({ error: 'Too many requests too quickly' });
  db.setScorptureStreamKey(account.id, newStreamKey());
  // A reset key should also kick whatever is currently streaming with the old one.
  for (const [sessionId, s] of obsSessions) {
    if (s.accountId === account.id) {
      const session = rtmpContext && rtmpContext.sessions.get(sessionId);
      if (session) session.reject();
    }
  }
  res.json({ streamKey: db.getScorptureStreamKey(account.id).key });
});

app.post('/api/scorpture/stream-key/title', (req, res) => {
  const account = getAccountFromReq(req);
  if (!account) return res.status(401).json({ error: 'Not signed in' });
  const title = String(req.body.title || '').slice(0, 100).trim();
  db.setScorptureObsTitle(account.id, title);
  const stream = liveStreams.get(account.id);
  if (stream && stream.obs && title) stream.title = title;
  res.json({ ok: true });
});

app.get('/scorpture-hls/:username/:file', (req, res) => {
  if (!/^(index\.m3u8|seg\d{1,8}\.ts)$/.test(req.params.file)) return res.status(404).end();
  const streamer = db.getAccountByUsername(req.params.username);
  const stream = streamer && liveStreams.get(streamer.id);
  if (!stream || !stream.obs) return res.status(404).end();
  res.set('Cache-Control', req.params.file.endsWith('.m3u8') ? 'no-cache, no-store' : 'max-age=60');
  res.sendFile(path.join(HLS_ROOT, streamer.id, req.params.file), (err) => {
    if (err && !res.headersSent) res.status(404).end();
  });
});

const REPLAY_MAX_SECONDS = 6 * 60 * 60;
const REPLAY_MIN_SECONDS = 30;
const REPLAY_MIN_FREE_BYTES = Number(process.env.REPLAY_MIN_FREE_BYTES) || 3 * 1024 * 1024 * 1024; // env: tests only
function hasDiskRoomForReplay() {
  try {
    const st = fs.statfsSync(path.join(__dirname, 'public/uploads'));
    return st.bavail * st.bsize > REPLAY_MIN_FREE_BYTES;
  } catch { return true; }
}
// After an OBS stream ends: make its recording a Scorpture video (with a thumbnail from the
// middle), or delete it if it's too short to be worth keeping.
function saveStreamReplay(s) {
  const file = s.replayFile;
  if (!file) return;
  s.replayFile = null;
  const seconds = Math.round((Date.now() - (s.recordStartedAt || Date.now())) / 1000);
  let size = 0;
  try { size = fs.statSync(file).size; } catch { return; }
  const discard = () => fs.rm(file, { force: true }, () => {});
  if (seconds < REPLAY_MIN_SECONDS || size < 100 * 1024) return discard();
  const account = db.getAccountById(s.accountId);
  if (!account) return discard();
  const base = path.basename(file, '.mp4');
  const thumbFile = path.join(__dirname, 'public/uploads', `${base}.jpg`);
  const { execFile } = require('child_process');
  // Thumbnail from early on: the raw recording has no index, so seeking to the middle of a
  // multi-hour stream meant ffmpeg scanning gigabytes first (slow, and could hit the timeout).
  const at = String(Math.max(1, Math.min(30, seconds / 2)));
  execFile('ffmpeg', ['-loglevel', 'error', '-y', '-ss', at, '-i', file, '-frames:v', '1', '-vf', 'scale=640:-2', thumbFile], { timeout: 60000 }, (err) => {
    const hasThumb = !err && fs.existsSync(thumbFile);
    const title = (s.title || db.getScorptureStreamKey(s.accountId).title || `${account.username}'s stream`).slice(0, 88);
    const mins = Math.floor(seconds / 60);
    const length = mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : mins ? `${mins}m ${seconds % 60}s` : `${seconds}s`;
    const videoId = crypto.randomUUID();
    const chatRows = (s.chatLog || []).map((m) => ({ t: Math.max(0, m.at - s.recordStartedAt), username: m.username, text: m.text }));
    if (chatRows.length) db.saveChatReplay(videoId, chatRows);
    db.insertScorptureVideo({
      id: videoId,
      uploaderId: account.id,
      uploaderUsername: account.username,
      title: `🔴 ${title}`,
      description: `🔴 Stream replay · ${length} long.`,
      videoUrl: `/uploads/${path.basename(file)}`,
      thumbnailUrl: hasThumb ? `/uploads/${path.basename(thumbFile)}` : null,
      category: null,
      createdAt: Date.now(),
    });
    indexStreamReplay(file);
  });
}

// ⚡ The recording is a *fragmented* MP4 (stays playable if ffmpeg dies mid-stream) — but it has
// no index, so a browser playing or seeking it fires hundreds of small range requests scanning
// the file, and long replays load painfully slowly. Re-pack it (stream copy, no quality loss,
// ~disk speed) into a normal MP4 with the index up front, then swap it in under the same name.
// Skipped if the disk can't hold a second copy plus a safety margin.
const REPLAY_INDEX_MARGIN_BYTES = 1024 * 1024 * 1024;
function indexStreamReplay(file, cb = () => {}) {
  let size = 0, free = 0;
  try {
    size = fs.statSync(file).size;
    const st = fs.statfsSync(path.dirname(file));
    free = st.bavail * st.bsize;
  } catch { return cb(false); }
  if (free < size + REPLAY_INDEX_MARGIN_BYTES) {
    console.log(`[replay] Not enough disk to index ${path.basename(file)} (needs ${Math.ceil((size + REPLAY_INDEX_MARGIN_BYTES) / 1e9)} GB free)`);
    return cb(false);
  }
  const tmp = path.join(path.dirname(file), `.indexing-${path.basename(file)}`);
  const { execFile } = require('child_process');
  execFile('nice', ['ffmpeg', '-loglevel', 'error', '-y', '-i', file, '-map', '0', '-c', 'copy', '-movflags', '+faststart', '-f', 'mp4', tmp], { timeout: 60 * 60 * 1000 }, (err) => {
    if (err || !fs.existsSync(file)) {
      if (err) console.error(`[replay] Indexing ${path.basename(file)} failed:`, err.message);
      fs.unlink(tmp, () => {});
      return cb(false);
    }
    fs.rename(tmp, file, (rerr) => {
      if (rerr) { fs.unlink(tmp, () => {}); return cb(false); }
      cb(true);
    });
  });
}

function stopObsSession(sessionId) {
  const s = obsSessions.get(sessionId);
  if (!s) return;
  obsSessions.delete(sessionId);
  clearInterval(s.readyPoll);
  const live = liveStreams.get(s.accountId);
  if (live && live.obs && live.obsSessionId === sessionId) { s.title = live.title; s.chatLog = live.chatLog || []; }
  // Ask ffmpeg to finish cleanly (closes the recording properly), then save the replay.
  if (s.ffmpeg && s.ffmpeg.exitCode === null) {
    const ff = s.ffmpeg;
    const hardKill = setTimeout(() => { if (ff.exitCode === null) ff.kill('SIGKILL'); }, 8000);
    ff.once('exit', () => { clearTimeout(hardKill); saveStreamReplay(s); });
    ff.kill('SIGINT');
  } else {
    saveStreamReplay(s);
  }
  const stream = liveStreams.get(s.accountId);
  // Only end it if it's still *this* OBS session's stream — a browser Go Live (or a newer OBS
  // session) may have replaced it since.
  if (stream && stream.obs && stream.obsSessionId === sessionId) endScorptureLive(s.accountId);
  fs.rm(path.join(HLS_ROOT, s.accountId), { recursive: true, force: true }, () => {});
}

let rtmpContext = null;
function startRtmpServer() {
  if (!(RTMP_PORT > 0)) return;
  let NodeRtmpServer;
  try {
    // The RTMP server class directly, not NodeMediaServer — that wrapper installs its own
    // process-wide uncaughtException (swallow) and SIGINT handlers, which would override this
    // file's own crash handling above.
    NodeRtmpServer = require('node-media-server/src/node_rtmp_server');
    rtmpContext = require('node-media-server/src/node_core_ctx');
    require('node-media-server/src/node_core_logger').setLogType(1); // errors only
  } catch (err) {
    console.log('OBS streaming disabled (node-media-server not installed):', err.message);
    return;
  }
  fs.rmSync(HLS_ROOT, { recursive: true, force: true });
  const ev = rtmpContext.nodeEvent;

  ev.on('prePublish', (id, streamPath) => {
    const session = rtmpContext.sessions.get(id);
    const m = /^\/live\/([A-Za-z0-9_-]{1,100})$/.exec(streamPath || '');
    const account = m ? db.getAccountByStreamKey(m[1]) : null;
    if (!session) return;
    if (!account) return session.reject();
    // One OBS session per account — a second encoder with the same key is turned away.
    for (const s of obsSessions.values()) if (s.accountId === account.id) return session.reject();
    obsSessions.set(id, { accountId: account.id, ffmpeg: null, readyPoll: null });
  });

  ev.on('postPublish', (id, streamPath) => {
    const s = obsSessions.get(id);
    if (!s) return;
    const dir = path.join(HLS_ROOT, s.accountId);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const { spawn } = require('child_process');
    // 🔴 Stream replay: the same ffmpeg also records the whole stream (fragmented MP4, so the file
    // stays playable even if ffmpeg is killed) unless the streamer turned replays off or the disk
    // is nearly full. saveStreamReplay() turns it into a Scorpture video once the stream ends.
    const keyInfo = db.getScorptureStreamKey(s.accountId);
    const replayFile = keyInfo && keyInfo.saveReplays && hasDiskRoomForReplay()
      ? path.join(__dirname, 'public/uploads', `stream-replay-${crypto.randomUUID()}.mp4`)
      : null;
    s.replayFile = replayFile;
    s.recordStartedAt = Date.now();
    const recordArgs = replayFile
      ? ['-map', '0', '-c', 'copy', '-t', String(REPLAY_MAX_SECONDS), '-f', 'mp4', '-movflags', '+frag_keyframe+empty_moov+default_base_moof', replayFile]
      : [];
    s.ffmpeg = spawn('ffmpeg', [
      '-loglevel', 'error', '-i', `rtmp://127.0.0.1:${RTMP_PORT}${streamPath}`,
      '-map', '0', '-c', 'copy', '-f', 'hls', '-hls_time', '2', '-hls_list_size', '6',
      '-hls_flags', 'delete_segments+independent_segments',
      '-hls_segment_filename', path.join(dir, 'seg%d.ts'), path.join(dir, 'index.m3u8'),
      ...recordArgs,
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    s.ffmpeg.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
    s.ffmpeg.on('error', (err) => reportError('server', { message: 'obs ffmpeg spawn failed: ' + err.message }, {}));
    s.ffmpeg.on('exit', (code) => {
      if (code && obsSessions.has(id)) reportError('server', { message: `obs ffmpeg exited ${code}: ${stderr}` }, {});
      // ffmpeg dying means nobody can watch any more — drop the encoder too so OBS shows it.
      if (obsSessions.has(id)) {
        const session = rtmpContext.sessions.get(id);
        if (session) session.reject();
        stopObsSession(id);
      }
    });
    // Only announce the stream as live once the first playlist actually exists, so viewers
    // (and the went-live push) never land on a player with nothing to load yet.
    const started = Date.now();
    s.readyPoll = setInterval(() => {
      if (!obsSessions.has(id)) return clearInterval(s.readyPoll);
      if (!fs.existsSync(path.join(dir, 'index.m3u8'))) {
        if (Date.now() - started > 30000) clearInterval(s.readyPoll);
        return;
      }
      clearInterval(s.readyPoll);
      const account = db.getAccountById(s.accountId);
      if (!account) return;
      if (liveStreams.has(s.accountId)) endScorptureLive(s.accountId);
      const title = db.getScorptureStreamKey(s.accountId).title || `${account.username}'s stream`;
      liveStreams.set(s.accountId, {
        ws: null, obs: true, obsSessionId: id, username: account.username, title,
        startedAt: Date.now(), viewers: new Map(), viewerIps: new Map(),
      });
      notifyScorptureSubscribers(s.accountId, { title: `${account.username} is live`, body: title });
    }, 500);
  });

  ev.on('donePublish', (id) => stopObsSession(id));

  // Only ffmpeg on this machine may pull the raw RTMP feed back out — viewers watch via HLS.
  ev.on('prePlay', (id) => {
    const session = rtmpContext.sessions.get(id);
    if (session && !/^(::ffff:)?127\.0\.0\.1$|^::1$/.test(session.ip || '')) session.reject();
  });

  const rtmpServer = new NodeRtmpServer({ rtmp: { port: RTMP_PORT, chunk_size: 60000, gop_cache: true, ping: 30, ping_timeout: 60 } });
  rtmpServer.tcpServer.on('error', (err) => console.log(`OBS RTMP server on port ${RTMP_PORT} failed: ${err.message}`));
  rtmpServer.run();
}

// ---- Communities ----

const MAX_COMMUNITIES_PER_ACCOUNT = 10;

// Creating things (communities, posts) shares the strict per-IP media gate; cheap toggles like
// join/leave/like get their own looser per-account gate so clicking through a feed of likes
// doesn't trip the 8-per-6s limit meant for content creation.
const communityToggleLimits = new Map();
function isCommunityToggleRateLimited(accountId) {
  const now = Date.now();
  const timestamps = (communityToggleLimits.get(accountId) || []).filter((t) => now - t < 10000);
  timestamps.push(now);
  communityToggleLimits.set(accountId, timestamps);
  if (communityToggleLimits.size > 10000) communityToggleLimits.clear();
  return timestamps.length > 30;
}

function communityActionPreamble(req, res, { toggle = false } = {}) {
  const account = getAccountFromReq(req);
  if (!account) { res.status(401).json({ error: 'Sign in to do that' }); return null; }
  const limited = toggle ? isCommunityToggleRateLimited(account.id) : isPostMediaRateLimited(req);
  if (limited) { res.status(429).json({ error: 'Too many requests too quickly' }); return null; }
  return account;
}

function cleanIcon(raw) {
  const icon = String(raw || '').trim();
  if (icon.startsWith('/uploads/')) return icon.slice(0, 200);
  return [...icon].slice(0, 2).join('') || '🏘️';
}

app.get('/api/communities', (req, res) => {
  const account = getAccountFromReq(req);
  const query = String(req.query.q || '').slice(0, 50).trim();
  res.json({
    communities: db.listCommunities({
      viewerId: account ? account.id : null,
      query,
      mine: req.query.mine === '1' && !!account,
      sort: req.query.sort === 'new' ? 'new' : 'popular',
    }),
  });
});

app.post('/api/communities', (req, res) => {
  const account = communityActionPreamble(req, res);
  if (!account) return;
  const name = String(req.body.name || '').trim().replace(/\s+/g, ' ');
  if (!/^[\p{L}\p{N} _'!&.-]{3,40}$/u.test(name)) return res.status(400).json({ error: 'Name must be 3–40 letters, numbers or spaces' });
  if (db.getCommunityByName(name)) return res.status(409).json({ error: 'A community with that name already exists' });
  if (db.countCommunitiesOwnedBy(account.id) >= MAX_COMMUNITIES_PER_ACCOUNT) return res.status(400).json({ error: `You can own up to ${MAX_COMMUNITIES_PER_ACCOUNT} communities` });
  const id = crypto.randomUUID();
  const icon = cleanIcon(req.body.icon);
  if (icon.startsWith('/uploads/')) claimUpload(icon);
  db.createCommunity({ id, name, description: String(req.body.description || '').slice(0, 1000).trim(), icon, ownerId: account.id });
  res.json({ community: db.getCommunity(id, account.id) });
});

app.get('/api/communities/:id', (req, res) => {
  const account = getAccountFromReq(req);
  const community = db.getCommunity(req.params.id, account ? account.id : null);
  if (!community) return res.status(404).json({ error: 'That community no longer exists' });
  res.json({ community, members: db.getCommunityMembers(req.params.id) });
});

app.put('/api/communities/:id', (req, res) => {
  const account = communityActionPreamble(req, res, { toggle: true });
  if (!account) return;
  const community = db.getCommunity(req.params.id, account.id);
  if (!community) return res.status(404).json({ error: 'That community no longer exists' });
  if (!community.isOwner) return res.status(403).json({ error: 'Only the owner can edit this community' });
  const icon = req.body.icon !== undefined ? cleanIcon(req.body.icon) : community.icon;
  const bannerUrl = typeof req.body.bannerUrl === 'string' && req.body.bannerUrl.startsWith('/uploads/') ? req.body.bannerUrl.slice(0, 200)
    : req.body.bannerUrl === null ? null : community.bannerUrl;
  if (icon.startsWith('/uploads/')) claimUpload(icon);
  if (bannerUrl) claimUpload(bannerUrl);
  const description = req.body.description !== undefined ? String(req.body.description).slice(0, 1000).trim() : community.description;
  db.updateCommunity(community.id, { description, icon, bannerUrl });
  res.json({ community: db.getCommunity(community.id, account.id) });
});

app.delete('/api/communities/:id', (req, res) => {
  const account = communityActionPreamble(req, res, { toggle: true });
  if (!account) return;
  const community = db.getCommunity(req.params.id, account.id);
  if (!community) return res.status(404).json({ error: 'That community no longer exists' });
  if (!community.isOwner) return res.status(403).json({ error: 'Only the owner can delete this community' });
  db.deleteCommunity(community.id);
  res.json({ ok: true });
});

app.post('/api/communities/:id/join', (req, res) => {
  const account = communityActionPreamble(req, res, { toggle: true });
  if (!account) return;
  const community = db.getCommunity(req.params.id, account.id);
  if (!community) return res.status(404).json({ error: 'That community no longer exists' });
  db.joinCommunity(community.id, account.id);
  res.json({ community: db.getCommunity(community.id, account.id) });
});

app.post('/api/communities/:id/leave', (req, res) => {
  const account = communityActionPreamble(req, res, { toggle: true });
  if (!account) return;
  const community = db.getCommunity(req.params.id, account.id);
  if (!community) return res.status(404).json({ error: 'That community no longer exists' });
  if (community.isOwner) return res.status(400).json({ error: "You own this community — delete it instead of leaving" });
  db.leaveCommunity(community.id, account.id);
  res.json({ community: db.getCommunity(community.id, account.id) });
});

// Anyone (even signed out) can read a community's posts — "see what's up" before joining.
app.get('/api/communities/:id/posts', (req, res) => {
  const account = getAccountFromReq(req);
  if (!db.getCommunity(req.params.id, null)) return res.status(404).json({ error: 'That community no longer exists' });
  const before = Number(req.query.before) || 0;
  res.json({ posts: db.getCommunityPosts(req.params.id, account ? account.id : null, before) });
});

app.post('/api/communities/:id/posts', (req, res) => {
  const account = communityActionPreamble(req, res);
  if (!account) return;
  const community = db.getCommunity(req.params.id, account.id);
  if (!community) return res.status(404).json({ error: 'That community no longer exists' });
  if (!community.joined) return res.status(403).json({ error: 'Join this community to post in it' });
  const text = String(req.body.text || '').slice(0, 2000).trim();
  const imageUrl = typeof req.body.imageUrl === 'string' && req.body.imageUrl.startsWith('/uploads/') ? req.body.imageUrl.slice(0, 200) : null;
  if (!text && !imageUrl) return res.status(400).json({ error: 'Write something or add a picture' });
  if (imageUrl) claimUpload(imageUrl);
  const id = crypto.randomUUID();
  db.insertCommunityPost({ id, communityId: community.id, authorId: account.id, text, imageUrl });
  res.json({ ok: true, id });
});

app.delete('/api/communities/:id/posts/:postId', (req, res) => {
  const account = communityActionPreamble(req, res, { toggle: true });
  if (!account) return;
  const community = db.getCommunity(req.params.id, account.id);
  const post = db.getCommunityPost(req.params.postId);
  if (!community || !post || post.community_id !== community.id) return res.status(404).json({ error: 'That post no longer exists' });
  if (post.author_id !== account.id && !community.isOwner) return res.status(403).json({ error: "You can't delete someone else's post" });
  db.deleteCommunityPost(post.id);
  res.json({ ok: true });
});

app.post('/api/communities/:id/posts/:postId/like', (req, res) => {
  const account = communityActionPreamble(req, res, { toggle: true });
  if (!account) return;
  const post = db.getCommunityPost(req.params.postId);
  if (!post || post.community_id !== req.params.id) return res.status(404).json({ error: 'That post no longer exists' });
  res.json({ liked: db.toggleCommunityPostLike(post.id, account.id) });
});

// ---- ValkMail ----

const VALKMAIL_HOURLY_MAX = 60;

app.get('/api/valkmail', (req, res) => {
  const account = getAccountFromReq(req);
  if (!account) return res.status(401).json({ error: 'Sign in to use ValkMail' });
  const folder = req.query.folder === 'sent' ? 'sent' : 'inbox';
  res.json({
    username: account.username,
    folder,
    mail: folder === 'sent' ? db.getValkmailSent(account.id) : db.getValkmailInbox(account.id),
    unread: db.countUnreadValkmail(account.id),
  });
});

app.get('/api/valkmail/unread', (req, res) => {
  const account = getAccountFromReq(req);
  res.json({ unread: account ? db.countUnreadValkmail(account.id) : 0 });
});

app.get('/api/valkmail/:id', (req, res) => {
  const account = getAccountFromReq(req);
  if (!account) return res.status(401).json({ error: 'Sign in to use ValkMail' });
  const mail = db.getValkmailFor(req.params.id, account.id);
  if (!mail) return res.status(404).json({ error: 'That mail no longer exists' });
  if (mail.isRecipient && !mail.read) db.markValkmailRead(mail.id, account.id);
  res.json({ mail: { ...mail, read: true } });
});

app.post('/api/valkmail', (req, res) => {
  const account = getAccountFromReq(req);
  if (!account) return res.status(401).json({ error: 'Sign in to use ValkMail' });
  if (isPostMediaRateLimited(req)) return res.status(429).json({ error: 'Too many requests too quickly' });
  if (db.countValkmailSentSince(account.id, Date.now() - 3600000) >= VALKMAIL_HOURLY_MAX) {
    return res.status(429).json({ error: `You can send up to ${VALKMAIL_HOURLY_MAX} mails an hour` });
  }
  const toName = String(req.body.to || '').trim().replace(/^@/, '');
  const recipient = toName ? db.getAccountByUsername(toName) : null;
  // Blocked looks the same as "no such user" so a block can't be detected by probing.
  if (!recipient || db.isBlockedBetween(account.id, recipient.id)) return res.status(404).json({ error: `No Valk account named "${toName}"` });
  const subject = String(req.body.subject || '').slice(0, 120).trim();
  const body = String(req.body.body || '').slice(0, 10000).trim();
  if (!body) return res.status(400).json({ error: 'Write a message first' });
  const id = crypto.randomUUID();
  db.insertValkmail({ id, fromId: account.id, toId: recipient.id, subject, body });
  const live = JSON.stringify({ type: 'valkmail-new', from: account.username, subject: subject || '(no subject)' });
  for (const c of accountConnections.get(recipient.id) || []) if (c.readyState === c.OPEN) c.send(live);
  sendPushToSubs(db.getPushSubscriptionsForAccount(recipient.id), {
    title: `📬 ValkMail from ${account.username}`,
    body: subject || body.slice(0, 120),
    url: '/valkmail.html',
  });
  res.json({ ok: true, id });
});

app.delete('/api/valkmail/:id', (req, res) => {
  const account = getAccountFromReq(req);
  if (!account) return res.status(401).json({ error: 'Sign in to use ValkMail' });
  db.deleteValkmailFor(req.params.id, account.id);
  res.json({ ok: true });
});

// Friend requests used to land silently — nothing told the recipient until they happened to open
// the Friends panel. Same live-tab + real-push pair as friend DMs below.
function notifyFriendRequest(fromAccount, targetAccountId) {
  const live = JSON.stringify({ type: 'friend-request', from: fromAccount.username });
  for (const c of accountConnections.get(targetAccountId) || []) if (c.readyState === c.OPEN) c.send(live);
  sendPushToSubs(db.getPushSubscriptionsForAccount(targetAccountId), {
    title: `👋 ${fromAccount.username} sent you a friend request`,
    body: 'Tap to accept or decline',
    url: '/?open=friends',
  });
}

// Friend DMs are saved (direct_messages) so each friend pair has a real chat history, and are
// delivered live to every open tab of the recipient plus unconditionally as a real push (the
// original ask was to notify them "if they are offline or online").
function sendFriendDm(fromWs, fromAccount, targetAccount, text) {
  const fromName = fromWs.profile.name;
  const message = { id: crypto.randomUUID(), fromUsername: fromAccount.username, toUsername: targetAccount.username, text, at: Date.now() };
  db.insertDirectMessage({ id: message.id, fromAccountId: fromAccount.id, toAccountId: targetAccount.id, text, at: message.at });
  const livePayload = JSON.stringify({ type: 'friend-dm', from: fromName, ...message });
  for (const c of accountConnections.get(targetAccount.id) || []) {
    if (c.readyState === c.OPEN) c.send(livePayload);
  }
  // Every one of the sender's own tabs (not just the one that sent it) shows it in an open chat.
  const sentPayload = JSON.stringify({ type: 'friend-dm-sent', toUsername: targetAccount.username, message });
  for (const c of accountConnections.get(fromAccount.id) || []) {
    if (c.readyState === c.OPEN) c.send(sentPayload);
  }
  sendPushToSubs(db.getPushSubscriptionsForAccount(targetAccount.id), {
    title: `${fromName} sent you a DM`,
    body: text,
    friendDm: true,
    fromUsername: fromAccount.username,
    url: `/?open=dm&with=${encodeURIComponent(fromAccount.username)}`,
  });
}

// Group DMs are persisted (like friend-dm above) since membership needs to survive everyone
// being offline. Delivery still reuses the same two-part pattern: live push over accountConnections
// for anyone currently connected, plus unconditional real push so offline members get notified too.
function sendGroupDm(groupId, fromAccountId, fromName, text, excludeWs) {
  const memberIds = db.getGroupDmMemberIds(groupId);
  const livePayload = JSON.stringify({ type: 'group-dm', groupId, fromAccountId, fromName, text, at: Date.now() });
  for (const accountId of memberIds) {
    // Blocking someone was a no-op inside a shared group DM (block only ever touched the
    // `friendships` table, and group-DM fan-out here never consulted it) — the blocked party
    // could keep posting and the blocker kept receiving their messages live + as real pushes,
    // completely defeating the point of blocking them. Skip delivery to a blocked pair (in
    // either direction) without touching group membership itself, so the rest of the group is
    // unaffected. Never true for accountId === fromAccountId (no self-block path exists), so
    // this doesn't interfere with the sender's own other-device sync below.
    if (db.isBlockedBetween(fromAccountId, accountId)) continue;
    const liveConnections = accountConnections.get(accountId);
    if (liveConnections) {
      for (const c of liveConnections) {
        if (c !== excludeWs && c.readyState === c.OPEN) c.send(livePayload);
      }
    }
    if (accountId === fromAccountId) continue;
    sendPushToSubs(db.getPushSubscriptionsForAccount(accountId), { title: `${fromName} (group)`, body: text, groupDm: true, groupId, url: `/?open=group&id=${encodeURIComponent(groupId)}` });
  }
}
const ROOM_CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I
const SLOW_MODE_OPTIONS = [0, 5, 10, 30, 60, 120];
const DISAPPEAR_OPTIONS = [0, 60 * 60, 24 * 60 * 60, 7 * 24 * 60 * 60];
const INVITES_MAX = 20;
const INVITE_EXPIRY_OPTIONS = [0, 60 * 60, 24 * 60 * 60, 7 * 24 * 60 * 60];
const INVITE_USE_OPTIONS = [0, 1, 5, 25, 100];
const REMINDERS_MAX = 25;
const REMINDER_MAX_MS = 30 * 24 * 60 * 60 * 1000;

// ---- Word filter. Matched words are replaced with dots before a message is saved or sent.
// The built-in list is whole words (plus common endings) so ordinary words like "class" or
// "assignment" are never caught.
const DEFAULT_FILTER_WORDS = [
  'fuck', 'fucker', 'fucking', 'fucked', 'fuckin', 'motherfucker', 'shit', 'shitty', 'bullshit',
  'bitch', 'bitches', 'asshole', 'assholes', 'bastard', 'dick', 'dickhead', 'cunt', 'pussy',
  'cock', 'whore', 'slut', 'wanker', 'twat', 'prick', 'damn', 'goddamn', 'crap', 'piss',
  'pissed', 'retard', 'retarded', 'stfu', 'wtf', 'fck', 'fuk', 'sh1t', 'b1tch', 'a55hole',
];
const filterRegexCache = new Map(); // room code -> { key, re }
function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
function roomFilterRegex(dbRoom) {
  if (!dbRoom) return null;
  let extra = [];
  try { extra = JSON.parse(dbRoom.filter_words || '[]'); } catch {}
  const words = [...(dbRoom.filter_default ? DEFAULT_FILTER_WORDS : []), ...extra].filter(Boolean);
  if (!words.length) return null;
  const key = `${dbRoom.filter_default ? 1 : 0}|${dbRoom.filter_words || ''}`;
  const cached = filterRegexCache.get(dbRoom.code);
  if (cached && cached.key === key) return cached.re;
  const re = new RegExp(`(?<![\\p{L}\\p{N}])(?:${words.map(escapeRegex).join('|')})(?![\\p{L}\\p{N}])`, 'giu');
  filterRegexCache.set(dbRoom.code, { key, re });
  return re;
}
// Public room names are always checked against the built-in list, whatever the room's own filter.
const DEFAULT_FILTER_RE = new RegExp(`(?<![\\p{L}\\p{N}])(?:${DEFAULT_FILTER_WORDS.map(escapeRegex).join('|')})(?![\\p{L}\\p{N}])`, 'iu');
function isCleanPublicName(name) {
  return !!name && !DEFAULT_FILTER_RE.test(name);
}
function applyWordFilter(dbRoom, text) {
  const re = roomFilterRegex(dbRoom);
  if (!re || !text) return text;
  // Dots, not asterisks: "****" would be read as **bold** markdown and vanish.
  return text.replace(re, (w) => '•'.repeat([...w].length));
}
const ROOM_EVENTS_MAX = 20;
const EVENT_MAX_AHEAD_MS = 366 * 24 * 60 * 60 * 1000;
const ROOM_EMOJI_MAX = 50;
const ROOM_EMOJI_MAX_BYTES = 512 * 1024;
const ROOM_EMOJI_NAME_RE = /^[a-z0-9_]{2,20}$/;
const ROOM_EMOJI_TOKEN_RE = /^:([a-z0-9_]{2,20}):$/;
const HISTORY_LIMIT = 50;
const MAX_GAME_PLAYERS = 20;
const MAX_SCORPTURE_VIEWERS = 500;
const MAX_SCORPTURE_VIEWERS_PER_IP = 8;

// Whiteboard/Pictionary points are only ever meant to be small {x, y} pixel coordinates on a
// 900x600 canvas (see BOARD_W/BOARD_H in whiteboard.js) — the existing .slice(0, 500) only
// capped the *count* of points, not their shape/size, so a client could send up to 500 points
// each an arbitrarily large string/object, broadcast verbatim to every room member and (for
// whiteboard specifically) persisted to SQLite forever. This keeps only well-formed, small,
// in-range numeric pairs.
const STROKE_COORD_MIN = -2000;
const STROKE_COORD_MAX = 2000;
function sanitizeStrokePoints(rawPoints) {
  if (!Array.isArray(rawPoints)) return [];
  const out = [];
  for (const p of rawPoints.slice(0, 500)) {
    if (!p || typeof p !== 'object') continue;
    const x = +p.x;
    const y = +p.y;
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    if (x < STROKE_COORD_MIN || x > STROKE_COORD_MAX || y < STROKE_COORD_MIN || y > STROKE_COORD_MAX) continue;
    out.push({ x, y });
  }
  return out;
}

// A poll message's `text` is JSON `{question, options}` (see the pollCreateForm handler in
// app.js) — nothing server-side ever checked it parses that way. A crafted `message` with
// mediaType:'poll' and arbitrary text (trivial via devtools/raw WS, no UI needed) reached
// renderPoll() client-side unguarded and threw, and since room history is rendered in one
// forEach with no per-item try/catch, that one bad poll permanently broke rendering of every
// message *after* it in that room's history for every future joiner.
const POLL_MAX_OPTIONS = 20;
// Rebuilds a poll's JSON from only the fields we understand: multi (pick several), endsAt
// (auto-close time, up to 31 days out). Anything else a client sends is dropped.
const POLL_MAX_DURATION_MS = 31 * 24 * 60 * 60 * 1000;
function normalizePollText(text) {
  const parsed = JSON.parse(text);
  const out = { question: parsed.question.trim().slice(0, 200), options: parsed.options.map((o) => o.trim().slice(0, 80)) };
  if (parsed.multi === true) out.multi = true;
  if (parsed.public === true) out.public = true; // voters' names are shown (the creator chose this)
  const endsAt = Number(parsed.endsAt);
  if (Number.isFinite(endsAt) && endsAt > Date.now() && endsAt <= Date.now() + POLL_MAX_DURATION_MS) out.endsAt = Math.round(endsAt);
  return JSON.stringify(out);
}

function pollIsOpen(poll) {
  return !poll.closedAt && !(poll.endsAt && Date.now() >= poll.endsAt);
}

// Aggregate counts + only this viewer's own choice(s) — never other people's names.
function pollStateFor(messageId, poll, forName) {
  const optionCount = Array.isArray(poll.options) ? poll.options.length : 0;
  if (poll.multi) {
    const votes = db.getPollMultiVotes(messageId);
    const counts = Array.from({ length: optionCount }, (_, i) => votes.filter((v) => v.optionIndex === i).length);
    const voters = new Set(votes.map((v) => v.name)).size;
    const myVotes = votes.filter((v) => v.name === forName).map((v) => v.optionIndex);
    const out = { counts, myVote: null, myVotes, voters };
    if (poll.public) out.voterNames = Array.from({ length: optionCount }, (_, i) => votes.filter((v) => v.optionIndex === i).map((v) => v.name).slice(0, 50));
    return out;
  }
  const votes = db.getPollVotes(messageId);
  const counts = Array.from({ length: optionCount }, (_, i) => votes.filter((v) => v.optionIndex === i).length);
  const mine = votes.find((v) => v.name === forName);
  const out = { counts, myVote: mine ? mine.optionIndex : null, myVotes: mine ? [mine.optionIndex] : [], voters: votes.length };
  // Only for polls whose creator ticked "show who voted" — everything else stays anonymous.
  if (poll.public) out.voterNames = Array.from({ length: optionCount }, (_, i) => votes.filter((v) => v.optionIndex === i).map((v) => v.name).slice(0, 50));
  return out;
}

function isValidPollText(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed.question !== 'string' || !parsed.question.trim()) return false;
  if (!Array.isArray(parsed.options) || parsed.options.length < 2 || parsed.options.length > POLL_MAX_OPTIONS) return false;
  return parsed.options.every((o) => typeof o === 'string' && o.trim());
}
const BC_MAX_HEALTH = 10;
const BC_ARMOR_TIERS = ['Wooden', 'Stone', 'Iron', 'Gold', 'Diamond']; // must match ARMOR_REDUCTION's keys on the client
const BC_PUNCH_RANGE = 4.5; // a little slack beyond the client's own reach check, not authoritative geometry
const BC_PUNCH_COOLDOWN_MS = 450;
const BC_REGEN_INTERVAL_MS = 4000; // +1 heart every 4s once eligible
const BC_REGEN_DAMAGE_COOLDOWN_MS = 5000; // must go this long without taking damage before regen starts
const BC_CLAIM_RADIUS = 8; // must match CLAIM_RADIUS on the client
const BC_MAX_CLAIMS_PER_PLAYER = 3;
// A claim is "owned by" a player if their stable per-browser id matches (see bc-join) — falls
// back to comparing display name for claims placed before that id existed (owner_id is NULL) or
// if a connection somehow has no stableId of its own, so nothing already placed loses protection.
function bcClaimOwnedBy(claim, player) {
  if (claim.ownerId) return !!player.stableId && claim.ownerId === player.stableId;
  return claim.owner === player.name;
}
// Found by a blueprint/claim-ownership audit: claim.ownerId (the raw client-supplied stableId
// used for the check above) used to be broadcast verbatim to every room member — trivially
// readable off the wire, then replayable in a forged bc-join's own playerId to impersonate the
// victim's ownership and grief inside their claim. Nothing server-side actually needs another
// player's real stableId; each recipient only ever needs to know "is this claim mine," computed
// here per-recipient instead of leaking the identity value itself. owner (display name) is still
// sent — already public within the room the same way any other player name is.
function bcClaimForClient(claim, player) {
  return { x: claim.x, z: claim.z, radius: claim.radius, owner: claim.owner, isMine: bcClaimOwnedBy(claim, player) };
}
// Sanity bound on a block-change's type index — BLOCK_TYPES (public/buildcraft.js) is currently
// ~180 entries; comfortably above that with room to grow, bump if that catalog ever exceeds it.
// Without this, a client sending an out-of-range type (e.g. via raw WebSocket, no UI needed)
// crashes every other client's materialFor() lookup and — worse — gets persisted to overrides,
// so anyone who joins that room afterward hits the same crash forever.
const BC_MAX_BLOCK_TYPE = 300;
// Sanity bound on player position coordinates — not real anti-cheat (this game already trusts
// client-reported position by design, see comments elsewhere), just enough to stop a client from
// broadcasting coordinates so large they break other players' rendering/camera math.
const BC_MAX_COORD = 10000;
// Found by an unbounded-memory-growth audit: unlike whiteboard strokes (capped at 3000, oldest
// evicted — see room.wb.strokes below) or Pictionary strokes (same 3000 cap), Build Craft's
// per-cell block overrides had NO cap at all. bc-block is only gated by isStrokeRateLimited
// (20msg/sec) and each message can carry up to 2000 distinct cell changes, so one sustained
// client could grow room.bc.overrides (and the bc_overrides table in lockstep) into hundreds of
// MB-GB well within an hour — a single-threaded-process-wide DoS, not just that client's own
// session, and bc-init resends the ENTIRE overrides map to every new joiner so join latency/
// payload size scale with it too. 50000 is generous headroom for real creative building (a very
// large legitimate structure) while still being a hard ceiling; oldest-changed cells are evicted
// first once over it, the same "bounded history, not a gameplay guarantee" tradeoff already
// accepted for whiteboard/Pictionary strokes and room pins.
// Overridable so the regression suite can verify the eviction actually happens without needing
// to send tens of thousands of real cell changes; unset in production, no effect there.
const BC_MAX_OVERRIDES = Number(process.env.BC_MAX_OVERRIDES ?? 50000);
// Same audit: bc-claim had no room-wide cap at all — the only limit (BC_MAX_CLAIMS_PER_PLAYER)
// is keyed on a client-supplied, unverified stableId (see bc-join), so cycling WS connections
// with a fresh stableId each time resets that count to zero, letting claims grow without bound.
// isClaimedByOther (bc-block's per-change ownership check) does an O(claims) linear scan, so an
// inflated claims list also makes every player's ordinary block editing progressively slower —
// this caps the cost of that scan too, not just memory.
// Overridable for the same reason as BC_MAX_OVERRIDES above — a real test would otherwise need to
// send thousands of individual bc-claim messages (also individually flood-gated) to prove eviction.
const BC_MAX_ROOM_CLAIMS = Number(process.env.BC_MAX_ROOM_CLAIMS ?? 2000);
// ---- Web Swing PvP (web strikes) — small integer health scale, same convention as
// BC_MAX_HEALTH, since a strike (like a punch) is always worth exactly 1 point.
const SW_MAX_HEALTH = 3;
const SW_STRIKE_COOLDOWN_MS = 700;
// Positions here are broadcast at ~10/sec (see sendPosBroadcast's 100ms throttle) while players
// can move at up to MAX_SPEED=55 units/sec — up to ~5.5 units of staleness between updates on
// top of normal network latency, so this needs more slack than BC_PUNCH_RANGE's tight building-
// scale check. Loose sanity check, not authoritative geometry, same as everywhere else position
// is trust-the-client in this app.
const SW_STRIKE_RANGE = 30;
const SW_KILL_SCORE_BONUS = 20;
// Brief invulnerability after death/respawn. Fixes two related races found on independent review:
// (1) a freshly-respawned player's x/y/z aren't reset server-side (spawnPlatform is deterministic
// client-side, so the server has no coordinate to reset to) — they hold the death-location
// coordinates until their next ~100ms-throttled sw-pos update, so a second nearby attacker could
// land a "hit" using stale position data in that window; (2) two attackers' sw-strike messages
// landing back-to-back on a 1-health target both connect — the first kills (health resets to
// max), the second then lands a real hit on the "freshly alive" player, producing a spurious
// post-death damage flash/hurt sound right after the elimination toast. Both close once any
// strike attempt against a just-died target is rejected outright for a short window.
const SW_RESPAWN_GRACE_MS = 500;
// ---- Firefight — round-based 1v1 duel shooter (Rivals/tactical-shooter-inspired), on foot only,
// no vehicles. Exactly two active duelists (slotA/slotB) at a time; anyone else who joins queues
// as a spectator until a slot opens. Health/damage use a plain 0-150 scale (not the small-int
// convention SW/BC combat above use) since weapons deal varied, granular damage rather than
// always exactly 1 point. Same "trust the client's reported position, server just validates
// cooldown/range/alive-state before applying damage" model as bc-punch/sw-strike — not real
// anti-cheat, a loose sanity check.
const FG_MAX_HEALTH = 150;
// unlockKills is a career total (see fg_stats/bumpFgKills in db.js — a running count, unlike the
// generic leaderboard table's best-score-ever semantics), not a per-match one — earned kills carry
// over between matches and reconnects, same as a real shooter's weapon-unlock progression. Every
// weapon in the current fixed starting loadout is unlockKills:0 (all four are just always
// carried), but the field/enforcement stays live rather than being ripped out — it's exactly what
// a future locked/earnable weapon (from the larger backlog this loadout was deliberately scoped
// down from) would plug into without protocol changes.
const FG_WEAPONS = {
  pistol: { damage: 20, cooldownMs: 220, range: 45, unlockKills: 0 },
  assault_rifle: { damage: 18, cooldownMs: 110, range: 55, unlockKills: 0 },
  // Melee: no bullet, just a very short range — the existing distance-only hit check (no real
  // raycast/occlusion server-side, see fg-shoot below) already means "close enough" is the entire
  // requirement, so melee needed no new server logic at all, just a small range value.
  fists: { damage: 25, cooldownMs: 500, range: 2.4, unlockKills: 0, melee: true },
  // Thrown: resolves instantly server-side exactly like every other weapon here (same "trust the
  // client's aim, check range/cooldown" model) — the lobbed-arc flight and delayed explosion are
  // purely a client-side cosmetic layered on top, not an actual travel-time projectile. Its longer
  // cooldown and higher damage-per-hit are the actual balance lever, not flight time.
  grenade: { damage: 65, cooldownMs: 3200, range: 20, unlockKills: 0, thrown: true },
};
const FG_DEFAULT_WEAPON = 'assault_rifle';
function fgUnlockedWeapons(totalKills) {
  return Object.keys(FG_WEAPONS).filter((key) => totalKills >= FG_WEAPONS[key].unlockKills);
}
// Overridable via env, same pattern as several other constants in this file — lets the regression
// suite exercise a full round/intermission/match cycle in milliseconds instead of real minutes.
// Unset in production, no effect there.
const FG_ROUND_MS = Number(process.env.FG_ROUND_MS ?? 90 * 1000);
const FG_INTERMISSION_MS = Number(process.env.FG_INTERMISSION_MS ?? 6 * 1000);
const FG_ROUNDS_TO_WIN = Number(process.env.FG_ROUNDS_TO_WIN ?? 4);
// Same reasoning as SW_RESPAWN_GRACE_MS — a freshly-respawned/round-reset player's position isn't
// updated server-side until their next ~100ms-throttled fg-pos, so without this a shot fired in
// that window could land using stale position data against someone who should be safe.
// `?? ` (not `||`) — a real test wants to override this down to a genuine 0, and 0 is falsy, so
// `Number(...) || 500` would have silently ignored that override and kept the 500ms default.
const FG_RESPAWN_GRACE_MS = Number(process.env.FG_RESPAWN_GRACE_MS ?? 500);
// ---- Block Battle online lobby — unlike Firefight's fixed 2-slot duelist system, this is an
// open lobby (however many players, no spectator queue) where any two players can peer-to-peer
// challenge each other into a private 1v1; several pairs can be dueling simultaneously in the
// same lobby. One shared authoritative weapon profile — the client's own richer single-player
// weapon ladder is cosmetic/local-only for lobby combat, which uses this one profile for
// everyone so neither side's actual unlock progress affects duel fairness. Same "trust the
// client's reported position, server does a loose cooldown/range/alive-state check before
// applying damage" model as every other combat feature in this file.
const BB_MAX_HEALTH = 100;
const BB_WEAPON = { damage: 20, range: 60, cooldownMs: 150 };
// Same reasoning as FG_RESPAWN_GRACE_MS above (and SW_RESPAWN_GRACE_MS before it) — a
// freshly-started duel's position isn't updated server-side until the next ~100ms-throttled
// bb-pos, so without this a shot fired in that window could land using stale position data.
const BB_RESPAWN_GRACE_MS = Number(process.env.BB_RESPAWN_GRACE_MS ?? 500);
// Fight for Glory admin hacks panel — only these signed-in Valk usernames (compared lowercase) get
// it. The client-only hacks (no clip, fly, speed, etc.) can't be server-enforced in a game that
// already trusts reported positions, but the ones that touch OTHER players (god mode, one-hit
// kills, rapid fire, infinite range) are applied here, so they only ever work for these accounts.
// Fight for Glory admin hacks: the owner + the developer list (db.hasDevPowers).
const BB_SERVER_HACKS = ['god', 'onehit', 'rapid', 'infrange'];
function isBbHackAdmin(account) {
  return !!(account && db.hasDevPowers(account.username));
}
function bbHasHacks(p) {
  return !!(p && p.hacks && BB_SERVER_HACKS.some((k) => p.hacks[k]));
}
function bbShotDamage(me, target) {
  // God Mode blocks everyone's shots except the owner's (supdid67) — their hacks go straight through it.
  if (target.hacks && target.hacks.god && !me.owner) return 0;
  if (me.hacks && me.hacks.onehit) return target.health;
  return BB_WEAPON.damage;
}

// ---- Block Battle NvN match stations ----
// Four fixed "match pad" stations along the office's open center aisle (see buildOffice() in
// blockbattle.js — cubicles sit at x = -9/-6/-3/3/6/9), each aligned with one of those cubicle
// columns so a station visually reads as "belonging" to that desk; plates themselves sit in the
// open aisle in front of it (z near 0), never on the cubicle's own solid furniture. Client's own
// BB_STATIONS mirrors this exactly for rendering — keep both in sync if this ever changes.
const BB_STATIONS = [
  { id: 'st1', n: 1, x: -9 },
  { id: 'st2', n: 2, x: -3 },
  { id: 'st3', n: 3, x: 3 },
  { id: 'st4', n: 4, x: 9 },
];
const BB_STATIONS_BY_ID = Object.fromEntries(BB_STATIONS.map((s) => [s.id, s]));

// Mirrors blockbattle.js's own bbPlatePositions() exactly (BB_PLATE_GAP/BB_PLATE_ROW_Z there) —
// needed here so bb-plate-enter can check a claim against where that exact plate actually sits,
// not just trust the client's self-reported slot.
const BB_PLATE_GAP = 0.9;
const BB_PLATE_ROW_Z = 1.15;
// Found by the Fight for Glory client-correctness audit: bb-plate-enter had no position check at
// all, unlike bb-shoot (which range-checks damage against the player's own tracked x/y/z) — a
// client could queue into (and force-fill/force-start) any station from anywhere on the map, or
// while genuinely elsewhere, without ever walking there. Generous vs. the client's own 0.4 "on-
// plate" detection radius on purpose: this is anti-cheat, not gameplay feel — it only needs to
// reject someone who obviously isn't near the station, not reproduce exact client-side snapping.
const BB_PLATE_ENTER_MAX_DIST = 3;
function bbPlatePosition(stationId, side, slot) {
  const station = BB_STATIONS_BY_ID[stationId];
  if (!station) return null;
  const rowZ = side === 'a' ? -BB_PLATE_ROW_Z : BB_PLATE_ROW_Z;
  const start = -(station.n - 1) / 2;
  return { x: station.x + (start + slot) * BB_PLATE_GAP, z: rowZ };
}

function bbInitStations() {
  const stations = {};
  for (const s of BB_STATIONS) {
    stations[s.id] = { n: s.n, queue: { a: new Array(s.n).fill(null), b: new Array(s.n).fill(null) }, matchId: null };
  }
  return stations;
}

// ---- Block Battle map voting ----
// Every 1v1 duel and NvN station match opens with a short map vote among just its own
// participants (not the whole lobby) before any fighting starts; once it resolves, the WHOLE
// lobby's shared space switches to the winning map (bb-lobby-map-changed) — everyone free-roaming
// sees the world change, not just the match's own players, since there's only ever one shared
// space (no separate teleport-to-an-arena instance, matching every other duel/match design in this
// file). Only the id list lives here for validating a vote against a real fixed set — the actual
// visual kits are entirely client-side (blockbattle.js's BB_MAPS/BB_MAP_KITS); the server never
// needs to know what a map looks like, only that it's real.
const BB_MAP_IDS = [
  'office', 'office_night', 'office_alert', 'office_gold', 'office_neon', 'office_dawn', 'office_jungle', 'office_server', 'office_panic', 'office_blackout', 'office_startup', 'office_legal', 'office_newsroom', 'office_gallery', 'office_callcenter', 'office_studio', 'office_mailroom', 'office_missioncontrol', 'office_dentist', 'office_aquarium', 'office_radio', 'office_photostudio', 'office_weather', 'office_boardroom', 'office_insurance', 'office_nursery', 'office_escaperoom', 'office_tradingfloor', 'office_podcast', 'office_lab', 'office_pharmacy', 'office_travel', 'office_bank', 'office_realestate',
  'warehouse_day', 'warehouse_dusk', 'warehouse_flood', 'warehouse_frost', 'warehouse_night', 'warehouse_toxic', 'warehouse_industrial', 'warehouse_steel', 'warehouse_harvest', 'warehouse_scrapyard', 'warehouse_auction', 'warehouse_container', 'warehouse_wine', 'warehouse_print', 'warehouse_brewery', 'warehouse_furniture', 'warehouse_distillery', 'warehouse_coldchain', 'warehouse_fireworks', 'warehouse_textile', 'warehouse_piano', 'warehouse_candle', 'warehouse_bakery', 'warehouse_ammodepot', 'warehouse_papermill', 'warehouse_chemplant', 'warehouse_tires', 'warehouse_cannery', 'warehouse_icecream', 'warehouse_mattress', 'warehouse_spice', 'warehouse_soap', 'warehouse_leather', 'warehouse_cotton', 'warehouse_glassworks',
  'rooftop_day', 'rooftop_sunset', 'rooftop_night', 'rooftop_storm', 'rooftop_dawn', 'rooftop_snow', 'rooftop_helipad', 'rooftop_penthouse', 'rooftop_observatory', 'rooftop_greenhouse', 'rooftop_solar', 'rooftop_antenna', 'rooftop_pool', 'rooftop_bar', 'rooftop_farm', 'rooftop_zen', 'rooftop_cinema', 'rooftop_chapel', 'rooftop_vineyard', 'rooftop_beehive', 'rooftop_icebar', 'rooftop_playground', 'rooftop_maze', 'rooftop_dronepad', 'rooftop_tennis', 'rooftop_herbgarden', 'rooftop_firepit', 'rooftop_stargazing', 'rooftop_solarium', 'rooftop_billboard', 'rooftop_windmill', 'rooftop_helipad2', 'rooftop_skybridge', 'rooftop_speakeasy',
  'garage_a', 'garage_b', 'garage_c', 'garage_d', 'garage_neon', 'garage_gold', 'garage_underground', 'garage_racetrack', 'garage_chopshop', 'garage_drift', 'garage_ev', 'garage_derby', 'garage_moto', 'garage_bikemsg', 'garage_tuner', 'garage_limo', 'garage_taxi', 'garage_foodtruck', 'garage_armored', 'garage_rv', 'garage_gokart', 'garage_monstertruck', 'garage_hearse', 'garage_crusher', 'garage_snowplow', 'garage_carmuseum', 'garage_ambulance', 'garage_drivingschool', 'garage_towyard', 'garage_schoolbus', 'garage_carwash', 'garage_junkyard', 'garage_valet2', 'garage_dragstrip', 'garage_bikeshop',
  'plaza_day', 'plaza_rain', 'plaza_dusk', 'plaza_market', 'plaza_snow', 'plaza_autumn', 'plaza_festival', 'plaza_zen', 'plaza_carnival', 'plaza_night_market', 'plaza_icerink', 'plaza_botanical', 'plaza_skatepark', 'plaza_farmersmarket', 'plaza_chess', 'plaza_fountain', 'plaza_amphitheater', 'plaza_cherryblossom', 'plaza_streetart', 'plaza_lantern', 'plaza_wedding', 'plaza_fairground', 'plaza_clocktower', 'plaza_reflectingpool', 'plaza_warmemorial', 'plaza_splashpad', 'plaza_duckpond', 'plaza_sundial', 'plaza_rosegarden', 'plaza_kite', 'plaza_topiary', 'plaza_bandstand', 'plaza_hedgemaze', 'plaza_lighthouse',
  'gym_basketball', 'gym_volleyball', 'gym_boxing', 'gym_championship', 'gym_wrestling', 'gym_beach', 'gym_neon', 'gym_dojo', 'gym_fencing', 'gym_midnight', 'gym_trampoline', 'gym_yoga', 'gym_climbing', 'gym_mma', 'gym_rollerdisco', 'gym_cheersquad', 'gym_curling', 'gym_bowling', 'gym_pingpong', 'gym_basement', 'gym_sumo', 'gym_archery', 'gym_track', 'gym_badminton', 'gym_squash', 'gym_weightlifting', 'gym_reformer', 'gym_handball', 'gym_divingpool', 'gym_gymnastics', 'gym_darts', 'gym_dance', 'gym_karate', 'gym_lacrosse',
];
// Cosmetic-only, same validate-a-fixed-set purpose as BB_MAP_IDS above — keep in sync with
// blockbattle.js's own BB_SKINS list. The server never needs to know what a skin looks like
// (that's client-side THREE.js material colors), only that a claimed id is a real one before it
// gets forwarded on to every other player in the lobby.
//
// Found by the Fight for Glory maps/audio/polish audit: this list was never updated when the 400
// numbered Avatars (av1..av400, see blockbattle.js's own BB_AVATARS) were added — bb-join's own
// validation (`BB_SKIN_IDS.includes(...) ? ... : 'default'`) silently downgraded every equipped
// avatar to the plain default skin the instant it left this client and reached anyone else, even
// though the avatar shop's own subtitle explicitly promises "seen by other players in Online
// Play's free-roam lobby and duels." The player equipping one saw it fine on their own screen
// (the local third-person model reads equippedSkin straight from localStorage, never touching
// this validation), which is exactly the kind of gap that's invisible without checking a SECOND
// client's view of the same connection.
const BB_SKIN_IDS = [
  'default', 'khaki', 'sand', 'forest', 'rust', 'coral', 'ember', 'arctic', 'crimson', 'garnet', 'copper', 'toxic', 'shadow', 'teal', 'jade', 'indigo', 'violet', 'neon', 'plague', 'sunset', 'amber', 'royal', 'blaze', 'storm', 'solar', 'magma', 'gold', 'lagoon', 'platinum', 'steel', 'chrome', 'blood', 'ocean', 'onyx', 'inferno', 'slate', 'abyss', 'obsidian', 'aurora', 'opal', 'glacier', 'prestige', 'frostbite', 'void', 'nebula', 'ivory', 'cosmic', 'radiant', 'eclipse', 'phantom', 'starlight', 'quantum',
  ...Array.from({ length: 400 }, (_, i) => `av${i + 1}`),
  'exclusive_supdid67', // see bb-join below — a single account-locked look, not choosable by anyone else
];
const BB_MATCH_VOTE_MS = Number(process.env.BB_MATCH_VOTE_MS ?? 10000);
// First side to win this many rounds takes the match — same "kill ends the round, respawn,
// continue" shape as Firefight's FG_ROUNDS_TO_WIN, just without a round time limit (BB combat has
// never had one; a round here only ends on an elimination).
const BB_ROUNDS_TO_WIN = Number(process.env.BB_ROUNDS_TO_WIN ?? 5);

function bbMapTally(votesMap) {
  const tally = {};
  for (const mapId of votesMap.values()) tally[mapId] = (tally[mapId] || 0) + 1;
  return tally;
}

// Deliberately a fixed-duration window rather than "finalize early once everyone's voted" —
// tracking that against players joining/leaving mid-vote is real extra state for a marginal UX
// win; a flat timer is simpler and can't drift out of sync with itself. Falls back to a uniformly
// random map if literally nobody voted, so a match/duel can never get stuck map-less forever.
function bbPickMap(votesMap) {
  const tally = bbMapTally(votesMap);
  let winners = [];
  let best = 0;
  for (const mapId of BB_MAP_IDS) {
    const count = tally[mapId] || 0;
    if (count > best) { best = count; winners = [mapId]; }
    else if (count === best && count > 0) winners.push(mapId);
  }
  return winners.length ? winners[Math.floor(Math.random() * winners.length)] : BB_MAP_IDS[Math.floor(Math.random() * BB_MAP_IDS.length)];
}

// The vote-closes half of bb-challenge-response's accept branch — resets both duelists' health,
// sends bb-duel-started (round 1, now carrying the decided map), and tells the whole lobby (not
// just these two) to switch to it, same "one shared space" reasoning as finalizeBbMatchVote.
function finalizeBbDuelVote(code, duelId) {
  const room = rooms.get(code);
  const bb = room && room.bb;
  const duel = bb && bb.duels.get(duelId);
  if (!duel || duel.phase !== 'voting') return;
  const mapId = bbPickMap(duel.mapVotes);
  duel.phase = 'active';
  duel.mapVotes.clear();
  duel.voteTimer = null;
  bb.currentMapId = mapId;
  const aP = bb.players.get(duel.aWs), bP = bb.players.get(duel.bWs);
  // One side vanished mid-vote — leaveBb's own duel-cleanup already ended this duel and deleted
  // this bb.duels entry for the departure itself; nothing left to finalize.
  if (!aP || !bP) return;
  const now = Date.now();
  aP.health = BB_MAX_HEALTH; aP.respawnedAt = now;
  bP.health = BB_MAX_HEALTH; bP.respawnedAt = now;
  send(duel.aWs, { type: 'bb-duel-started', opponentId: bP.id, opponentName: bP.name, roundsWon: 0, roundsLost: 0, mapId });
  send(duel.bWs, { type: 'bb-duel-started', opponentId: aP.id, opponentName: aP.name, roundsWon: 0, roundsLost: 0, mapId });
  broadcastBb(code, { type: 'bb-lobby-map-changed', mapId });
}

// What every client needs to render one station's plates: which slots are filled (by name, so a
// label can be drawn without a second id lookup) and whether it's mid-match (locked — plates stay
// reserved for that match's own participants until it ends, so a second group can't pile onto the
// same physical spot while a match is still being fought there).
function bbStationSnapshot(bb, stationId) {
  const station = bb.stations[stationId];
  const nameOf = (ws) => { const p = ws && bb.players.get(ws); return p ? p.name : null; };
  return { stationId, a: station.queue.a.map(nameOf), b: station.queue.b.map(nameOf), inProgress: !!station.matchId };
}

function broadcastBbStation(code, stationId) {
  const room = rooms.get(code);
  const bb = room && room.bb;
  if (!bb) return;
  broadcastBb(code, { type: 'bb-station-update', ...bbStationSnapshot(bb, stationId) });
}

// Clears whichever plate slot (if any) `ws` currently occupies — called both by an explicit
// bb-plate-leave and by leaveBb() on disconnect, so a player who vanishes mid-queue doesn't leave
// a phantom slot nobody else can ever fill.
function bbClearPlate(bb, code, ws) {
  const p = bb.players.get(ws);
  if (!p || !p.plateStation) return;
  const stationId = p.plateStation, side = p.plateSide, slot = p.plateSlot;
  p.plateStation = null; p.plateSide = null; p.plateSlot = null;
  const station = bb.stations[stationId];
  if (station && station.queue[side][slot] === ws) station.queue[side][slot] = null;
  broadcastBbStation(code, stationId);
}

// Once both sides of a station are fully staffed, locks the station and opens a map vote among
// just this match's own participants (mirrors bb-challenge-response's dueling/opponentId pair,
// generalized to a whole side instead of one opponent) — the queue itself is emptied so the next
// group can start staffing the instant this one ends. Combat doesn't actually start yet; see
// finalizeBbMatchVote for the part that used to happen here directly (team assignment, health
// reset, bb-match-started) before per-match voting existed.
function bbTryStartMatch(bb, code, stationId) {
  const station = bb.stations[stationId];
  if (!station || station.matchId) return;
  if (station.queue.a.some((w) => !w) || station.queue.b.some((w) => !w)) return;
  const matchId = crypto.randomUUID();
  const sideA = station.queue.a.slice();
  const sideB = station.queue.b.slice();
  station.matchId = matchId;
  station.queue = { a: new Array(station.n).fill(null), b: new Array(station.n).fill(null) };
  const voteEndsAt = Date.now() + BB_MATCH_VOTE_MS;
  const match = {
    stationId, sideA: new Set(sideA), sideB: new Set(sideB),
    roundsWonA: 0, roundsWonB: 0, phase: 'voting', mapVotes: new Map(), voteEndsAt, voteTimer: null,
  };
  bb.matches.set(matchId, match);
  // eliminated/health are reset here too (not just once voting resolves in finalizeBbMatchVote) so
  // a disconnect during the vote window — or bb-shoot's own myMatch.phase !== 'active' guard,
  // belt-and-suspenders — never has to reason about a stale value left over from whatever this
  // player was doing right before queueing up (free-roaming, or a just-finished previous match).
  for (const w of sideA) { const p = bb.players.get(w); p.plateStation = null; p.matchId = matchId; p.matchSide = 'a'; p.eliminated = false; p.health = BB_MAX_HEALTH; }
  for (const w of sideB) { const p = bb.players.get(w); p.plateStation = null; p.matchId = matchId; p.matchSide = 'b'; p.eliminated = false; p.health = BB_MAX_HEALTH; }
  match.voteTimer = setTimeout(() => finalizeBbMatchVote(code, matchId), BB_MATCH_VOTE_MS);
  broadcastToBbMatch(bb, matchId, { type: 'bb-match-map-vote', matchId, voteEndsAt, tally: {} });
  broadcastBbStation(code, stationId);
}

// The vote-closes half of what bbTryStartMatch used to do all at once: assigns rosters, resets
// health/elimination, sends bb-match-started (now carrying the decided map), and tells the whole
// lobby (not just this match's players) to switch to it — there's only one shared space, no
// separate teleport-to-an-arena instance, so a match's map really is the whole lobby's map for as
// long as that match is running.
function finalizeBbMatchVote(code, matchId) {
  const room = rooms.get(code);
  const bb = room && room.bb;
  const match = bb && bb.matches.get(matchId);
  if (!match || match.phase !== 'voting') return;
  const mapId = bbPickMap(match.mapVotes);
  match.phase = 'active';
  match.mapVotes.clear();
  match.voteTimer = null;
  bb.currentMapId = mapId;
  const rosterOf = (wsSet) => [...wsSet].map((w) => { const p = bb.players.get(w); return p ? { id: p.id, name: p.name } : null; }).filter(Boolean);
  const teamA = rosterOf(match.sideA), teamB = rosterOf(match.sideB);
  const station = bb.stations[match.stationId];
  const now = Date.now();
  for (const w of match.sideA) {
    const p = bb.players.get(w);
    if (!p) continue;
    p.eliminated = false; p.health = BB_MAX_HEALTH; p.respawnedAt = now;
    send(w, { type: 'bb-match-started', matchId, stationId: match.stationId, n: station ? station.n : teamA.length, side: 'a', teammates: teamA.filter((t) => t.id !== p.id), enemies: teamB, mapId });
  }
  for (const w of match.sideB) {
    const p = bb.players.get(w);
    if (!p) continue;
    p.eliminated = false; p.health = BB_MAX_HEALTH; p.respawnedAt = now;
    send(w, { type: 'bb-match-started', matchId, stationId: match.stationId, n: station ? station.n : teamB.length, side: 'b', teammates: teamB.filter((t) => t.id !== p.id), enemies: teamA, mapId });
  }
  broadcastBb(code, { type: 'bb-lobby-map-changed', mapId });
}

// Sends to just the participants of one match (both sides) — used for elimination/vote updates,
// which only that match's own roster/vote panels need to know about, unlike a station's occupancy
// (which the whole room can see forming) or a hit/miss (which only concerns the two people involved).
function broadcastToBbMatch(bb, matchId, data) {
  const match = bb.matches.get(matchId);
  if (!match) return;
  for (const w of new Set([...match.sideA, ...match.sideB])) {
    if (w.readyState === w.OPEN) send(w, data);
  }
}

// Fully ends a match (5th round win, both sides simultaneously wiped, or a disconnect that empties
// a side before any round was actually played) — the part bbCheckMatchEnd used to do unconditionally
// on any single elimination, before rounds existed.
function bbEndMatch(bb, code, matchId, winnerSlot) {
  const match = bb.matches.get(matchId);
  if (!match) return;
  if (match.voteTimer) clearTimeout(match.voteTimer);
  for (const w of new Set([...match.sideA, ...match.sideB])) {
    const p = bb.players.get(w);
    if (!p || p.matchId !== matchId) continue;
    const won = winnerSlot ? p.matchSide === winnerSlot : null;
    // Only a real decisive finish updates streaks — the null case here is specifically a match
    // abandoned before any round was even played (see this function's own header comment), which
    // shouldn't count as a win OR a loss for anyone.
    if (won !== null) db.bumpBbWinStreak(p.name, won);
    send(w, { type: 'bb-match-ended', matchId, won, roundsWonA: match.roundsWonA, roundsWonB: match.roundsWonB });
    p.matchId = null; p.matchSide = null; p.eliminated = false; p.health = BB_MAX_HEALTH;
  }
  bb.matches.delete(matchId);
  const station = bb.stations[match.stationId];
  if (station && station.matchId === matchId) station.matchId = null;
  broadcastBbStation(code, match.stationId);
}

// Respawns everyone still in the match (same map, same teams) to start the next round — called
// both right after a round win (bbCheckMatchEnd) and never on the match's own initial start (that
// path already resets health itself in finalizeBbMatchVote, since round 1 needs the roster/started
// message finalizeBbMatchVote sends, which this function deliberately doesn't duplicate).
function bbRestartMatchRound(bb, matchId) {
  const match = bb.matches.get(matchId);
  if (!match) return;
  const now = Date.now();
  for (const w of new Set([...match.sideA, ...match.sideB])) {
    const p = bb.players.get(w);
    if (!p || p.matchId !== matchId) continue;
    p.eliminated = false; p.health = BB_MAX_HEALTH; p.respawnedAt = now;
  }
  broadcastToBbMatch(bb, matchId, { type: 'bb-match-round-start', roundsWonA: match.roundsWonA, roundsWonB: match.roundsWonB });
}

// Ends a match the instant one side has zero remaining (non-eliminated, still-connected) members —
// covers both "shot down to 0 health" and "disconnected mid-match" through the same path, since a
// disconnected player is simply absent from bb.players by the time this runs (see leaveBb below).
// A single elimination-to-zero used to end the whole match; now it's just a round win — the match
// itself only ends once a side reaches BB_ROUNDS_TO_WIN.
function bbCheckMatchEnd(bb, code, matchId) {
  const match = bb.matches.get(matchId);
  if (!match) return;
  const aliveCount = (side) => [...side].filter((w) => { const p = bb.players.get(w); return p && p.matchId === matchId && !p.eliminated; }).length;
  const aliveA = aliveCount(match.sideA), aliveB = aliveCount(match.sideB);
  if (aliveA > 0 && aliveB > 0) return;
  // A disconnect during the pre-match map vote (phase still 'voting', nobody's actually fought
  // yet) just ends the match outright rather than crediting a round nobody played.
  if (match.phase !== 'active') {
    bbEndMatch(bb, code, matchId, aliveA === 0 && aliveB === 0 ? null : aliveA === 0 ? 'b' : 'a');
    return;
  }
  if (aliveA === 0 && aliveB === 0) { bbEndMatch(bb, code, matchId, null); return; }
  const winnerSlot = aliveA === 0 ? 'b' : 'a';
  if (winnerSlot === 'a') match.roundsWonA += 1; else match.roundsWonB += 1;
  const winnerRounds = winnerSlot === 'a' ? match.roundsWonA : match.roundsWonB;
  if (winnerRounds >= BB_ROUNDS_TO_WIN) { bbEndMatch(bb, code, matchId, winnerSlot); return; }
  broadcastToBbMatch(bb, matchId, { type: 'bb-match-round-end', winnerSlot, roundsWonA: match.roundsWonA, roundsWonB: match.roundsWonB });
  bbRestartMatchRound(bb, matchId);
}

function broadcastBb(code, data, exclude) {
  const room = rooms.get(code);
  if (!room || !room.bb) return;
  for (const [otherWs] of room.bb.players) {
    if (otherWs !== exclude && otherWs.readyState === otherWs.OPEN) send(otherWs, data);
  }
}

// Finds a lobby member by their bb id (not the raw ws) — every handler below identifies its
// target this way, since a client only ever knows opponents/challenge-targets by id.
function bbFindById(bb, id) {
  for (const [otherWs, p] of bb.players) {
    if (p.id === id) return { ws: otherWs, p };
  }
  return null;
}

// A player is unavailable to challenge or be challenged into a 1v1 while already mid-duel,
// mid-NvN-match, or queued on a plate — checked on both sides of both bb-challenge/
// bb-challenge-response.
function bbIsBusy(p) {
  return p.dueling || p.matchId || p.plateStation;
}

function leaveBb(ws) {
  const code = ws.bbRoom;
  if (!code) return;
  const room = rooms.get(code);
  const bb = room && room.bb;
  if (bb) {
    const player = bb.players.get(ws);
    if (player) {
      // Mid-duel departure ends it for the other side too — same as leaveFg resetting an
      // in-progress match when a duelist disconnects, so nobody's left dueling a ghost. Also tears
      // down the bb.duels entry itself (including a still-pending pre-duel map vote timer) —
      // without clearing that timer, it would fire later against a stale/deleted duel object.
      if (player.opponentId) {
        const opp = bbFindById(bb, player.opponentId);
        if (opp) { opp.p.dueling = false; opp.p.opponentId = null; opp.p.duelId = null; send(opp.ws, { type: 'bb-duel-ended', reason: 'opponent-left' }); }
        if (player.duelId) {
          const duel = bb.duels.get(player.duelId);
          if (duel && duel.voteTimer) clearTimeout(duel.voteTimer);
          bb.duels.delete(player.duelId);
        }
      }
      // Free a plate the instant its occupant vanishes (so nobody's queue slot is ever stuck on a
      // disconnected connection), and re-check an in-progress NvN match after removing them from
      // bb.players below — bbCheckMatchEnd counts survivors straight off that map, so a departed
      // player is automatically no longer "alive" without any extra bookkeeping here (including a
      // still-pending pre-match vote timer, cleared via bbEndMatch when that leaves a side empty).
      if (player.plateStation) bbClearPlate(bb, code, ws);
      const matchId = player.matchId;
      // A 2v2+ match survives one side losing a member (unlike a duel, which always ends outright
      // above) — if this player had already cast a vote in that match's still-open pre-fight
      // window, it would otherwise keep counting in every future tally/tie-break forever, a
      // phantom voter biasing the map choice for teammates who are still actually there.
      if (matchId) {
        const match = bb.matches.get(matchId);
        if (match && match.phase === 'voting' && match.mapVotes.delete(ws)) {
          broadcastToBbMatch(bb, matchId, { type: 'bb-match-map-vote-update', tally: bbMapTally(match.mapVotes) });
        }
      }
      bb.players.delete(ws);
      if (matchId) bbCheckMatchEnd(bb, code, matchId);
      broadcastBb(code, { type: 'bb-player-left', id: player.id });
      clearRoomActivity(code, player.name);
    }
    if (bb.players.size === 0) delete room.bb;
  }
  ws.bbRoom = null;
  ws.bbId = null;
}
// ---- Single-player arcade games (Snake, 2048) — no shared room state to speak of, just a
// per-room best-score leaderboard reusing the same generic `leaderboard` table every other
// game already uses. One handler pair covers both instead of duplicating near-identical code.
// Fight for Glory's 8 solo modes never had ANY server-side leaderboard (unlike literally every
// other minigame in this app) — each mode gets its own key since scores aren't comparable across
// modes (a Juggernaut kill count means something completely different from a Swarm kill count).
// Reuses the 'bb' activity code the online lobby already uses (see setRoomActivity(code, name,
// 'bb') at bb-join) rather than minting 8 near-identical activity codes for one game.
// bblevel/bbplaytime: two more Fight for Glory stats reported the same client-computed way as its
// 8 solo modes above (level is derived from lifetime kills, play time from active session time —
// both self-reported, same accepted tradeoff already documented for every arcade score here). Win
// streak is NOT in this map on purpose — it's server-authoritative (see bumpBbWinStreak in db.js)
// since the server already knows every duel/match outcome, so it gets its own dedicated
// bb-winstreak-leaderboard request/response instead of riding this generic protocol.
const ARCADE_LEADERBOARD_KEY = {
  snake: 'snake', '2048': 'g2048', fighterplane: 'fighterplane', stickfighter: 'stickfighter',
  bbwave: 'bbwave', bbfs: 'bbfs', bboneshot: 'bboneshot', bbheadhunter: 'bbheadhunter',
  bbjuggernaut: 'bbjuggernaut', bbberserker: 'bbberserker', bbvampire: 'bbvampire', bbswarm: 'bbswarm',
  bblevel: 'bblevel', bbplaytime: 'bbplaytime', hello: 'hello',
  'minesweeper-easy': 'mines-easy', 'minesweeper-medium': 'mines-medium', 'minesweeper-hard': 'mines-hard',
  'memory-easy': 'memory-easy', 'memory-medium': 'memory-medium', 'memory-hard': 'memory-hard',
  echo: 'echo',
  'sudoku-easy': 'sudoku-easy', 'sudoku-medium': 'sudoku-medium', 'sudoku-hard': 'sudoku-hard',
  stack: 'stack', blockdrop: 'blockdrop', bricks: 'bricks', giftcatch: 'giftcatch',
  keyacademy: 'keyacademy',
};
const ARCADE_ACTIVITY_CODE = {
  snake: 'sk', '2048': 'tf', fighterplane: 'fp', stickfighter: 'sf',
  bbwave: 'bb', bbfs: 'bb', bboneshot: 'bb', bbheadhunter: 'bb',
  bbjuggernaut: 'bb', bbberserker: 'bb', bbvampire: 'bb', bbswarm: 'bb',
  bblevel: 'bb', bbplaytime: 'bb', hello: 'he',
  'minesweeper-easy': 'mi', 'minesweeper-medium': 'mi', 'minesweeper-hard': 'mi',
  'memory-easy': 'mm', 'memory-medium': 'mm', 'memory-hard': 'mm',
  echo: 'ec',
  'sudoku-easy': 'sd', 'sudoku-medium': 'sd', 'sudoku-hard': 'sd',
  stack: 'st', blockdrop: 'bd', bricks: 'bk', giftcatch: 'gc',
  keyacademy: 'ka',
};
// arcade-submit-score is fully client-computed (flagged in review as a known, accepted, low-
// severity gap — a real fix needs server-side gameplay simulation, out of scope) but had no
// throttle at all, unlike every score/message-creation path elsewhere in this app. These two
// checks don't make cheating impossible, just cheaper to deter: a submission cooldown (matching
// the flood-gate convention everywhere else) and a minimum time since arcade-join (blocks the
// trivial "join then immediately submit 100000" case without needing real anti-cheat).
const ARCADE_SUBMIT_COOLDOWN_MS = 2000;
const ARCADE_SUBMIT_MIN_SESSION_MS = 3000;
const RATE_LIMIT_WINDOW_MS = 6000;
const RATE_LIMIT_MAX_MESSAGES = 8; // generous for real typing/conversation, tight enough to stop a flood
// Every isWsMsgRateLimited/isStrokeRateLimited flood gate in this file (there are many — chat
// messages, reactions, typing, dg-guess, create-group-dm, bc-fall-damage, scorpture-signal,
// whiteboard strokes, and more) is tracked on the `ws` connection object itself
// (ws.msgTimestamps/ws.strokeTimestamps). That's fine against a client sending too fast on one
// connection, but nothing capped how fast a client could open brand-new connections — and a fresh
// connection means a fresh object with no timestamps yet. Without this, every one of those flood
// gates was trivially bypassable by just reconnecting whenever the limit was hit, no slower than
// the WS handshake itself allows: open a connection, burst up to the limit, disconnect, repeat.
// This closes that off at the root (new-connection rate, not each gate's own per-message rate) —
// generous enough that no legitimate reconnect pattern (a network blip, a page reload, several
// tabs) comes close, since this app's client only ever holds one WS connection open per tab and
// only reconnects on an actual drop.
// Deliberately generous — this app runs behind shared NAT often enough (a household, a LAN
// party, a small office) that several genuinely distinct people can share one apparent IP and all
// reasonably reconnect around the same time (e.g. right after a server restart). Even at this
// generous a cap, a reconnect-cycling attacker goes from literally unbounded to a hard ceiling —
// a real improvement — without meaningfully risking false positives against legitimate bursts.
// Overridable via env (see below) so the regression suite can verify the mechanism with a small
// number of connections instead of needing hundreds; unset in production, no effect there.
const WS_CONNECT_LIMIT_WINDOW_MS = Number(process.env.WS_CONNECT_LIMIT_WINDOW_MS ?? 60 * 1000);
const WS_CONNECT_LIMIT_MAX = Number(process.env.WS_CONNECT_LIMIT_MAX ?? 60);
const wsConnectRateLimits = new Map();
function isWsConnectRateLimited(ip) {
  const now = Date.now();
  const timestamps = (wsConnectRateLimits.get(ip) || []).filter((t) => now - t < WS_CONNECT_LIMIT_WINDOW_MS);
  if (timestamps.length >= WS_CONNECT_LIMIT_MAX) {
    wsConnectRateLimits.set(ip, timestamps);
    return true;
  }
  timestamps.push(now);
  wsConnectRateLimits.set(ip, timestamps);
  if (wsConnectRateLimits.size > 10000) wsConnectRateLimits.clear(); // crude bound on worst-case memory
  return false;
}
// The ws.msgTimestamps flood-gate check (filter/compare/push) was copy-pasted verbatim at every
// call site that adopted it over many sessions — extracted once, same pattern isStrokeRateLimited
// below already uses for its own per-connection limiter.
function isWsMsgRateLimited(ws) {
  const now = Date.now();
  ws.msgTimestamps = (ws.msgTimestamps || []).filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  if (ws.msgTimestamps.length >= RATE_LIMIT_MAX_MESSAGES) return true;
  ws.msgTimestamps.push(now);
  return false;
}
// Whiteboard/Pictionary strokes are far more frequent than chat messages by nature (the client
// already throttles its own sends to one per STROKE_FLUSH_MS=80ms, ~12.5/sec) and each one does
// a synchronous better-sqlite3 write — unlike RATE_LIMIT_MAX_MESSAGES above, this cap only needs
// to catch a raw-WS flood well past normal drawing speed, not slow down real use.
const STROKE_LIMIT_WINDOW_MS = 2000;
const STROKE_LIMIT_MAX = 40;
function isStrokeRateLimited(ws) {
  const now = Date.now();
  ws.strokeTimestamps = (ws.strokeTimestamps || []).filter((t) => now - t < STROKE_LIMIT_WINDOW_MS);
  if (ws.strokeTimestamps.length >= STROKE_LIMIT_MAX) return true;
  ws.strokeTimestamps.push(now);
  return false;
}
const ROOM_CREATE_WINDOW_MS = 60000;
const ROOM_CREATE_MAX = 5; // one connection shouldn't need more than a handful of rooms a minute
const REPORT_WINDOW_MS = 300000;
const REPORT_MAX = 5; // real abuse reporting is rare enough that 5/5min is generous, not restrictive
const AUTH_LIMIT_WINDOW_MS = 60000;
// Overridable via env, same as WS_CONNECT_LIMIT_MAX above — the regression suite's shared test
// instance runs many distinct signups/logins across dozens of unrelated describe blocks within
// this window (they all come from one loopback IP, simulating many real, distinct users who'd
// never actually share an IP), and would otherwise start 429ing unrelated tests' setup steps once
// enough of the suite had run. Unset in production, no effect there.
const AUTH_LIMIT_MAX = Number(process.env.AUTH_LIMIT_MAX ?? 8); // signup/login call scryptSync (CPU-bound, synchronous) — cheap to flood without this
const BC_DAY_CYCLE_MS = 20 * 60 * 1000; // must match DAY_CYCLE_MS on the client
const BC_SLEEP_PHASE_TARGET = 0.27; // roughly sunrise — same constant the client uses to render it
const BC_SPAWN = { x: 0, y: 2.4, z: 0, yaw: 0 }; // feet-level spawn (matches yawObject.position.set(0,4,0) minus EYE_HEIGHT)
const REACTION_EMOJIS = ['👍', '❤️', '😂', '😮', '😢', '🎉'];
const DG_ROUND_MS = 80000;
// Curated word lists — free/no-signup, no external word-list API. Grouped into categories
// so the lobby can offer a themed round instead of always drawing from everything at once.
const DG_CATEGORIES = {
  'Animals': ['elephant', 'giraffe', 'penguin', 'octopus', 'butterfly', 'spider', 'snail', 'kangaroo', 'flamingo', 'jellyfish', 'shark', 'whale'],
  'Food & Drink': ['apple', 'banana', 'sandwich', 'pizza', 'ice cream', 'birthday cake', 'cupcake', 'donut', 'pretzel', 'popcorn', 'lollipop'],
  'Fantasy & Characters': ['dragon', 'wizard', 'robot', 'pirate', 'ninja', 'astronaut', 'dinosaur', 'unicorn', 'mermaid', 'crown', 'sword', 'shield', 'juggler', 'clown', 'magic wand', 'top hat'],
  'Nature & Weather': ['volcano', 'snowman', 'mountain', 'waterfall', 'rainbow', 'thunderstorm', 'tornado', 'igloo', 'scarecrow', 'beehive', 'cactus', 'palm tree', 'mushroom', 'acorn', 'pumpkin'],
  'Vehicles & Travel': ['rocket', 'bicycle', 'submarine', 'helicopter', 'train', 'skateboard', 'surfboard', 'tractor', 'campervan', 'hot air balloon'],
  'Everyday Objects': ['umbrella', 'backpack', 'trophy', 'clock', 'telescope', 'microscope', 'compass', 'anchor', 'scarf', 'mitten', 'sunglasses', 'toothbrush', 'ladder', 'wheelbarrow', 'lawnmower', 'chimney', 'staircase', 'flip flops'],
  'Music & Instruments': ['guitar', 'piano', 'guitar pick', 'drum set', 'saxophone', 'violin', 'accordion'],
  'Adventure & Fair': ['castle', 'campfire', 'lighthouse', 'windmill', 'campsite', 'tent', 'balloon', 'kite', 'treasure chest', 'castle wall', 'drawbridge', 'campfire smoke', 'trampoline', 'seesaw', 'swing set', 'sandcastle', 'snorkel', 'ferris wheel', 'roller coaster', 'carousel', 'circus tent'],
};
const DG_CATEGORY_NAMES = Object.keys(DG_CATEGORIES);
const DG_ALL_WORDS = DG_CATEGORY_NAMES.flatMap((name) => DG_CATEGORIES[name]);

function dgPickWord(category) {
  const list = DG_CATEGORIES[category] || DG_ALL_WORDS;
  return list[Math.floor(Math.random() * list.length)];
}

// A room absent from the in-memory Map might still exist in SQLite (server was
// restarted) — hydrate its recent history from there instead of starting empty.
function getOrCreateRoom(code) {
  let room = rooms.get(code);
  if (!room) {
    room = { history: db.getRecentMessages(code, HISTORY_LIMIT), clients: new Set() };
    closeStaleCallCards(room.history);
    rooms.set(code, room);
    db.upsertRoom(code);
  }
  return room;
}

// Remembers the last signed-in account seen under a given display name in this room, so
// ban-user/mute-user can still persist a proper account-linked (rejoin-proof) ban/mute even if
// the target already disconnected by the time the host acts — e.g. kick-then-ban in one go, or
// the target closing the tab during the client's confirm() prompt. Without this, those very
// common flows silently fall back to a name-only ban that a signed-in target can trivially evade
// by reconnecting under a new display name. Bounded (oldest evicted first) since it's just a
// best-effort recent-departures cache, not meant to be a durable identity record.
const RECENT_ACCOUNT_BY_NAME_CAP = 200;
function rememberRecentAccountForName(room, name, accountId) {
  if (!room.recentAccountsByName) room.recentAccountsByName = new Map();
  const map = room.recentAccountsByName;
  map.delete(name); // re-insert at the end so it counts as freshest for eviction purposes
  map.set(name, accountId);
  if (map.size > RECENT_ACCOUNT_BY_NAME_CAP) map.delete(map.keys().next().value);
}

function generateRoomCode() {
  let code;
  do {
    code = Array.from({ length: 5 }, () =>
      ROOM_CODE_CHARS[Math.floor(Math.random() * ROOM_CODE_CHARS.length)]
    ).join('');
  } while (rooms.has(code) || db.getRoom(code));
  return code;
}

function send(ws, data) {
  if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(data));
}

function broadcastRoom(code, data, exclude) {
  const room = rooms.get(code);
  if (!room) return;
  const payload = JSON.stringify(data);
  for (const client of room.clients) {
    if (client !== exclude && client.readyState === client.OPEN) client.send(payload);
  }
}

// Two connections that are the same person: the same signed-in account, or the same browser.
// They may share a name in one room (several valk.chat tabs open at once).
function sameOwner(a, b) {
  if (!a || !b) return false;
  if (a.accountId || b.accountId) return !!a.accountId && a.accountId === b.accountId;
  return !!a.deviceId && a.deviceId === b.deviceId;
}
// Is anyone besides `ws` still in this room under ws's name (e.g. their other tab)?
function nameStillInRoom(room, ws) {
  return !!room && [...room.clients].some((c) => c !== ws && c.profile && ws.profile && c.profile.name === ws.profile.name);
}
function roomUsers(code) {
  const room = rooms.get(code);
  if (!room) return [];
  const cohostIds = new Set(db.getRoomCohosts(code).map((c) => c.accountId));
  const dbRoomForFlags = db.getRoom(code);
  // `muted` lets the host's own client render an unmute option — unmute-user has always existed
  // server-side (and is fully tested), but the client never had any way to know who was already
  // muted (not even freshly after clicking mute-user, and definitely not after a page refresh
  // mid-session), so the mute button had no toggle-back path and hosts had no way to undo a mute
  // from the UI at all.
  // One entry per name: someone with three tabs open is still one person in the list
  // (and only "away" if every one of their tabs is).
  const byName = new Map();
  for (const c of room.clients) {
    if (!c.profile) continue;
    const had = byName.get(c.profile.name);
    if (had) { had.away = had.away && !!c.profile.away; continue; }
    byName.set(c.profile.name, {
      name: c.profile.name,
      avatarUrl: c.profile.avatarUrl,
      status: c.profile.status,
      muted: !!(room.muted && room.muted.has(c.profile.name)),
      flair: flairForWs(c),
      cohost: !!(c.accountId && cohostIds.has(c.accountId)),
      host: isRoomHost(dbRoomForFlags, c),
      away: !!c.profile.away,
    });
  }
  return [...byName.values()];
}

// ---- "Who's in a minigame right now" activity, shown as a badge in the chat menu's
// online list. Lives on the shared room object (not a socket) because a minigame opens
// its own separate WebSocket connection from the chat page — the only thing correlating
// "this chat tab" and "that game tab" for the same person is their display name. ----
function roomActivityList(room) {
  return room.activity ? [...room.activity].map(([name, a]) => ({ name, game: a.game })) : [];
}

// Poll messages don't carry their vote tally in room.history (that'd go stale the moment
// anyone votes) — attach current counts from SQLite only when actually sending history out.
//
// Found by the poll-creation-UI audit: this used to spread the raw per-voter `db.getPollVotes`
// result (every voter's real name paired with their optionIndex) straight onto the message sent
// to EVERY joining client — the poll UI only ever renders aggregate counts and the viewer's own
// vote highlighted, never anyone else's identity, so this handed every room member a full,
// plaintext name-to-vote mapping for every poll in the room's history, trivially readable via
// DevTools, with nothing in the UI ever claiming or needing that anonymity to be broken. Now
// computes an aggregate `counts` array (safe for everyone) plus `myVote` resolved specifically
// for `forName`, the one recipient this call is actually being sent to.
// Marks which history entries belong to the person receiving them (`own: true`), so a page
// reload keeps your own messages editable/deletable and on your side of the chat. Live entries
// carry a per-connection `sub` that's random on every connect, so it can't do this by itself
// after a reconnect. Same ownership rule as ownsMessage(): account if the message has one, else
// display name.
// "💬 N replies" under messages that have replies.
function attachReplyCounts(entries) {
  const counts = db.countRepliesFor(entries.filter((e) => e && e.id).map((e) => e.id));
  return entries.map((e) => (e && counts[e.id] ? { ...e, replyCount: counts[e.id] } : e));
}

function markOwnForViewer(entries, ws) {
  return entries.map((e) => {
    if (!e || e.name !== ws.profile.name || !e.id) return e;
    const row = db.getMessage(e.id);
    if (!row) return e;
    const own = row.account_id ? row.account_id === ws.accountId : true;
    return own ? { ...e, own: true } : e;
  });
}

function attachPollVotes(historyEntries, forName) {
  return historyEntries.map((e) => {
    if (e.mediaType !== 'poll') return e;
    let poll = {};
    try { poll = JSON.parse(e.text); } catch {}
    return { ...e, ...pollStateFor(e.id, poll, forName) };
  });
}

// The word filter used to skip polls entirely (their text is JSON) — so a filtered word could
// still be posted as a poll question/option. Filters the human-readable parts only.
function applyWordFilterToPoll(dbRoom, pollText) {
  const poll = JSON.parse(pollText);
  poll.question = applyWordFilter(dbRoom, poll.question);
  poll.options = poll.options.map((o) => applyWordFilter(dbRoom, o));
  return JSON.stringify(poll);
}

function setRoomActivity(code, name, game) {
  const room = rooms.get(code);
  if (!room) return;
  if (!room.activity) room.activity = new Map();
  room.activity.set(name, { game, since: Date.now() });
  broadcastRoom(code, { type: 'room-activity', activity: roomActivityList(room) });
  // Every minigame's own dedicated WebSocket (Build Craft, Geometry Wave, Web Swing, Firefight,
  // Trivia, arcade games, Hangman, chess, tic-tac-toe/Connect Four, Pictionary, whiteboard — this
  // function's every call site) never goes through the main chat page's join-room/message paths
  // that normally refresh rooms.last_active_at. A room reached only via a bookmarked/shared
  // minigame link — real, ongoing play, never a single chat message sent — would otherwise have
  // last_active_at frozen at whatever it was on the room's first touch since the last server
  // restart, and cleanupInactiveRooms' 90-day sweep (irreversible — no DB backup exists) would
  // eventually delete an actively-played room's entire world/game state out from under it.
  db.upsertRoom(code);
}

function clearRoomActivity(code, name) {
  const room = rooms.get(code);
  if (!room || !room.activity || !room.activity.has(name)) return;
  room.activity.delete(name);
  broadcastRoom(code, { type: 'room-activity', activity: roomActivityList(room) });
}

function broadcastWorldwideCount() {
  let count = 0;
  for (const client of wss.clients) {
    if (client.profile && client.readyState === client.OPEN) count++;
  }
  const payload = JSON.stringify({ type: 'worldwide', count });
  for (const client of wss.clients) {
    if (client.readyState === client.OPEN) client.send(payload);
  }
}

function leaveRoom(ws, announce = true) {
  const code = ws.room;
  if (!code) return;
  leaveVoice(ws);
  endPrivateCallsForWs(ws);
  const room = rooms.get(code);
  if (room) {
    if (ws.accountId && ws.profile) rememberRecentAccountForName(room, ws.profile.name, ws.accountId);
    room.clients.delete(ws);
    if (ws.watching) { const wid = ws.watching; ws.watching = null; broadcastWatch(code, wid); }
    if (announce) {
      if (!nameStillInRoom(room, ws)) broadcastRoom(code, { type: 'system', text: `${ws.profile.name} left the room`, at: Date.now(), presence: true });
      broadcastRoom(code, { type: 'presence', users: roomUsers(code) });
    }
  }
  ws.room = null;
}

// ---- Private 1:1 calls (separate from the room-wide voice call below — invited by name,
// not joinable by anyone else who happens to be in the room). A call only ever involves the
// exact two ws connections captured at invite time; everything after that (accept/decline/
// signaling/hangup) is routed purely by callId + ws identity, so it keeps working even if the
// callee has since switched which overlay/menu they're looking at.
const privateCalls = new Map(); // callId -> { aWs, aSub, aName, bWs, bSub, bName, status, ringTimer }
const privateCallByWs = new Map(); // ws -> callId, so lookups/cleanup don't need to scan privateCalls
// An invite with nobody home otherwise rings forever: the callee's popup plays a repeating tone
// with no client-side timeout of its own, and the caller can't start any other call in the
// meantime (blocked by the privateCallByWs check at invite time) until they notice and hit
// Cancel themselves. Auto-ending an unanswered ring after a normal phone-call-length wait avoids
// relying on either side to notice and act.
const PRIVATE_CALL_RING_TIMEOUT_MS = Number(process.env.PRIVATE_CALL_RING_TIMEOUT_MS ?? 45 * 1000);

// Tears down a call and tells whoever doesn't already know it's over — reason lets the
// recipient's client show the right copy ("declined", "cancelled", "timeout" for an unanswered
// ring, or just "ended", which also covers a hangup mid-call and a participant
// disconnecting/leaving the room entirely). byWs is the connection that performed the action
// (decline/cancel/hangup/leave/disconnect) — that side already knows locally, so only the OTHER
// side needs the push. A server-initiated end has no such actor (an unanswered ring timing out
// leaves both the caller's "ringing" screen and the callee's "incoming call" popup equally
// stale) — pass byWs as null for that case and both sides get notified.
function endPrivateCall(callId, reason, byWs) {
  const call = privateCalls.get(callId);
  if (!call) return;
  clearTimeout(call.ringTimer);
  privateCalls.delete(callId);
  privateCallByWs.delete(call.aWs);
  privateCallByWs.delete(call.bWs);
  const recipients = byWs ? [byWs === call.aWs ? call.bWs : call.aWs] : [call.aWs, call.bWs];
  for (const r of recipients) {
    if (r && r.readyState === r.OPEN) send(r, { type: 'private-call-ended', callId, reason });
  }
}

function endPrivateCallsForWs(ws) {
  const callId = privateCallByWs.get(ws);
  if (callId) endPrivateCall(callId, 'ended', ws);
}

// ---- Voice call (WebRTC signaling relay only — audio itself flows peer-to-peer) ----
// room.voice: Map<sub, { ws, name }> of who currently has the call open, per room.
function voiceRoom(code, create) {
  const room = rooms.get(code);
  if (!room) return null;
  if (!room.voice && create) room.voice = new Map();
  return room.voice || null;
}

// 📞 Call cards: starting a room voice call posts a message in the chat with a Join button.
// The card's meta is kept live (who's on the call now, everyone who joined) and marked ended
// with its duration once the last person leaves, so it stays in history as a call record.
const CALL_CARD_MAX_JOINED = 50;
function postCallCard(code, ws) {
  const room = rooms.get(code);
  if (!room) return;
  const now = Date.now();
  const entry = {
    type: 'message',
    id: crypto.randomUUID(),
    name: ws.profile.name,
    sub: ws.profile.sub,
    text: '📞 started a voice call',
    mediaUrl: null,
    mediaType: null,
    replyPreview: null,
    at: now,
    kind: 'call',
    meta: { startedAt: now, endedAt: null, people: [ws.profile.name], joined: [ws.profile.name] },
    flair: flairForWs(ws),
  };
  room.voiceMsgId = entry.id;
  room.history.push(entry);
  if (room.history.length > HISTORY_LIMIT) room.history.shift();
  db.insertMessage({ id: entry.id, roomCode: code, name: entry.name, text: entry.text, mediaUrl: null, mediaType: null, replyToId: null, at: entry.at, accountId: ws.accountId || null, kind: entry.kind, meta: entry.meta });
  db.upsertRoom(code);
  broadcastRoom(code, entry);
  pushNewMessage(code, entry);
}

function updateCallCard(code, ended) {
  const room = rooms.get(code);
  if (!room || !room.voiceMsgId) return;
  const messageId = room.voiceMsgId;
  const entry = room.history.find((m) => m.id === messageId);
  let meta = entry && entry.meta;
  if (!meta) {
    const row = db.getMessage(messageId);
    try { meta = row && row.meta ? JSON.parse(row.meta) : null; } catch { meta = null; }
  }
  if (!meta) { if (ended) delete room.voiceMsgId; return; }
  const people = room.voice ? [...new Set([...room.voice.values()].map((p) => p.name))] : [];
  meta.people = ended ? [] : people;
  for (const n of people) {
    if (!meta.joined.includes(n) && meta.joined.length < CALL_CARD_MAX_JOINED) meta.joined.push(n);
  }
  if (ended) {
    meta.endedAt = Date.now();
    delete room.voiceMsgId;
  }
  if (entry) entry.meta = meta;
  db.setMessageMeta(messageId, meta);
  broadcastRoom(code, { type: 'call-card-updated', messageId, meta });
}

// After a server restart no call is live, so any card still saying "live" is stale — close it.
function closeStaleCallCards(history) {
  for (const m of history) {
    if (m.kind === 'call' && m.meta && !m.meta.endedAt) {
      m.meta.endedAt = m.meta.startedAt || m.at;
      m.meta.people = [];
      m.meta.unknownLength = true;
      db.setMessageMeta(m.id, m.meta);
    }
  }
}

function leaveVoice(ws) {
  const code = ws.room;
  if (!code || !ws.profile) return;
  const voice = voiceRoom(code, false);
  if (!voice) return;
  // Found by ws identity, not by trusting the connection's *current* ws.profile.sub as the map
  // key — join-server can fire again on an already-open connection (signing into an account
  // mid-session, see app.js's "Covers signing into an account after the WebSocket already sent
  // its (accountless) join-server" comment) and unconditionally assigns a fresh
  // crypto.randomUUID() sub every time. If a voice-join happened under the old sub before that
  // reassignment, voice.get(ws.profile.sub) here would miss it entirely — the entry stays in the
  // map forever under a sub value this connection no longer reports, a permanent orphan that
  // still shows up as a "participant" (and a dead signaling target) to everyone who joins the
  // call afterward. Searching by the actual ws reference finds it regardless of which sub it was
  // filed under.
  // Collects every matching sub, not just the first — a voice-join sent again after a mid-call
  // ws.profile reassignment (see the comment above) adds a SECOND entry for this same ws under
  // the new sub, alongside the still-present old one; breaking after one match left that second
  // entry permanently orphaned (found by a systematic sweep for this exact bug shape).
  const staleSubs = [];
  for (const [s, e] of voice) {
    if (e.ws === ws) staleSubs.push(s);
  }
  if (!staleSubs.length) return;
  for (const sub of staleSubs) {
    voice.delete(sub);
    for (const peer of voice.values()) send(peer.ws, { type: 'voice-peer-left', sub });
  }
  if (voice.size === 0) {
    const room = rooms.get(code);
    if (room) delete room.voice;
    updateCallCard(code, true);
    broadcastRoom(code, { type: 'voice-call-ended' });
  } else {
    updateCallCard(code, false);
  }
}

// ---- Build Craft (shared world per room: a seed + a diff of every block changed since) ----
function broadcastBc(code, data, exclude) {
  const room = rooms.get(code);
  if (!room || !room.bc) return;
  const payload = JSON.stringify(data);
  for (const client of room.bc.players.keys()) {
    if (client !== exclude && client.readyState === client.OPEN) client.send(payload);
  }
}

// Health is server-authoritative (unlike position, which is trust-the-client like every other
// minigame here) so one player's client can't just decide someone else died. Used by both
// bc-punch (PvP) and bc-fall-damage (self-inflicted, byId null).
function applyBcDamage(code, targetWs, targetEntry, amount, byId) {
  // Armor is a flat "% chance to block 1 damage" rather than %-of-amount — most hits here are
  // worth exactly 1 point (a punch, a mob bite), and a fractional reduction would just round
  // back up to 1 every time. See ARMOR_REDUCTION on the client for the matching solo-mode logic.
  let dealt = amount;
  if (targetEntry.armorReduction && Math.random() < targetEntry.armorReduction) dealt = Math.max(0, dealt - 1);
  // Creative players can still be hit (health visibly drops, regen brings it back) but never
  // actually die — floor at 1 instead of 0 so the death branch below is unreachable for them.
  const minHealth = targetEntry.gameMode === 'creative' ? 1 : 0;
  targetEntry.health = Math.max(minHealth, targetEntry.health - dealt);
  targetEntry.lastDamageAt = Date.now();
  if (targetEntry.health > 0) {
    broadcastBc(code, { type: 'bc-hit', targetId: targetEntry.id, health: targetEntry.health, byId });
    return;
  }
  targetEntry.health = BC_MAX_HEALTH;
  targetEntry.x = BC_SPAWN.x;
  targetEntry.y = BC_SPAWN.y;
  targetEntry.z = BC_SPAWN.z;
  targetEntry.yaw = BC_SPAWN.yaw;
  broadcastBc(code, {
    type: 'bc-death',
    id: targetEntry.id,
    killedBy: byId,
    health: BC_MAX_HEALTH,
    respawn: BC_SPAWN,
  });
}

// Passive regen — only sent to the healed player (others don't render remote health at all),
// gated behind BC_REGEN_DAMAGE_COOLDOWN_MS so regen doesn't blunt a fight already in progress.
setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    if (!room.bc) continue;
    for (const [ws, p] of room.bc.players) {
      if (p.health <= 0 || p.health >= BC_MAX_HEALTH) continue;
      if (now - (p.lastDamageAt || 0) < BC_REGEN_DAMAGE_COOLDOWN_MS) continue;
      p.health = Math.min(BC_MAX_HEALTH, p.health + 1);
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: 'bc-heal', health: p.health }));
    }
  }
}, BC_REGEN_INTERVAL_MS);

// ---- Build Craft voice chat (WebRTC signaling relay, same shape as the chat page's voice
// system, but scoped to room.bc.voice since bc sessions run on their own WS connection with
// no ws.profile/ws.room — bcId is the peer identity here instead of profile.sub. ----
function leaveBcVoice(ws) {
  const code = ws.bcRoom;
  if (!code) return;
  const room = rooms.get(code);
  const voice = room && room.bc && room.bc.voice;
  if (!voice || !voice.has(ws.bcId)) return;
  voice.delete(ws.bcId);
  for (const p of voice.values()) send(p.ws, { type: 'bc-voice-peer-left', id: ws.bcId });
}

// Shared by bc-sleep (after adding a sleeper) and leaveBc (after a disconnect shrinks
// bc.players) — checking the consensus threshold only at bc-sleep time meant a non-sleeping
// player disconnecting while others waited never got re-evaluated: sleeping.size could already
// numerically satisfy the (now smaller) players.size with nothing left to ever re-trigger the
// check, leaving every sleeper stuck showing "waiting for everyone else" forever.
function checkBcSleepConsensus(code, bc) {
  if (!bc.sleeping || bc.sleeping.size === 0 || bc.sleeping.size < bc.players.size || bc.players.size === 0) return;
  const now = Date.now();
  const offset = bc.dayNightOffsetMs || 0;
  const phase = ((now + offset) % BC_DAY_CYCLE_MS) / BC_DAY_CYCLE_MS;
  const targetPhase = phase > 0.8 ? 1 + BC_SLEEP_PHASE_TARGET : BC_SLEEP_PHASE_TARGET;
  bc.dayNightOffsetMs = offset + (targetPhase - phase) * BC_DAY_CYCLE_MS;
  bc.sleeping.clear();
  broadcastBc(code, { type: 'bc-skip-night', offsetMs: bc.dayNightOffsetMs });
}

function leaveBc(ws) {
  const code = ws.bcRoom;
  if (!code) return;
  const room = rooms.get(code);
  if (room && room.bc) {
    leaveBcVoice(ws);
    const player = room.bc.players.get(ws);
    room.bc.players.delete(ws);
    if (room.bc.sleeping) room.bc.sleeping.delete(ws);
    checkBcSleepConsensus(code, room.bc);
    broadcastBc(code, { type: 'bc-player-left', id: ws.bcId });
    if (player) clearRoomActivity(code, player.name);
    // World overrides and claims are both persisted to SQLite (db.setBcOverrides / db.addBcClaim)
    // and rehydrated on the next bc-join (via db.getBcOverrides / db.getBcClaims), so it's safe to
    // drop this in-memory session once nobody's left playing — otherwise it (voice map and all)
    // stays resident forever, same pattern leaveTv/leaveDg already use below.
    if (room.bc.players.size === 0) delete room.bc;
  }
  ws.bcRoom = null;
}

// ---- Geometry Wave (ghost sessions per room+level, position-only, nothing persists) ----
function broadcastGw(code, level, data, exclude) {
  const room = rooms.get(code);
  const session = room && room.gw && room.gw.get(level);
  if (!session) return;
  const payload = JSON.stringify(data);
  for (const client of session.players.keys()) {
    if (client !== exclude && client.readyState === client.OPEN) client.send(payload);
  }
}

function leaveGw(ws) {
  const code = ws.gwRoom;
  const level = ws.gwLevel;
  if (!code || !level) return;
  const room = rooms.get(code);
  const session = room && room.gw && room.gw.get(level);
  if (session) {
    const player = session.players.get(ws);
    session.players.delete(ws);
    broadcastGw(code, level, { type: 'gw-player-left', id: ws.gwId });
    if (player) clearRoomActivity(code, player.name);
    // Nothing persists for Geometry Wave sessions — an empty level entry is pure dead weight,
    // same reasoning as leaveBc/leaveTv/leaveDg's cleanup just above/below.
    if (session.players.size === 0) {
      room.gw.delete(level);
      if (room.gw.size === 0) delete room.gw;
    }
  }
  ws.gwRoom = null;
  ws.gwLevel = null;
}

// ---- Web Swing (room.sw) — one shared ghost session per room, position + current rope only,
// nothing persists. The city itself is a fixed client-side seed (not server-generated), so unlike
// Build Craft there's no world state to hand out on join. ----
function broadcastSw(code, data, exclude) {
  const room = rooms.get(code);
  const session = room && room.sw;
  if (!session) return;
  const payload = JSON.stringify(data);
  for (const client of session.players.keys()) {
    if (client !== exclude && client.readyState === client.OPEN) client.send(payload);
  }
}

function leaveSw(ws) {
  const code = ws.swRoom;
  if (!code) return;
  const room = rooms.get(code);
  const session = room && room.sw;
  if (session) {
    const player = session.players.get(ws);
    session.players.delete(ws);
    broadcastSw(code, { type: 'sw-player-left', id: ws.swId });
    if (player) clearRoomActivity(code, player.name);
    // Nothing persists for Web Swing sessions — same cleanup reasoning as leaveBc/leaveGw above.
    if (room.sw.players.size === 0) delete room.sw;
  }
  ws.swRoom = null;
  ws.swId = null;
}

// ---- Firefight (room.fg) — see the FG_* constants above for the overall design. Broadcasts go
// to every connection in fg.players (both active duelists and queued spectators), same as every
// other minigame's broadcast helper in this file.
function broadcastFg(code, data, exclude) {
  const room = rooms.get(code);
  const fg = room && room.fg;
  if (!fg) return;
  const payload = JSON.stringify(data);
  for (const client of fg.players.keys()) {
    if (client !== exclude && client.readyState === client.OPEN) client.send(payload);
  }
}

function fgSlotOf(fg, ws) {
  if (fg.slotA === ws) return 'a';
  if (fg.slotB === ws) return 'b';
  return null;
}

// Resets both duelists to full health/alive and starts a fresh round clock. Called for the very
// first round of a match and again after each intermission — always re-checked against the
// current slotA/slotB (not cached), since either duelist could have left/been replaced since the
// timer was scheduled.
function startFgRound(code) {
  const room = rooms.get(code);
  const fg = room && room.fg;
  if (!fg || !fg.slotA || !fg.slotB) return;
  for (const ws of [fg.slotA, fg.slotB]) {
    const p = fg.players.get(ws);
    if (!p) continue;
    p.health = FG_MAX_HEALTH;
    p.alive = true;
    p.respawnedAt = Date.now();
  }
  fg.phase = 'active';
  fg.roundNumber += 1;
  fg.roundEndAt = Date.now() + FG_ROUND_MS;
  clearTimeout(fg.timer);
  fg.timer = setTimeout(() => endFgRound(code, null), FG_ROUND_MS);
  broadcastFg(code, { type: 'fg-round-start', roundNumber: fg.roundNumber, endsAt: fg.roundEndAt, scoreA: fg.scoreA, scoreB: fg.scoreB });
}

// winnerSlot is 'a'/'b' (an elimination), or null (the round clock ran out — a draw, no score,
// same shape as a real tactical shooter's round timer expiring with both sides still alive).
function endFgRound(code, winnerSlot) {
  const room = rooms.get(code);
  const fg = room && room.fg;
  if (!fg || fg.phase !== 'active') return;
  clearTimeout(fg.timer);
  if (winnerSlot === 'a') fg.scoreA += 1;
  else if (winnerSlot === 'b') fg.scoreB += 1;

  if (fg.scoreA >= FG_ROUNDS_TO_WIN || fg.scoreB >= FG_ROUNDS_TO_WIN) {
    const matchWinnerSlot = fg.scoreA > fg.scoreB ? 'a' : 'b';
    const matchWinnerWs = matchWinnerSlot === 'a' ? fg.slotA : fg.slotB;
    const matchWinner = matchWinnerWs && fg.players.get(matchWinnerWs);
    // Total kills across the whole match, not just this round — a meaningful "best duel
    // performance" score for the room's leaderboard, only recorded once per match (not per round).
    if (matchWinner) db.bumpLeaderboard(code, 'fg', matchWinner.name, matchWinner.kills, matchWinnerWs.scoreAccountId);
    fg.phase = 'match-end';
    broadcastFg(code, { type: 'fg-match-end', winner: matchWinnerSlot, scoreA: fg.scoreA, scoreB: fg.scoreB });
    // A fresh fg-start is required for a new match — same "explicit start, not auto-restart"
    // convention every other round-based minigame in this file uses (dg-start, tv-start).
    fg.phase = 'waiting';
    fg.scoreA = 0;
    fg.scoreB = 0;
    fg.roundNumber = 0;
    for (const ws of [fg.slotA, fg.slotB]) {
      const p = ws && fg.players.get(ws);
      if (p) p.kills = 0;
    }
    return;
  }

  fg.phase = 'intermission';
  broadcastFg(code, { type: 'fg-round-end', winnerSlot, scoreA: fg.scoreA, scoreB: fg.scoreB });
  fg.timer = setTimeout(() => startFgRound(code), FG_INTERMISSION_MS);
}

// ---- Reload: online 1v1 duels ----
// Separate from the chat-room game plumbing on purpose: a Reload 1v1 isn't tied to any chat room.
// Players either Quick Match (one shared queue) or meet through a 5-letter private code. The server
// owns health, rounds and score; clients report hits, and the server caps every claim against the
// round's weapon (fire rate, max damage per shot, range) before applying it.
const RL_WEAPONS = {
  p9: { dmg: 34, head: 2, pellets: 1, intervalMs: 130, range: 40 },
  k7: { dmg: 21, head: 1.6, pellets: 1, intervalMs: 72, range: 28 },
  ar: { dmg: 29, head: 1.8, pellets: 1, intervalMs: 98, range: 60 },
  m8: { dmg: 13, head: 1.4, pellets: 9, intervalMs: 750, range: 16 },
  six: { dmg: 64, head: 2, pellets: 1, intervalMs: 420, range: 50 },
  lmg: { dmg: 25, head: 1.6, pellets: 1, intervalMs: 85, range: 55 },
  lr: { dmg: 105, head: 2.5, pellets: 1, intervalMs: 1050, range: 400 },
  th: { dmg: 120, head: 1, pellets: 1, intervalMs: 1500, range: 400 },
  knife: { dmg: 100, head: 1, pellets: 1, intervalMs: 450, range: 4 },
};
const RL_ORDER = ['p9', 'k7', 'ar', 'm8', 'six', 'lmg', 'lr', 'th', 'knife'];
const RL_ROUNDS_TO_WIN = Number(process.env.RL_ROUNDS_TO_WIN ?? 5);
const RL_ROUND_DELAY_MS = Number(process.env.RL_ROUND_DELAY_MS ?? 3500);
const RL_ROUND_TIME_MS = Number(process.env.RL_ROUND_TIME_MS ?? 75000);
const RL_SPAWNS = [{ x: 0, z: -15, yaw: Math.PI }, { x: 0, z: 15, yaw: 0 }];
let rlQueue = null;                 // the one ws waiting for a Quick Match
const rlPrivate = new Map();        // code -> waiting ws
const rlMatches = new Map();        // matchId -> match
function rlName(msg) {
  const account = typeof msg.accountToken === 'string' && msg.accountToken ? db.getSessionAccount(msg.accountToken) : null;
  if (account) return account.username;
  const n = String(msg.name || '').replace(/[^\w .-]/g, '').slice(0, 20).trim();
  return n ? `${n} (guest)` : `Guest${Math.floor(1000 + Math.random() * 9000)}`;
}
function rlOpp(m, ws) { return m.a === ws ? m.b : m.a; }
function rlStartMatch(a, b) {
  const id = crypto.randomUUID();
  const m = { id, a, b, scoreA: 0, scoreB: 0, round: 0, phase: 'starting', timer: null, roundEndsAt: 0, p: new Map() };
  for (const ws of [a, b]) {
    m.p.set(ws, { name: ws.rlName, hp: 100, alive: true, x: 0, y: 0, z: 0, lastShotAt: 0 });
    ws.rlMatch = id; ws.rlWaiting = null;
  }
  rlMatches.set(id, m);
  send(a, { type: 'rl-match', side: 'a', oppName: b.rlName, roundsToWin: RL_ROUNDS_TO_WIN });
  send(b, { type: 'rl-match', side: 'b', oppName: a.rlName, roundsToWin: RL_ROUNDS_TO_WIN });
  rlNextRound(m);
}
function rlNextRound(m) {
  clearTimeout(m.timer);
  const weapon = RL_ORDER[m.round % RL_ORDER.length];
  m.round += 1;
  m.phase = 'countdown';
  const startsAt = Date.now() + RL_ROUND_DELAY_MS;
  [m.a, m.b].forEach((ws, i) => {
    const pl = m.p.get(ws);
    Object.assign(pl, { hp: 100, alive: true, x: RL_SPAWNS[i].x, y: 0, z: RL_SPAWNS[i].z, lastShotAt: 0 });
  });
  m.weapon = weapon;
  for (const ws of [m.a, m.b]) {
    const mine = ws === m.a ? 0 : 1;
    send(ws, { type: 'rl-round', round: m.round, weapon, spawn: RL_SPAWNS[mine], oppSpawn: RL_SPAWNS[1 - mine], startsIn: RL_ROUND_DELAY_MS, scoreA: m.scoreA, scoreB: m.scoreB });
  }
  m.timer = setTimeout(() => {
    m.phase = 'active';
    m.roundEndsAt = Date.now() + RL_ROUND_TIME_MS;
    m.timer = setTimeout(() => rlRoundTimeout(m), RL_ROUND_TIME_MS);
  }, RL_ROUND_DELAY_MS);
}
function rlRoundTimeout(m) {
  if (m.phase !== 'active') return;
  const ha = m.p.get(m.a).hp, hb = m.p.get(m.b).hp;
  rlEndRound(m, ha === hb ? null : ha > hb ? 'a' : 'b', 'time');
}
function rlEndRound(m, winner, reason) {
  m.phase = 'between';
  clearTimeout(m.timer);
  if (winner === 'a') m.scoreA += 1; else if (winner === 'b') m.scoreB += 1;
  const over = m.scoreA >= RL_ROUNDS_TO_WIN || m.scoreB >= RL_ROUNDS_TO_WIN;
  for (const ws of [m.a, m.b]) send(ws, { type: 'rl-round-end', winner, reason, scoreA: m.scoreA, scoreB: m.scoreB });
  if (over) {
    m.phase = 'over';
    for (const ws of [m.a, m.b]) { send(ws, { type: 'rl-match-end', winner, scoreA: m.scoreA, scoreB: m.scoreB }); ws.rlMatch = null; }
    rlMatches.delete(m.id);
    return;
  }
  m.timer = setTimeout(() => rlNextRound(m), 2500);
}
function rlLeave(ws) {
  if (rlQueue === ws) rlQueue = null;
  if (ws.rlWaiting && rlPrivate.get(ws.rlWaiting) === ws) rlPrivate.delete(ws.rlWaiting);
  ws.rlWaiting = null;
  const m = ws.rlMatch && rlMatches.get(ws.rlMatch);
  ws.rlMatch = null;
  if (!m) return;
  clearTimeout(m.timer);
  rlMatches.delete(m.id);
  const other = rlOpp(m, ws);
  other.rlMatch = null;
  send(other, { type: 'rl-opp-left', scoreA: m.scoreA, scoreB: m.scoreB });
}
function rlMakeCode() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  for (let tries = 0; tries < 50; tries++) {
    let c = ''; for (let i = 0; i < 5; i++) c += A[Math.floor(Math.random() * A.length)];
    if (!rlPrivate.has(c)) return c;
  }
  return null;
}

function leaveFg(ws) {
  const code = ws.fgRoom;
  if (!code) return;
  const room = rooms.get(code);
  const fg = room && room.fg;
  if (fg) {
    const player = fg.players.get(ws);
    fg.players.delete(ws);
    const slot = fgSlotOf(fg, ws);
    if (slot === 'a') fg.slotA = null;
    if (slot === 'b') fg.slotB = null;
    if (slot) {
      // The pairing just changed — any in-progress match no longer means anything (the departed
      // duelist's opponent shouldn't keep a lead built against someone who isn't there anymore).
      clearTimeout(fg.timer);
      fg.phase = 'waiting';
      fg.scoreA = 0;
      fg.scoreB = 0;
      fg.roundNumber = 0;
      // Promote the longest-waiting spectator (Map iteration order is insertion order) into the
      // now-empty slot, same "first queued, first up" fairness every other queue-based feature in
      // this app uses.
      for (const [otherWs, otherP] of fg.players) {
        if (fgSlotOf(fg, otherWs)) continue;
        if (slot === 'a') fg.slotA = otherWs; else fg.slotB = otherWs;
        broadcastFg(code, { type: 'fg-slot-filled', slot, id: otherP.id, name: otherP.name });
        break;
      }
    }
    if (player) broadcastFg(code, { type: 'fg-player-left', id: player.id });
    if (player) clearRoomActivity(code, player.name);
    if (fg.players.size === 0) { clearTimeout(fg.timer); delete room.fg; }
  }
  ws.fgRoom = null;
  ws.fgId = null;
}

// ---- Trivia Night (room.tv) — curated question bank, free/no-signup, no external trivia API.
const TV_ROUND_MS = 15000;
const TV_QUESTIONS = [
  { q: 'What planet is known as the Red Planet?', choices: ['Venus', 'Mars', 'Jupiter', 'Saturn'], answerIndex: 1, category: 'Science' },
  { q: 'What is the chemical symbol for gold?', choices: ['Go', 'Gd', 'Au', 'Ag'], answerIndex: 2, category: 'Science' },
  { q: 'How many bones are in the adult human body?', choices: ['186', '206', '226', '246'], answerIndex: 1, category: 'Science' },
  { q: 'What gas do plants absorb from the atmosphere?', choices: ['Oxygen', 'Nitrogen', 'Carbon Dioxide', 'Hydrogen'], answerIndex: 2, category: 'Science' },
  { q: 'What is the largest planet in our solar system?', choices: ['Earth', 'Saturn', 'Neptune', 'Jupiter'], answerIndex: 3, category: 'Science' },
  { q: 'What is the speed of light approximately?', choices: ['300,000 km/s', '150,000 km/s', '1,000 km/s', '3,000 km/s'], answerIndex: 0, category: 'Science' },
  { q: 'Which country built the Great Wall?', choices: ['Japan', 'China', 'Mongolia', 'Korea'], answerIndex: 1, category: 'History' },
  { q: 'Who was the first President of the United States?', choices: ['Thomas Jefferson', 'John Adams', 'George Washington', 'Benjamin Franklin'], answerIndex: 2, category: 'History' },
  { q: 'In what year did World War II end?', choices: ['1943', '1945', '1947', '1950'], answerIndex: 1, category: 'History' },
  { q: 'Which ancient civilization built the pyramids of Giza?', choices: ['Romans', 'Greeks', 'Egyptians', 'Mayans'], answerIndex: 2, category: 'History' },
  { q: 'The Titanic sank in which year?', choices: ['1905', '1912', '1918', '1923'], answerIndex: 1, category: 'History' },
  { q: 'What is the capital of France?', choices: ['Lyon', 'Marseille', 'Paris', 'Nice'], answerIndex: 2, category: 'Geography' },
  { q: 'Which is the longest river in the world?', choices: ['Amazon', 'Nile', 'Yangtze', 'Mississippi'], answerIndex: 1, category: 'Geography' },
  { q: 'What is the smallest country in the world?', choices: ['Monaco', 'San Marino', 'Vatican City', 'Liechtenstein'], answerIndex: 2, category: 'Geography' },
  { q: 'Which continent is the Sahara Desert located on?', choices: ['Asia', 'Africa', 'Australia', 'South America'], answerIndex: 1, category: 'Geography' },
  { q: 'What is the tallest mountain in the world?', choices: ['K2', 'Kilimanjaro', 'Denali', 'Mount Everest'], answerIndex: 3, category: 'Geography' },
  { q: 'Which country has the most population?', choices: ['USA', 'India', 'China', 'Indonesia'], answerIndex: 2, category: 'Geography' },
  { q: 'Who painted the Mona Lisa?', choices: ['Michelangelo', 'Leonardo da Vinci', 'Raphael', 'Donatello'], answerIndex: 1, category: 'Art' },
  { q: 'Which artist is known for cutting off part of his own ear?', choices: ['Pablo Picasso', 'Claude Monet', 'Vincent van Gogh', 'Salvador Dalí'], answerIndex: 2, category: 'Art' },
  { q: 'What does "RGB" stand for in digital color?', choices: ['Red Green Blue', 'Right Grid Box', 'Render Graphic Bitmap', 'Red Gold Bronze'], answerIndex: 0, category: 'Tech' },
  { q: 'Who is credited with inventing the World Wide Web?', choices: ['Bill Gates', 'Steve Jobs', 'Tim Berners-Lee', 'Alan Turing'], answerIndex: 2, category: 'Tech' },
  { q: 'What does "HTTP" stand for?', choices: ['HyperText Transfer Protocol', 'High Transfer Text Program', 'Home Tool Transfer Protocol', 'HyperText Type Program'], answerIndex: 0, category: 'Tech' },
  { q: 'Which company created the PlayStation?', choices: ['Nintendo', 'Microsoft', 'Sega', 'Sony'], answerIndex: 3, category: 'Tech' },
  { q: 'Which fruit is known for keeping the doctor away?', choices: ['Banana', 'Apple', 'Orange', 'Grape'], answerIndex: 1, category: 'Food' },
  { q: 'What is the main ingredient in guacamole?', choices: ['Tomato', 'Avocado', 'Cucumber', 'Pepper'], answerIndex: 1, category: 'Food' },
  { q: 'Which country is credited with inventing pizza as we know it?', choices: ['France', 'Greece', 'Italy', 'Spain'], answerIndex: 2, category: 'Food' },
  { q: 'What spice comes from the Crocus flower?', choices: ['Cinnamon', 'Saffron', 'Paprika', 'Turmeric'], answerIndex: 1, category: 'Food' },
  { q: 'Which musical instrument has 88 keys?', choices: ['Organ', 'Piano', 'Accordion', 'Harpsichord'], answerIndex: 1, category: 'Music' },
  { q: 'Which band released the album "Abbey Road"?', choices: ['The Rolling Stones', 'The Beatles', 'Led Zeppelin', 'Pink Floyd'], answerIndex: 1, category: 'Music' },
  { q: 'How many strings does a standard guitar have?', choices: ['4', '5', '6', '7'], answerIndex: 2, category: 'Music' },
  { q: 'What is the highest score possible in ten-pin bowling?', choices: ['200', '250', '300', '350'], answerIndex: 2, category: 'Sports' },
  { q: 'How many players are on a soccer team on the field at once?', choices: ['9', '10', '11', '12'], answerIndex: 2, category: 'Sports' },
  { q: 'In which sport would you perform a slam dunk?', choices: ['Volleyball', 'Basketball', 'Tennis', 'Badminton'], answerIndex: 1, category: 'Sports' },
  { q: 'Which sea creature has three hearts?', choices: ['Shark', 'Octopus', 'Dolphin', 'Jellyfish'], answerIndex: 1, category: 'Animals' },
  { q: 'What is a group of lions called?', choices: ['Pack', 'Herd', 'Pride', 'Flock'], answerIndex: 2, category: 'Animals' },
  { q: 'Which animal is the tallest in the world?', choices: ['Elephant', 'Giraffe', 'Camel', 'Horse'], answerIndex: 1, category: 'Animals' },
  { q: 'What do you call a baby kangaroo?', choices: ['Cub', 'Kit', 'Joey', 'Pup'], answerIndex: 2, category: 'Animals' },
];

function broadcastTv(code, data, exclude) {
  const room = rooms.get(code);
  if (!room || !room.tv) return;
  const payload = JSON.stringify(data);
  for (const client of room.tv.players.keys()) {
    if (client !== exclude && client.readyState === client.OPEN) client.send(payload);
  }
}

function tvScores(tv) {
  return [...tv.players.values()].map((p) => ({ id: p.id, name: p.name, score: p.score }));
}

// Wrapped in try/catch (unlike every other handler in this file, which is covered by the single
// try/catch around the whole ws.on('message') dispatch) because this also runs from a bare
// setTimeout callback (see the tv.timer assignment below) — a throw there is an uncaughtException
// that takes the entire process down, not just this one room, per this file's exit-on-uncaught
// policy (see the top-level handler near reportError's definition).
function endTvRound(code) {
  try {
    const room = rooms.get(code);
    const tv = room && room.tv;
    if (!tv || tv.currentQuestion === null) return;
    clearTimeout(tv.timer);
    const q = TV_QUESTIONS[tv.currentQuestion];
    broadcastTv(code, { type: 'tv-round-end', correctIndex: q.answerIndex, scores: tvScores(tv) });
    tv.currentQuestion = null;
    tv.answeredThisRound = new Map();
    tv.roundEndAt = null;
  } catch (err) {
    reportError('server', err, { fn: 'endTvRound', code });
  }
}

function leaveTv(ws) {
  const code = ws.tvRoom;
  if (!code) return;
  const room = rooms.get(code);
  if (room && room.tv) {
    const tv = room.tv;
    const me = tv.players.get(ws);
    tv.players.delete(ws);
    if (me) broadcastTv(code, { type: 'tv-player-left', id: me.id });
    if (me) clearRoomActivity(code, me.name);
    if (tv.players.size === 0) {
      clearTimeout(tv.timer);
      delete room.tv;
    }
  }
  ws.tvRoom = null;
}

// ---- Tic-Tac-Toe / Connect Four (room.tt) — one shared 1v1 match per room, same "single shared
// instance" convention as room.bc/room.dg/room.tv, with everyone past the first two players
// watching as spectators. Board is a flat row-major array; win-checking is generic over the
// board size so both games share one implementation instead of two near-duplicates.
const TT_MODES = {
  tictactoe: { width: 3, height: 3, winLength: 3 },
  connect4: { width: 7, height: 6, winLength: 4 },
};

function broadcastTt(code, data, exclude) {
  const room = rooms.get(code);
  if (!room || !room.tt) return;
  const payload = JSON.stringify(data);
  for (const client of room.tt.players.keys()) {
    if (client !== exclude && client.readyState === client.OPEN) client.send(payload);
  }
}

// Found by the turn-based-minigame UI correctness audit: this used to return just the winning
// symbol, discarding exactly which cells actually formed the winning run — so the client had no
// win-line highlight to render at all, just the generic "everyone dims" treatment, making it
// genuinely hard to spot which four disks connected on the larger Connect Four board. Now also
// returns the matched run's own coordinates when there is one.
function ttCheckWinner(board, width, height, winLength) {
  const dirs = [[1, 0], [0, 1], [1, 1], [1, -1]];
  for (let row = 0; row < height; row++) {
    for (let col = 0; col < width; col++) {
      const sym = board[row * width + col];
      if (!sym) continue;
      for (const [dc, dr] of dirs) {
        let count = 1;
        for (let i = 1; i < winLength; i++) {
          const r = row + dr * i, c = col + dc * i;
          if (r < 0 || r >= height || c < 0 || c >= width || board[r * width + c] !== sym) break;
          count++;
        }
        if (count >= winLength) {
          const cells = [];
          for (let i = 0; i < winLength; i++) cells.push((row + dr * i) * width + (col + dc * i));
          return { symbol: sym, cells };
        }
      }
    }
  }
  if (board.every((c) => c)) return { symbol: 'draw', cells: null };
  return null;
}

function ttPublicState(tt) {
  return {
    mode: tt.mode,
    board: tt.board,
    turn: tt.turn,
    winner: tt.winner,
    winCells: tt.winCells || null,
    xId: tt.xId,
    oId: tt.oId,
    players: [...tt.players.values()].map((p) => ({ id: p.id, name: p.name, symbol: p.symbol, wins: p.wins }))
      .concat(tt.bot ? [{ id: tt.bot.id, name: tt.bot.name, symbol: tt.bot.symbol, wins: tt.bot.wins, bot: true }] : []),
    hasBot: !!tt.bot,
  };
}

// 🤖 Valk Bot for Tic-Tac-Toe (perfect play, with the odd slip so you can win) and Connect Four
// (win if it can, block your win, don't set you up, prefer the middle).
function ttBotMove(tt) {
  const cfg = TT_MODES[tt.mode];
  const me = tt.bot.symbol;
  const them = me === 'X' ? 'O' : 'X';
  const b = tt.board;
  const W = cfg.width; const H = cfg.height;
  const pick = (list) => list[crypto.randomInt(list.length)];
  if (tt.mode === 'tictactoe') {
    const empty = b.map((v, i) => (v ? -1 : i)).filter((i) => i >= 0);
    if (crypto.randomInt(100) < 22) return { index: pick(empty) }; // a slip now and then
    const score = (board, turn, depth) => {
      const res = ttCheckWinner(board, W, H, cfg.winLength);
      if (res) return res.symbol === me ? 10 - depth : res.symbol === them ? depth - 10 : 0;
      let best = turn === me ? -Infinity : Infinity;
      for (let i = 0; i < 9; i++) {
        if (board[i]) continue;
        board[i] = turn;
        const v = score(board, turn === 'X' ? 'O' : 'X', depth + 1);
        board[i] = null;
        best = turn === me ? Math.max(best, v) : Math.min(best, v);
      }
      return best;
    };
    let bestV = -Infinity; let moves = [];
    for (const i of empty) {
      const copy = b.slice(); copy[i] = me;
      const v = score(copy, them, 1);
      if (v > bestV) { bestV = v; moves = [i]; } else if (v === bestV) moves.push(i);
    }
    return { index: pick(moves) };
  }
  // Connect Four
  const dropRow = (board, col) => { for (let r = H - 1; r >= 0; r--) if (!board[r * W + col]) return r; return -1; };
  const cols = []; for (let c = 0; c < W; c++) if (dropRow(b, c) >= 0) cols.push(c);
  const winsWith = (sym, col) => { const r = dropRow(b, col); if (r < 0) return false; const copy = b.slice(); copy[r * W + col] = sym; const res = ttCheckWinner(copy, W, H, cfg.winLength); return !!(res && res.symbol === sym); };
  const win = cols.filter((c) => winsWith(me, c)); if (win.length) return { col: pick(win) };
  const block = cols.filter((c) => winsWith(them, c)); if (block.length) return { col: pick(block) };
  // don't play under a square where they'd then win
  const safe = cols.filter((c) => {
    const r = dropRow(b, c); if (r <= 0) return true;
    const copy = b.slice(); copy[r * W + c] = me; copy[(r - 1) * W + c] = them;
    const res = ttCheckWinner(copy, W, H, cfg.winLength); return !(res && res.symbol === them);
  });
  const options = safe.length ? safe : cols;
  const centre = (W - 1) / 2;
  let best = []; let bestScore = -Infinity;
  for (const c of options) { const sc = -Math.abs(c - centre) + Math.random() * 1.5; if (sc > bestScore) { bestScore = sc; best = [c]; } }
  return { col: best[0] };
}
// Shared by players and the bot. Returns { row, col } or null if the move isn't allowed.
function ttApplyMove(code, tt, symbol, rowIn, colIn) {
  const cfg = TT_MODES[tt.mode];
  const col = Math.floor(+colIn);
  if (!(col >= 0 && col < cfg.width)) return null;
  let row;
  if (tt.mode === 'connect4') {
    row = -1;
    for (let r = cfg.height - 1; r >= 0; r--) {
      if (!tt.board[r * cfg.width + col]) { row = r; break; }
    }
    if (row === -1) return null; // column full
  } else {
    row = Math.floor(+rowIn);
    if (!(row >= 0 && row < cfg.height) || tt.board[row * cfg.width + col]) return null;
  }
  tt.board[row * cfg.width + col] = symbol;
  const result = ttCheckWinner(tt.board, cfg.width, cfg.height, cfg.winLength);
  tt.winner = result ? result.symbol : null;
  tt.winCells = result ? result.cells : null;
  if (result && result.symbol !== 'draw') {
    const names = [...tt.players.values()].filter((p) => p.symbol).map((p) => ({ name: p.name, symbol: p.symbol })).concat(tt.bot ? [{ name: tt.bot.name, symbol: tt.bot.symbol }] : []);
    const w = names.find((p) => p.symbol === result.symbol);
    if (w && names.length >= 2) announceGameResult(code, `tt-${tt.mode}`, winLine(w.name, names.filter((p) => p !== w).map((p) => p.name), tt.mode === 'connect4' ? 'Connect Four' : 'Tic-Tac-Toe'));
    if (tt.bot && tt.bot.symbol === result.symbol) tt.bot.wins += 1;
    for (const [pWs, p] of tt.players) {
      if (p.symbol !== result.symbol) continue;
      p.wins += 1;
      // games against the bot are practice: they don't go on the room board
      if (!tt.bot) db.bumpLeaderboard(code, `tictactoe-${tt.mode}`, p.name, p.wins, pWs.scoreAccountId);
    }
  }
  tt.turn = tt.turn === 'X' ? 'O' : 'X';
  return { row, col };
}
function ttMaybeBot(code, tt) {
  if (!tt.bot || tt.winner || tt.turn !== tt.bot.symbol || !tt.xId || !tt.oId) return;
  const turn = tt.turn;
  const board = tt.board.join(',');
  setTimeout(() => {
    const room = rooms.get(code);
    if (!room || room.tt !== tt || !tt.bot || tt.winner || tt.turn !== turn || tt.board.join(',') !== board) return;
    const mv = ttBotMove(tt);
    const cfg = TT_MODES[tt.mode];
    const row = mv.index != null ? Math.floor(mv.index / cfg.width) : 0;
    const col = mv.index != null ? mv.index % cfg.width : mv.col;
    const done = ttApplyMove(code, tt, tt.bot.symbol, row, col);
    if (done) broadcastTt(code, { type: 'tt-state', state: ttPublicState(tt), lastMove: { row: done.row, col: done.col, symbol: turn } });
  }, botThinkMs());
}

function leaveTt(ws) {
  const code = ws.ttRoom;
  if (!code) return;
  const room = rooms.get(code);
  if (room && room.tt) {
    const tt = room.tt;
    const me = tt.players.get(ws);
    tt.players.delete(ws);
    if (me) broadcastTt(code, { type: 'tt-player-left', id: me.id });
    if (me) clearRoomActivity(code, me.name);
    // Freeing the seat (rather than leaving it permanently claimed) lets a spectator take over
    // instead of the match being stuck at 1 player forever.
    if (me && me.symbol === 'X' && tt.xId === me.id) tt.xId = null;
    if (me && me.symbol === 'O' && tt.oId === me.id) tt.oId = null;
    if (tt.players.size === 0) delete room.tt;
  }
  ws.ttRoom = null;
}

// ---- Chess (room.ch) — same "single shared 1v1 match per room" convention as room.tt, with a
// real (if simplified — no castling/en passant, pawns auto-promote to queen) rules engine so
// moves are actually validated server-side rather than trusted from the client.
function chessIdx(row, col) { return row * 8 + col; }
function chessInBounds(row, col) { return row >= 0 && row < 8 && col >= 0 && col < 8; }

function chessInitialBoard() {
  const back = ['rook', 'knight', 'bishop', 'queen', 'king', 'bishop', 'knight', 'rook'];
  const board = new Array(64).fill(null);
  for (let c = 0; c < 8; c++) {
    board[chessIdx(0, c)] = { type: back[c], color: 'white' };
    board[chessIdx(1, c)] = { type: 'pawn', color: 'white' };
    board[chessIdx(6, c)] = { type: 'pawn', color: 'black' };
    board[chessIdx(7, c)] = { type: back[c], color: 'black' };
  }
  return board;
}

function chessPseudoMoves(board, row, col) {
  const piece = board[chessIdx(row, col)];
  if (!piece) return [];
  const moves = [];
  const addIfEmptyOrEnemy = (r, c) => {
    if (!chessInBounds(r, c)) return;
    const target = board[chessIdx(r, c)];
    if (!target || target.color !== piece.color) moves.push({ row: r, col: c });
  };
  const slide = (deltas) => {
    for (const [dr, dc] of deltas) {
      let r = row + dr, c = col + dc;
      while (chessInBounds(r, c)) {
        const target = board[chessIdx(r, c)];
        if (!target) {
          moves.push({ row: r, col: c });
        } else {
          if (target.color !== piece.color) moves.push({ row: r, col: c });
          break;
        }
        r += dr; c += dc;
      }
    }
  };
  if (piece.type === 'pawn') {
    const dir = piece.color === 'white' ? 1 : -1;
    const oneStep = row + dir;
    if (chessInBounds(oneStep, col) && !board[chessIdx(oneStep, col)]) {
      moves.push({ row: oneStep, col });
      const startRow = piece.color === 'white' ? 1 : 6;
      const twoStep = row + 2 * dir;
      if (row === startRow && !board[chessIdx(twoStep, col)]) moves.push({ row: twoStep, col });
    }
    for (const dc of [-1, 1]) {
      const r = row + dir, c = col + dc;
      if (chessInBounds(r, c) && board[chessIdx(r, c)] && board[chessIdx(r, c)].color !== piece.color) {
        moves.push({ row: r, col: c });
      }
    }
  } else if (piece.type === 'knight') {
    [[1, 2], [2, 1], [-1, 2], [-2, 1], [1, -2], [2, -1], [-1, -2], [-2, -1]].forEach(([dr, dc]) => addIfEmptyOrEnemy(row + dr, col + dc));
  } else if (piece.type === 'bishop') {
    slide([[1, 1], [1, -1], [-1, 1], [-1, -1]]);
  } else if (piece.type === 'rook') {
    slide([[1, 0], [-1, 0], [0, 1], [0, -1]]);
  } else if (piece.type === 'queen') {
    slide([[1, 1], [1, -1], [-1, 1], [-1, -1], [1, 0], [-1, 0], [0, 1], [0, -1]]);
  } else if (piece.type === 'king') {
    for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) { if (dr || dc) addIfEmptyOrEnemy(row + dr, col + dc); }
  }
  return moves;
}

function chessFindKing(board, color) {
  for (let i = 0; i < 64; i++) {
    const p = board[i];
    if (p && p.type === 'king' && p.color === color) return { row: Math.floor(i / 8), col: i % 8 };
  }
  return null;
}

function chessIsSquareAttacked(board, row, col, byColor) {
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      const p = board[chessIdx(r, c)];
      if (p && p.color === byColor && chessPseudoMoves(board, r, c).some((m) => m.row === row && m.col === col)) return true;
    }
  }
  return false;
}

function chessIsInCheck(board, color) {
  const king = chessFindKing(board, color);
  if (!king) return false;
  return chessIsSquareAttacked(board, king.row, king.col, color === 'white' ? 'black' : 'white');
}

function chessCloneBoard(board) {
  return board.map((c) => (c ? { ...c } : null));
}

function chessApplyMove(board, from, to) {
  const b = chessCloneBoard(board);
  const piece = b[chessIdx(from.row, from.col)];
  b[chessIdx(to.row, to.col)] = piece;
  b[chessIdx(from.row, from.col)] = null;
  // Auto-promote — simplification, no under-promotion choice.
  if (piece && piece.type === 'pawn' && (to.row === 0 || to.row === 7)) piece.type = 'queen';
  return b;
}

function chessIsLegalMove(board, from, to, color) {
  const piece = board[chessIdx(from.row, from.col)];
  if (!piece || piece.color !== color) return false;
  if (!chessPseudoMoves(board, from.row, from.col).some((m) => m.row === to.row && m.col === to.col)) return false;
  return !chessIsInCheck(chessApplyMove(board, from, to), color);
}

function chessHasAnyLegalMove(board, color) {
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      const p = board[chessIdx(r, c)];
      if (p && p.color === color) {
        for (const m of chessPseudoMoves(board, r, c)) {
          if (chessIsLegalMove(board, { row: r, col: c }, m, color)) return true;
        }
      }
    }
  }
  return false;
}

function broadcastCh(code, data, exclude) {
  const room = rooms.get(code);
  if (!room || !room.ch) return;
  const payload = JSON.stringify(data);
  for (const client of room.ch.players.keys()) {
    if (client !== exclude && client.readyState === client.OPEN) client.send(payload);
  }
}

function chPublicState(ch) {
  return {
    board: ch.board,
    turn: ch.turn,
    winner: ch.winner,
    whiteId: ch.whiteId,
    blackId: ch.blackId,
    inCheck: ch.winner ? null : (chessIsInCheck(ch.board, ch.turn) ? ch.turn : null),
    players: [...ch.players.values()].map((p) => ({ id: p.id, name: p.name, color: p.color, wins: p.wins }))
      .concat(ch.bot ? [{ id: ch.bot.id, name: ch.bot.name, color: ch.bot.color, wins: ch.bot.wins, bot: true }] : []),
    hasBot: !!ch.bot,
  };
}

// 🤖 Valk Bot for chess: looks two moves ahead (its move, then your best reply), counting
// material plus a little centre control; takes a checkmate when it sees one.
const CHESS_VALUE = { pawn: 1, knight: 3, bishop: 3.2, rook: 5, queen: 9, king: 0 };
function chessLegalMoves(board, color) {
  const out = [];
  for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) {
    const p = board[chessIdx(r, c)];
    if (!p || p.color !== color) continue;
    for (const m of chessPseudoMoves(board, r, c)) if (chessIsLegalMove(board, { row: r, col: c }, m, color)) out.push({ from: { row: r, col: c }, to: { row: m.row, col: m.col } });
  }
  return out;
}
function chessEval(board, color) {
  let score = 0;
  for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) {
    const p = board[chessIdx(r, c)];
    if (!p) continue;
    let v = CHESS_VALUE[p.type];
    if (p.type === 'knight' || p.type === 'pawn' || p.type === 'bishop') v += (3.5 - Math.abs(3.5 - c)) * 0.04 + (3.5 - Math.abs(3.5 - r)) * 0.04;
    if (p.type === 'pawn') v += (p.color === 'white' ? r : 7 - r) * 0.03;
    score += p.color === color ? v : -v;
  }
  return score;
}
function chessBotPick(board, color) {
  const them = color === 'white' ? 'black' : 'white';
  let best = []; let bestScore = -Infinity;
  for (const mv of chessLegalMoves(board, color)) {
    const after = chessApplyMove(board, mv.from, mv.to);
    const replies = chessLegalMoves(after, them);
    let score;
    if (!replies.length) score = chessIsInCheck(after, them) ? 1000 : 0; // checkmate / stalemate
    else {
      score = Infinity;
      for (const rp of replies) {
        const after2 = chessApplyMove(after, rp.from, rp.to);
        const s = chessEval(after2, color);
        if (s < score) score = s;
      }
    }
    score += Math.random() * 0.15;
    if (score > bestScore + 0.001) { bestScore = score; best = [mv]; } else if (Math.abs(score - bestScore) <= 0.001) best.push(mv);
  }
  return best.length ? best[crypto.randomInt(best.length)] : null;
}
// Shared by players and the bot: make the move, decide check/mate/draw, flip the turn.
function chApplyMove(code, ch, color, from, to, scoreWs) {
  ch.board = chessApplyMove(ch.board, from, to);
  const opponent = color === 'white' ? 'black' : 'white';
  const opponentInCheck = chessIsInCheck(ch.board, opponent);
  const opponentHasMove = chessHasAnyLegalMove(ch.board, opponent);
  if (!opponentHasMove) {
    ch.winner = opponentInCheck ? color : 'draw';
    if (ch.winner !== 'draw') {
      const names = [...ch.players.values()].filter((p) => p.color).map((p) => ({ name: p.name, color: p.color })).concat(ch.bot ? [{ name: ch.bot.name, color: ch.bot.color }] : []);
      const w = names.find((p) => p.color === color);
      if (w) announceGameResult(code, 'chess', winLine(w.name, names.filter((p) => p !== w).map((p) => p.name), 'Chess', ' (checkmate!)'));
      if (ch.bot && ch.bot.color === color) ch.bot.wins += 1;
      for (const [pWs, p] of ch.players) {
        if (p.color !== color) continue;
        p.wins += 1;
        if (!ch.bot) db.bumpLeaderboard(code, 'chess', p.name, p.wins, (scoreWs || pWs).scoreAccountId);
      }
    }
  } else {
    ch.turn = opponent;
  }
}
function chMaybeBot(code, ch) {
  if (!ch.bot || ch.winner || ch.turn !== ch.bot.color || !ch.whiteId || !ch.blackId) return;
  const turn = ch.turn;
  setTimeout(() => {
    const room = rooms.get(code);
    if (!room || room.ch !== ch || !ch.bot || ch.winner || ch.turn !== turn) return;
    const mv = chessBotPick(ch.board, turn);
    if (!mv) return;
    chApplyMove(code, ch, turn, mv.from, mv.to);
    broadcastCh(code, { type: 'ch-state', state: chPublicState(ch), lastMove: { from: mv.from, to: mv.to } });
  }, botThinkMs());
}

function leaveCh(ws) {
  const code = ws.chRoom;
  if (!code) return;
  const room = rooms.get(code);
  if (room && room.ch) {
    const ch = room.ch;
    const me = ch.players.get(ws);
    ch.players.delete(ws);
    if (me) broadcastCh(code, { type: 'ch-player-left', id: me.id });
    if (me) clearRoomActivity(code, me.name);
    if (me && me.color === 'white' && ch.whiteId === me.id) ch.whiteId = null;
    if (me && me.color === 'black' && ch.blackId === me.id) ch.blackId = null;
    if (ch.players.size === 0) delete room.ch;
  }
  ws.chRoom = null;
}

// ---- Hangman (room.hm) — cooperative shared-word guessing, reusing Pictionary's word bank
// (DG_ALL_WORDS) since it's already a curated, no-signup, no-external-API word list.
const HM_MAX_WRONG = 6;

function broadcastHm(code, data, exclude) {
  const room = rooms.get(code);
  if (!room || !room.hm) return;
  const payload = JSON.stringify(data);
  for (const client of room.hm.players.keys()) {
    if (client !== exclude && client.readyState === client.OPEN) client.send(payload);
  }
}

function hmScores(hm) {
  return [...hm.players.values()].map((p) => ({ id: p.id, name: p.name, score: p.score }));
}

function hmRevealedWord(hm) {
  if (!hm.word) return [];
  return hm.word.split('').map((ch) => (ch === ' ' || hm.guessedLetters.has(ch) ? ch : null));
}

function leaveHm(ws) {
  const code = ws.hmRoom;
  if (!code) return;
  const room = rooms.get(code);
  if (room && room.hm) {
    const hm = room.hm;
    const me = hm.players.get(ws);
    hm.players.delete(ws);
    if (me) broadcastHm(code, { type: 'hm-player-left', id: me.id });
    if (me) clearRoomActivity(code, me.name);
    if (hm.players.size === 0) delete room.hm;
  }
  ws.hmRoom = null;
}

// ---- Word Guess (room.wg) — Wordle-style: everyone in the round races independently against
// the SAME secret 5-letter word (own guess count/feedback, never shown to other players — only a
// live "N/6 guesses used" progress bar, same privacy shape polls now use for the same reason: the
// UI only ever needed aggregate/self info, not everyone else's private guesses). A dedicated word
// list (not DG_ALL_WORDS/Pictionary's bank, which has phrases and words of every length) — curated
// common English words, filtered/deduped defensively so one typo in the source list can't crash or
// shrink-in-silence rather than just fail loudly at startup.
const WG_WORDS_RAW = `
abide above actor adapt adopt adult after again agent agree ahead alarm album alert alike alive
allow alone along alter among anger angle angry apart apple apply arena argue arise armor aside
asset audio avoid await award aware awful bacon badge baker basic basis batch beach beard beast
began begin being belly below bench birth black blade blame blank blast blaze bleed blend bless
blind block blood board boast boost booth bound brain brand brave bread break breed brick brief
bring broad broke brown brush build built bunch buyer cabin cable canal candy canoe carry catch
cause chain chair chalk chaos charm chart chase cheap check cheek chess chest chief child chili
chill china chirp choir choke chord chose chunk cider civic civil claim clash class clean clear
clerk click cliff climb cling cloak clock close cloth cloud clown coach coast cocoa color comet
comic cough could count court cover crack craft crane crash crawl crazy cream creek crest crime
crisp cross crowd crown crude cruel crush curly curve cycle daily dairy dance dandy dealt death
debut decay decor delay dense depth derby diary dirty ditch diver dizzy donor donut doubt dough
dozen draft drain drama drank drawn dream dress dried drift drill drink drive drove drown dryer
dusty eager eagle early earth easel ebony elder elect embed ember empty enact endow enemy enjoy
enter entry equal equip erase error essay ethic event every exact exert exile exist extra fable
faith false fault fence ferry fetch fever fiber field fiery fifth fifty fight final finch first
fixed flame flash flask fleet flesh flick fling flint float flock flood floor flora flour flown
fluid flush focal focus foggy folks force forge forth forty forum found foyer frail frame fraud
fresh friar front frost frown fruit fudge fully funky funny fuzzy gauge ghost giant given glare
glass gleam glide globe gloom glory glove going goose grace grade grain grand grant grape graph
grasp grass grave gravy great greed green greet grief grill grind groan groom gross group grove
growl grown grump guard guess guest guide guild guilt habit happy harsh haste hasty hatch haven
hazel heart heavy hedge hello hence herbs hilly hinge hobby hoist honey honor horse hotel house
hover human humid humor hurry husky ideal idiom image index inner input inset ionic irony issue
ivory jelly jewel joint joker jolly judge juice jumbo kayak kneel knife knock known label labor
laser latch later laugh layer learn lease least leash ledge lemon level lever light limit linen
liver lobby local lodge logic loose lorry lucky lunar lunch lyric magic major maker mango march
marsh match maybe mayor meant medal media melon mercy merge merit merry metal meter midst might
minor minus mirth model mogul moist molar month moral motor mount mouse mouth movie music nasty
naval nerve never newly nicer night noble noise north notch novel nurse nylon oasis ocean offer
often olive onion opera orbit order organ other ought ounce outer owner ozone paint panel panic
pansy paper parka party pasta patch pause peace peach pearl pedal penny phase phone photo piano
piece pilot pinch pitch pixel pizza place plain plane plant plate plaza plead pluck plush point
poise poker polar porch pouch pound power press price pride prime print prior prize probe prone
proof proud prove prowl pulse punch pupil puppy purse quack quart queen query quest queue quick
quiet quilt quirk quota quote radar radio raise rally ranch range rapid ratio reach react ready
realm rebel refer reign relax relay remix renew reply reset resin rider ridge rifle right rigid
rinse risky rival river roast robin robot rocky rogue roman rough round route royal rugby ruler
rural rusty sadly salad salon salsa sandy satin sauce scale scarf scary scene scent scoop scope
score scout scrap screw scrub sedan serve seven shade shaft shake shame shape share shark sharp
shave shelf shell shift shine shiny shirt shock shore short shout shove shown shrub shrug siege
sight sigma silky silly since siren sixth sixty sized skate skill skirt skull slate slave sleek
sleep slice slide slime slope small smart smell smile smoke snack snail snake sneak sniff solar
solid solve sonic sorry sound south space spare spark speak spear speed spell spend spent spice
spike spine spite splat split spoil spoke sport spray spree spurt squad stack staff stage stain
stair stake stale stalk stall stamp stand stare start state steak steal steam steel steep steer
stern stick stiff still sting stock stone stood stool stoop store storm story stout stove strap
straw stray strip stuck study stuff style sugar suite sunny super surge swamp swarm swear sweat
sweep sweet swell swift swing swirl swoop sword syrup table taken taste teach tempo tenth thank
theft their theme there these thick thief thing think third thorn those three threw throw thumb
thump tiger tight timer tired title toast today token tonic torch total touch tough towel tower
toxic trace track trade trail train trait tramp trash tread treat trend trial tribe trick tried
troop trout truck truly trunk trust truth tulip tummy tuner tunic turbo tutor twist tying ultra
uncle under union unite unity until upset urban usage usual vague valid valor value valve vapor
vault vegan venom venue verse video vigor villa vinyl viral virus visit visor vital vivid vocal
voice voter wagon waist waste watch water weary weave wedge weigh weird whale wheat wheel where
which while whine white whole whose widow width windy witch woman women wonky world worry worth
would wound woven wrist write wrong yield young youth zebra
`;
const WG_WORDS = [...new Set(WG_WORDS_RAW.trim().split(/\s+/).map((w) => w.toLowerCase()))].filter((w) =>
  /^[a-z]{5}$/.test(w)
);
const WG_WORDS_SET = new Set(WG_WORDS);
const WG_MAX_GUESSES = 6;
// Fewer guesses used = more points; unsolved (never reaches here — see below) scores nothing.
const WG_SCORE_BY_GUESSES = [0, 60, 50, 40, 30, 20, 10];

// Standard Wordle scoring, done in two passes so a repeated letter in the guess is never marked
// 'present' more times than it actually occurs in the answer (e.g. guessing "sassy" against an
// answer with one 's' must mark only one 's' present/correct, not both).
function computeWgFeedback(guess, answer) {
  const result = new Array(5).fill('absent');
  const remaining = {};
  for (let i = 0; i < 5; i++) {
    if (guess[i] === answer[i]) result[i] = 'correct';
    else remaining[answer[i]] = (remaining[answer[i]] || 0) + 1;
  }
  for (let i = 0; i < 5; i++) {
    if (result[i] === 'correct') continue;
    const letter = guess[i];
    if (remaining[letter] > 0) {
      result[i] = 'present';
      remaining[letter] -= 1;
    }
  }
  return result;
}

function broadcastWg(code, data, exclude) {
  const room = rooms.get(code);
  if (!room || !room.wg) return;
  const payload = JSON.stringify(data);
  for (const client of room.wg.players.keys()) {
    if (client !== exclude && client.readyState === client.OPEN) client.send(payload);
  }
}

// Progress-only view sent to everyone — deliberately never includes guesses/feedback content,
// see this section's own header comment on why (mirrors the poll-privacy fix's aggregate-only
// shape).
function wgProgress(wg) {
  return [...wg.players.values()].map((p) => ({
    id: p.id,
    name: p.name,
    guessCount: p.guessCount,
    done: p.done,
    solved: p.solved,
  }));
}

// ---- Quick Draw: wait for green, tap fastest. Each browser times its own reaction from the moment
// it shows GO (so slow connections aren't punished); the server only accepts taps after GO was
// sent, rejects impossible times (<100 ms) and calls false starts. ----
const QD_MIN_MS = 100;
const QD_MAX_MS = 2500;
function broadcastQd(code, data) {
  const room = rooms.get(code);
  if (!room || !room.qd) return;
  const payload = JSON.stringify(data);
  for (const client of room.qd.players.keys()) if (client.readyState === client.OPEN) client.send(payload);
}
function qdPlayers(qd) {
  return [...qd.players.values()].map((p) => ({ id: p.id, name: p.name, wins: p.wins, best: p.best }));
}
function endQdRound(code) {
  const room = rooms.get(code);
  const qd = room && room.qd;
  if (!qd || qd.state === 'idle') return;
  clearTimeout(qd.goTimer);
  clearTimeout(qd.endTimer);
  qd.state = 'idle';
  const results = [...qd.players.values()].filter((p) => p.inRound)
    .map((p) => ({ id: p.id, name: p.name, ms: p.ms, early: p.early }))
    .sort((a, b) => (a.early - b.early) || ((a.ms ?? 1e9) - (b.ms ?? 1e9)));
  const winner = results.find((r) => !r.early && r.ms != null);
  if (winner) {
    const wp = [...qd.players.values()].find((p) => p.id === winner.id);
    if (wp) wp.wins += 1;
  }
  broadcastQd(code, { type: 'qd-round-end', results, winnerId: winner ? winner.id : null, players: qdPlayers(qd) });
}
function leaveQd(ws) {
  const code = ws.qdRoom;
  if (!code) return;
  const room = rooms.get(code);
  if (room && room.qd) {
    const me = room.qd.players.get(ws);
    room.qd.players.delete(ws);
    if (me) {
      broadcastQd(code, { type: 'qd-player-left', id: me.id });
      clearRoomActivity(code, me.name);
    }
    if (room.qd.state !== 'idle' && ![...room.qd.players.values()].some((p) => p.inRound && p.ms == null && !p.early)) endQdRound(code);
    if (room.qd.players.size === 0) { clearTimeout(room.qd.goTimer); clearTimeout(room.qd.endTimer); delete room.qd; }
  }
  ws.qdRoom = null;
}

// ---- 🔲 Dots & Boxes: 2–4 players take turns drawing one line; finishing a box scores it and
// gives you another turn. The server owns the board and checks every move. Extra people watch.
const DAB_SIZES = { small: 3, medium: 5, large: 7 };
const DAB_MAX_PLAYERS = 4;
const DAB_TURN_MS = Number(process.env.DAB_TURN_MS) || 45 * 1000;
const DAB_COLORS = ['#ff5c7a', '#3b9dff', '#34e89e', '#ffc145'];
function dabGrid(rows, cols, v) { return Array.from({ length: rows }, () => Array(cols).fill(v)); }
function broadcastDab(code, data) {
  const room = rooms.get(code);
  if (!room || !room.dab) return;
  const payload = JSON.stringify(data);
  for (const client of room.dab.clients.keys()) if (client.readyState === client.OPEN) client.send(payload);
}
function dabState(g) {
  return {
    type: 'dab-state', phase: g.phase, size: g.size, h: g.h, v: g.v, boxes: g.boxes, last: g.last,
    players: g.seats.map((p) => ({ id: p.id, name: p.name, score: p.score, color: p.color, wins: p.wins, left: !!p.left, bot: !!p.isBot })),
    watching: [...g.clients.values()].filter((c) => !g.seats.includes(c)).map((c) => c.name),
    turn: g.turn, turnEndsAt: g.turnEndsAt, winners: g.winners,
  };
}
function dabActiveSeats(g) { return g.seats.filter((p) => !p.left); }
function dabSetTurn(code, g, playerId) {
  clearTimeout(g.turnTimer);
  g.turn = playerId;
  g.turnEndsAt = Date.now() + DAB_TURN_MS;
  g.turnTimer = setTimeout(() => {
    if (g.phase !== 'playing' || g.turn !== playerId) return;
    dabNextTurn(code, g); // ran out of time: the turn passes on
    broadcastDab(code, dabState(g));
    dabMaybeBot(code, g);
  }, DAB_TURN_MS);
}
function dabNextTurn(code, g) {
  const active = dabActiveSeats(g);
  if (!active.length) return;
  const order = g.seats.filter((p) => !p.left);
  const i = order.findIndex((p) => p.id === g.turn);
  dabSetTurn(code, g, order[(i + 1) % order.length].id);
}
function dabFinish(code, g) {
  clearTimeout(g.turnTimer);
  g.phase = 'over';
  g.turn = null;
  const active = dabActiveSeats(g);
  const best = Math.max(...active.map((p) => p.score));
  g.winners = active.filter((p) => p.score === best).map((p) => p.id);
  if (g.winners.length === 1) {
    const w = active.find((p) => p.id === g.winners[0]);
    announceGameResult(code, 'dots', winLine(w.name, g.seats.filter((p) => p !== w).map((p) => p.name), 'Dots & Boxes', ` (${w.score} boxes)`));
  }
  for (const p of active) {
    if (g.winners.includes(p.id) && g.winners.length === 1 && g.seats.length >= 2) {
      p.wins += 1;
      // games with a bot in them are practice: they don't go on the room board
      if (!p.isBot && !g.seats.some((x) => x.isBot)) db.addLeaderboardPoint(code, 'dots', p.name, p.accountId);
    }
  }
}
// Did drawing this line complete any boxes? Marks them for `owner` and returns how many.
function dabClaimBoxes(g, kind, r, c, owner) {
  const n = g.size;
  const full = (br, bc) => br >= 0 && bc >= 0 && br < n && bc < n
    && g.h[br][bc] && g.h[br + 1][bc] && g.v[br][bc] && g.v[br][bc + 1] && g.boxes[br][bc] == null;
  const cand = kind === 'h' ? [[r - 1, c], [r, c]] : [[r, c - 1], [r, c]];
  let made = 0;
  for (const [br, bc] of cand) if (full(br, bc)) { g.boxes[br][bc] = owner; made++; }
  return made;
}
// 🤖 Valk Bot for Dots & Boxes: take a box if one is ready; otherwise don't draw a 3rd side
// (that hands the box over); if every line does, give away as little as possible.
function dabSides(g, r, c) { return (g.h[r][c] ? 1 : 0) + (g.h[r + 1][c] ? 1 : 0) + (g.v[r][c] ? 1 : 0) + (g.v[r][c + 1] ? 1 : 0); }
function dabBotPick(g) {
  const n = g.size;
  const take = []; const safe = []; const risky = [];
  const consider = (kind, r, c) => {
    const adj = kind === 'h' ? [[r - 1, c], [r, c]] : [[r, c - 1], [r, c]];
    const boxes = adj.filter(([br, bc]) => br >= 0 && bc >= 0 && br < n && bc < n);
    const sides = boxes.map(([br, bc]) => dabSides(g, br, bc));
    if (sides.some((x) => x === 3)) take.push([kind, r, c]);
    else if (sides.every((x) => x < 2)) safe.push([kind, r, c]);
    else risky.push([[kind, r, c], sides.filter((x) => x === 2).length]);
  };
  for (let r = 0; r <= n; r++) for (let c = 0; c < n; c++) if (g.h[r][c] === null) consider('h', r, c);
  for (let r = 0; r < n; r++) for (let c = 0; c <= n; c++) if (g.v[r][c] === null) consider('v', r, c);
  const pick = (list) => list[crypto.randomInt(list.length)];
  if (take.length) return pick(take);
  if (safe.length) return pick(safe);
  if (!risky.length) return null;
  const least = Math.min(...risky.map((x) => x[1]));
  return pick(risky.filter((x) => x[1] === least).map((x) => x[0]));
}
function dabMaybeBot(code, g) {
  if (g.phase !== 'playing') return;
  const bot = g.seats.find((p) => p.isBot && p.id === g.turn);
  if (!bot) return;
  const turnId = g.turn;
  setTimeout(() => {
    if (g.phase !== 'playing' || g.turn !== turnId) return;
    const mv = dabBotPick(g);
    if (!mv) return;
    dabApplyMove(code, g, bot, mv[0], mv[1], mv[2]);
    broadcastDab(code, dabState(g));
    dabMaybeBot(code, g);
  }, botThinkMs());
}
// Shared by players and the bot: draw a line, claim boxes, decide who goes next.
function dabApplyMove(code, g, me, kind, r, c) {
  const grid = kind === 'h' ? g.h : g.v;
  grid[r][c] = me.id;
  g.last = { kind, r, c, by: me.id };
  const made = dabClaimBoxes(g, kind, r, c, me.id);
  me.score += made;
  if (g.boxes.every((row) => row.every((b) => b != null))) dabFinish(code, g);
  else if (made) dabSetTurn(code, g, me.id); // finished a box: go again
  else dabNextTurn(code, g);
}

function leaveDab(ws) {
  const code = ws.dabRoom;
  if (!code) return;
  const room = rooms.get(code);
  const g = room && room.dab;
  if (g) {
    const me = g.clients.get(ws);
    g.clients.delete(ws);
    if (me) {
      clearRoomActivity(code, me.name);
      if (g.phase === 'lobby') g.seats = g.seats.filter((p) => p !== me);
      else if (g.seats.includes(me)) {
        me.left = true;
        if (g.phase === 'playing') {
          if (dabActiveSeats(g).length < 2) dabFinish(code, g);
          else if (g.turn === me.id) dabNextTurn(code, g);
        }
      }
    }
    if (g.clients.size === 0) { clearTimeout(g.turnTimer); delete room.dab; }
    else broadcastDab(code, dabState(g));
  }
  ws.dabRoom = null;
}

// ---- 🅱️ Bingo: Valk calls numbers 1–75 every few seconds; everyone has their own card. The
// first player to claim a complete row/column/diagonal (checked here against the called numbers)
// wins. The free middle square counts as called. ----
const BINGO_CALL_MS = Number(process.env.BINGO_CALL_MS) || 4500;
const BINGO_FALSE_WAIT_MS = Number(process.env.BINGO_FALSE_WAIT_MS) || 10 * 1000;
function bingoCard() {
  // column c holds 5 different numbers from c*15+1 .. c*15+15; card[r][c], middle is free (0)
  const cols = [];
  for (let c = 0; c < 5; c++) {
    const pool = Array.from({ length: 15 }, (_, i) => c * 15 + i + 1);
    for (let i = pool.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [pool[i], pool[j]] = [pool[j], pool[i]]; }
    cols.push(pool.slice(0, 5));
  }
  const card = Array.from({ length: 5 }, (_, r) => Array.from({ length: 5 }, (_, c) => cols[c][r]));
  card[2][2] = 0;
  return card;
}
// Returns the winning line ([[r,c]...]) if this card has one with only called numbers, else null.
function bingoLine(card, calledSet) {
  const ok = (r, c) => card[r][c] === 0 || calledSet.has(card[r][c]);
  const lines = [];
  for (let i = 0; i < 5; i++) {
    lines.push([0, 1, 2, 3, 4].map((c) => [i, c]));
    lines.push([0, 1, 2, 3, 4].map((r) => [r, i]));
  }
  lines.push([0, 1, 2, 3, 4].map((i) => [i, i]));
  lines.push([0, 1, 2, 3, 4].map((i) => [i, 4 - i]));
  return lines.find((line) => line.every(([r, c]) => ok(r, c))) || null;
}
function broadcastBingo(code, data) {
  const room = rooms.get(code);
  if (!room || !room.bingo) return;
  const payload = JSON.stringify(data);
  for (const client of room.bingo.players.keys()) if (client.readyState === client.OPEN) client.send(payload);
}
function bingoPlayers(g) { return [...g.players.values()].map((p) => ({ id: p.id, name: p.name, wins: p.wins })); }
function stopBingoCalling(g) { clearInterval(g.callTimer); g.callTimer = null; }
function bingoCallNext(code) {
  const room = rooms.get(code);
  const g = room && room.bingo;
  if (!g || g.phase !== 'playing') return;
  if (!g.deck.length) {
    stopBingoCalling(g);
    g.phase = 'over';
    g.winner = null;
    broadcastBingo(code, { type: 'bingo-over', winner: null, players: bingoPlayers(g) });
    return;
  }
  const n = g.deck.pop();
  g.called.push(n);
  broadcastBingo(code, { type: 'bingo-call', n, called: g.called });
}
function leaveBingo(ws) {
  const code = ws.bingoRoom;
  if (!code) return;
  const room = rooms.get(code);
  const g = room && room.bingo;
  if (g) {
    const me = g.players.get(ws);
    g.players.delete(ws);
    if (me) clearRoomActivity(code, me.name);
    if (g.players.size === 0) { stopBingoCalling(g); delete room.bingo; }
    else broadcastBingo(code, { type: 'bingo-players', players: bingoPlayers(g) });
  }
  ws.bingoRoom = null;
}

// ---- 🐍🪜 Snakes & Ladders: 2–4 players, the server rolls the dice. Land on a ladder's foot to
// climb, a snake's head to slide down. Need exactly 100 to win (overshoot bounces back). A 6
// rolls again. If someone doesn't roll within the turn time, Valk rolls for them. ----
const SL_JUMPS = { 4: 14, 9: 31, 20: 38, 28: 84, 40: 59, 51: 67, 63: 81, 71: 91, // ladders
  17: 7, 54: 34, 62: 19, 64: 60, 87: 24, 93: 73, 95: 75, 99: 78 };          // snakes
const SL_TURN_MS = Number(process.env.SL_TURN_MS) || 30 * 1000;
const SL_ROLL_GAP_MS = process.env.SL_ROLL_GAP_MS != null ? Number(process.env.SL_ROLL_GAP_MS) : 700;
const SL_MAX_PLAYERS = 4;
const SL_COLORS = ['#ff5c7a', '#3b9dff', '#34e89e', '#ffc145'];
function broadcastSl(code, data) {
  const room = rooms.get(code);
  if (!room || !room.sl) return;
  const payload = JSON.stringify(data);
  for (const client of room.sl.clients.keys()) if (client.readyState === client.OPEN) client.send(payload);
}
function slState(g) {
  return {
    type: 'sl-state', phase: g.phase, turn: g.turn, turnEndsAt: g.turnEndsAt, last: g.last, winner: g.winner,
    players: g.seats.map((p) => ({ id: p.id, name: p.name, color: p.color, pos: p.pos, wins: p.wins, left: !!p.left, bot: !!p.isBot })),
    watching: [...g.clients.values()].filter((c) => !g.seats.includes(c)).map((c) => c.name),
  };
}
function slSetTurn(code, g, id) {
  clearTimeout(g.turnTimer);
  g.turn = id;
  g.turnEndsAt = Date.now() + SL_TURN_MS;
  const bot = g.seats.find((p) => p.id === id && p.isBot);
  if (bot) {
    // 🤖 Valk Bot just rolls (a little slower than the other bots so you can watch it move)
    setTimeout(() => {
      if (g.phase !== 'playing' || g.turn !== id) return;
      slRoll(code, g, bot);
      g.last.at = Date.now();
      broadcastSl(code, slState(g));
    }, process.env.BOT_THINK_MS != null ? Number(process.env.BOT_THINK_MS) : 1400);
  }
  g.turnTimer = setTimeout(() => {
    const p = g.seats.find((x) => x.id === id);
    if (g.phase === 'playing' && g.turn === id && p) { slRoll(code, g, p, true); broadcastSl(code, slState(g)); }
  }, SL_TURN_MS);
}
function slNextTurn(code, g) {
  const order = g.seats.filter((p) => !p.left);
  if (!order.length) return;
  const i = order.findIndex((p) => p.id === g.turn);
  slSetTurn(code, g, order[(i + 1) % order.length].id);
}
function slRoll(code, g, p, auto = false) {
  const die = crypto.randomInt(1, 7);
  const from = p.pos;
  let to = from + die;
  let bounce = false;
  if (to > 100) { to = 200 - to; bounce = true; }
  const landed = to;
  let via = null;
  if (SL_JUMPS[to]) { via = SL_JUMPS[to] > to ? 'ladder' : 'snake'; to = SL_JUMPS[to]; }
  p.pos = to;
  g.rollNo = (g.rollNo || 0) + 1;
  g.last = { n: g.rollNo, by: p.id, die, from, landed, to, via, bounce, auto };
  if (to === 100) {
    clearTimeout(g.turnTimer);
    g.phase = 'over';
    g.turn = null;
    g.winner = p.id;
    p.wins += 1;
    if (g.seats.length >= 2 && !g.seats.some((x) => x.isBot)) db.addLeaderboardPoint(code, 'snakes', p.name, p.accountId);
    if (g.seats.length >= 2) announceGameResult(code, 'snakes', winLine(p.name, g.seats.filter((x) => x !== p).map((x) => x.name), 'Snakes & Ladders'));
  } else if (die === 6) slSetTurn(code, g, p.id);
  else slNextTurn(code, g);
}
function leaveSl(ws) {
  const code = ws.slRoom;
  if (!code) return;
  const room = rooms.get(code);
  const g = room && room.sl;
  if (g) {
    const me = g.clients.get(ws);
    g.clients.delete(ws);
    if (me) {
      clearRoomActivity(code, me.name);
      if (g.phase !== 'playing') g.seats = g.seats.filter((p) => p !== me);
      else if (g.seats.includes(me)) {
        me.left = true;
        const left = g.seats.filter((p) => !p.left);
        if (left.length < 2) {
          clearTimeout(g.turnTimer);
          g.phase = 'over';
          g.turn = null;
          g.winner = left[0] ? left[0].id : null;
        } else if (g.turn === me.id) slNextTurn(code, g);
      }
    }
    if (g.clients.size === 0) { clearTimeout(g.turnTimer); delete room.sl; }
    else broadcastSl(code, slState(g));
  }
  ws.slRoom = null;
}

// ---- ⚫⚪ Reversi: 2 players on an 8×8 board. Place a disc so it sandwiches the other colour in
// any straight line — those flip to yours. No legal move = you pass; neither can move = game over,
// most discs wins. The server checks and flips everything; a slow turn gets a random legal move. ----
const RV_TURN_MS = Number(process.env.RV_TURN_MS) || 60 * 1000;
const RV_DIRS = [[-1, -1], [-1, 0], [-1, 1], [0, -1], [0, 1], [1, -1], [1, 0], [1, 1]];
function rvNewBoard() {
  const b = Array.from({ length: 8 }, () => Array(8).fill(null));
  b[3][3] = 'w'; b[4][4] = 'w'; b[3][4] = 'b'; b[4][3] = 'b';
  return b;
}
function rvFlips(board, r, c, color) {
  if (board[r][c]) return [];
  const other = color === 'b' ? 'w' : 'b';
  const flips = [];
  for (const [dr, dc] of RV_DIRS) {
    const line = [];
    let y = r + dr; let x = c + dc;
    while (y >= 0 && y < 8 && x >= 0 && x < 8 && board[y][x] === other) { line.push([y, x]); y += dr; x += dc; }
    if (line.length && y >= 0 && y < 8 && x >= 0 && x < 8 && board[y][x] === color) flips.push(...line);
  }
  return flips;
}
function rvMoves(board, color) {
  const out = [];
  for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) if (rvFlips(board, r, c, color).length) out.push([r, c]);
  return out;
}
function rvCount(board) {
  let b = 0; let w = 0;
  for (const row of board) for (const v of row) { if (v === 'b') b++; else if (v === 'w') w++; }
  return { b, w };
}
function broadcastRv(code, data) {
  const room = rooms.get(code);
  if (!room || !room.rv) return;
  const payload = JSON.stringify(data);
  for (const client of room.rv.clients.keys()) if (client.readyState === client.OPEN) client.send(payload);
}
function rvState(g) {
  return {
    type: 'rv-state', phase: g.phase, board: g.board, turn: g.turn, turnEndsAt: g.turnEndsAt, last: g.last, passed: g.passed,
    count: rvCount(g.board), winner: g.winner,
    players: g.seats.map((p) => ({ id: p.id, name: p.name, color: p.color, wins: p.wins, left: !!p.left, bot: !!p.isBot })),
    watching: [...g.clients.values()].filter((c) => !g.seats.includes(c)).map((c) => c.name),
    moves: g.phase === 'playing' ? rvMoves(g.board, g.turn) : [],
  };
}
function rvEnd(code, g, forfeitBy = null) {
  clearTimeout(g.turnTimer);
  g.phase = 'over';
  const { b, w } = rvCount(g.board);
  let winColor = b > w ? 'b' : w > b ? 'w' : null;
  if (forfeitBy) winColor = forfeitBy === 'b' ? 'w' : 'b';
  g.winner = winColor;
  g.turn = null;
  const wp = winColor && g.seats.find((p) => p.color === winColor);
  if (wp) {
    wp.wins += 1;
    // games against the bot are practice: they don't go on the room board
    if (!g.seats.some((p) => p.isBot)) db.addLeaderboardPoint(code, 'reversi', wp.name, wp.accountId);
    const { b: nb, w: nw } = rvCount(g.board);
    announceGameResult(code, 'reversi', winLine(wp.name, g.seats.filter((p) => p !== wp).map((p) => p.name), 'Reversi', forfeitBy ? '' : ` (${Math.max(nb, nw)}–${Math.min(nb, nw)})`));
  }
}
function rvSetTurn(code, g, color) {
  clearTimeout(g.turnTimer);
  g.turn = color;
  g.turnEndsAt = Date.now() + RV_TURN_MS;
  g.turnTimer = setTimeout(() => {
    if (g.phase !== 'playing' || g.turn !== color) return;
    const moves = rvMoves(g.board, color);
    if (moves.length) { const [r, c] = moves[crypto.randomInt(moves.length)]; rvPlace(code, g, r, c, true); }
    broadcastRv(code, rvState(g));
    rvMaybeBot(code, g);
  }, RV_TURN_MS);
}
// After a move: the other colour plays next if it can; otherwise they pass; if nobody can, it's over.
function rvAdvance(code, g, justMoved) {
  const other = justMoved === 'b' ? 'w' : 'b';
  g.passed = null;
  if (rvMoves(g.board, other).length) rvSetTurn(code, g, other);
  else if (rvMoves(g.board, justMoved).length) { g.passed = other; rvSetTurn(code, g, justMoved); }
  else rvEnd(code, g);
}
function rvPlace(code, g, r, c, auto = false) {
  const color = g.turn;
  const flips = rvFlips(g.board, r, c, color);
  if (!flips.length) return false;
  g.board[r][c] = color;
  for (const [y, x] of flips) g.board[y][x] = color;
  g.last = { r, c, color, flips, auto };
  rvAdvance(code, g, color);
  return true;
}
// How long the bots in the board games "think" before moving (env: tests only).
function botThinkMs() { return process.env.BOT_THINK_MS != null ? Number(process.env.BOT_THINK_MS) : 700 + crypto.randomInt(700); }
// 🤖 Valk Bot for Reversi: corners are gold, squares next to an empty corner are risky,
// edges are good, otherwise flip as many as possible (plus a little randomness).
const RV_WEIGHTS = [
  [100, -20, 10, 5, 5, 10, -20, 100], [-20, -40, -2, -2, -2, -2, -40, -20], [10, -2, 2, 1, 1, 2, -2, 10], [5, -2, 1, 0, 0, 1, -2, 5],
  [5, -2, 1, 0, 0, 1, -2, 5], [10, -2, 2, 1, 1, 2, -2, 10], [-20, -40, -2, -2, -2, -2, -40, -20], [100, -20, 10, 5, 5, 10, -20, 100],
];
function rvBotPick(board, color) {
  let best = null; let bestScore = -Infinity;
  for (const [r, c] of rvMoves(board, color)) {
    const score = RV_WEIGHTS[r][c] * 3 + rvFlips(board, r, c, color).length + Math.random() * 2;
    if (score > bestScore) { bestScore = score; best = [r, c]; }
  }
  return best;
}
function rvMaybeBot(code, g) {
  if (g.phase !== 'playing') return;
  const bot = g.seats.find((p) => p.isBot && p.color === g.turn);
  if (!bot) return;
  const turnColor = g.turn;
  setTimeout(() => {
    if (g.phase !== 'playing' || g.turn !== turnColor) return;
    const mv = rvBotPick(g.board, turnColor);
    if (mv) rvPlace(code, g, mv[0], mv[1]);
    broadcastRv(code, rvState(g));
    rvMaybeBot(code, g); // the bot may go again if the human had to pass
  }, botThinkMs());
}

function leaveRv(ws) {
  const code = ws.rvRoom;
  if (!code) return;
  const room = rooms.get(code);
  const g = room && room.rv;
  if (g) {
    const me = g.clients.get(ws);
    g.clients.delete(ws);
    if (me) {
      clearRoomActivity(code, me.name);
      if (g.phase !== 'playing') g.seats = g.seats.filter((p) => p !== me);
      else if (g.seats.includes(me)) { me.left = true; rvEnd(code, g, me.color); }
    }
    if (g.clients.size === 0) { clearTimeout(g.turnTimer); delete room.rv; }
    else broadcastRv(code, rvState(g));
  }
  ws.rvRoom = null;
}

// ---- 🚢 Battleship: 2 players. Ships are placed randomly (Shuffle until you like it), then you
// take turns firing at the other grid. The server keeps each fleet secret — you only learn hit /
// miss, and a ship's cells once it's sunk. A slow turn fires a random shot. ----
const BS_SIZE = 10;
const BS_SHIPS = [['Carrier', 5], ['Battleship', 4], ['Cruiser', 3], ['Submarine', 3], ['Destroyer', 2]];
const BS_TURN_MS = Number(process.env.BS_TURN_MS) || 45 * 1000;
function bsPlaceFleet() {
  for (let attempt = 0; attempt < 200; attempt++) {
    const taken = new Set();
    const ships = [];
    let ok = true;
    for (const [name, len] of BS_SHIPS) {
      let placed = false;
      for (let t = 0; t < 200 && !placed; t++) {
        const horiz = crypto.randomInt(2) === 0;
        const r = crypto.randomInt(horiz ? BS_SIZE : BS_SIZE - len + 1);
        const c = crypto.randomInt(horiz ? BS_SIZE - len + 1 : BS_SIZE);
        const cells = Array.from({ length: len }, (_, i) => (horiz ? [r, c + i] : [r + i, c]));
        // ships don't touch each other (not even corners) — easier to read for kids
        const near = cells.some(([y, x]) => { for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) if (taken.has(`${y + dy},${x + dx}`)) return true; return false; });
        if (near) continue;
        cells.forEach(([y, x]) => taken.add(`${y},${x}`));
        ships.push({ name, cells, hits: 0 });
        placed = true;
      }
      if (!placed) { ok = false; break; }
    }
    if (ok) return ships;
  }
  throw new Error('could not place fleet');
}
function bsShipAt(p, r, c) { return p.ships.find((sh) => sh.cells.some(([y, x]) => y === r && x === c)); }
function bsSendState(g) {
  for (const [client, me] of g.clients) {
    if (client.readyState !== client.OPEN) continue;
    const seated = g.seats.includes(me);
    const opp = seated ? g.seats.find((p) => p !== me) : null;
    const view = (p, revealShips) => p && ({
      id: p.id, name: p.name, wins: p.wins, ready: p.ready, left: !!p.left, bot: !!p.isBot,
      shotsTaken: p.shotsAt, // shots fired AT this player: [{r,c,hit}]
      sunk: p.ships.filter((sh) => sh.hits >= sh.cells.length).map((sh) => ({ name: sh.name, cells: sh.cells })),
      shipsLeft: p.ships.filter((sh) => sh.hits < sh.cells.length).length,
      ships: revealShips ? p.ships.map((sh) => ({ name: sh.name, cells: sh.cells })) : undefined,
    });
    const over = g.phase === 'over';
    client.send(JSON.stringify({
      type: 'bs-state', phase: g.phase, turn: g.turn, turnEndsAt: g.turnEndsAt, last: g.last, winner: g.winner,
      youId: me.id, seated,
      me: seated ? view(me, true) : null,
      opp: seated ? view(opp, over) : null,
      players: g.seats.map((p) => view(p, over)), // for watchers (fleets only shown at the end)
      watching: [...g.clients.values()].filter((c) => !g.seats.includes(c)).map((c) => c.name),
      lobby: g.phase === 'lobby' || g.phase === 'over' ? g.seats.map((p) => p.name) : undefined,
      hasBot: g.seats.some((p) => p.isBot),
    }));
  }
}
function bsSetTurn(code, g, id) {
  clearTimeout(g.turnTimer);
  g.turn = id;
  g.turnEndsAt = Date.now() + BS_TURN_MS;
  g.turnTimer = setTimeout(() => {
    if (g.phase !== 'battle' || g.turn !== id) return;
    const shooter = g.seats.find((p) => p.id === id);
    const target = g.seats.find((p) => p.id !== id);
    const free = [];
    for (let r = 0; r < BS_SIZE; r++) for (let c = 0; c < BS_SIZE; c++) if (!target.shotsAt.some((s) => s.r === r && s.c === c)) free.push([r, c]);
    if (free.length) { const [r, c] = free[crypto.randomInt(free.length)]; bsFire(code, g, shooter, r, c, true); }
    bsSendState(g);
    bsMaybeBot(code, g);
  }, BS_TURN_MS);
}
function bsFire(code, g, shooter, r, c, auto = false) {
  const target = g.seats.find((p) => p !== shooter);
  if (target.shotsAt.some((s) => s.r === r && s.c === c)) return false;
  const ship = bsShipAt(target, r, c);
  const hit = !!ship;
  target.shotsAt.push({ r, c, hit });
  let sunk = null;
  if (ship) { ship.hits += 1; if (ship.hits >= ship.cells.length) sunk = ship.name; }
  g.last = { by: shooter.id, r, c, hit, sunk, auto };
  if (target.ships.every((sh) => sh.hits >= sh.cells.length)) {
    clearTimeout(g.turnTimer);
    g.phase = 'over';
    g.turn = null;
    g.winner = shooter.id;
    shooter.wins += 1;
    if (!g.seats.some((p) => p.isBot)) db.addLeaderboardPoint(code, 'battleship', shooter.name, shooter.accountId);
    announceGameResult(code, 'battleship', winLine(shooter.name, [target.name], 'Battleship'));
  } else bsSetTurn(code, g, target.id);
  return true;
}
// 🤖 Valk Bot for Battleship: "hunt" on a checkerboard until it hits something, then "target"
// the squares around its unsunk hits (following the line once it has two in a row).
function bsBotPick(target) {
  const shot = new Map(target.shotsAt.map((x) => [`${x.r},${x.c}`, x.hit]));
  const sunk = new Set();
  for (const sh of target.ships) if (sh.hits >= sh.cells.length) for (const [r, c] of sh.cells) sunk.add(`${r},${c}`);
  const open = (r, c) => r >= 0 && c >= 0 && r < BS_SIZE && c < BS_SIZE && !shot.has(`${r},${c}`);
  const hits = target.shotsAt.filter((x) => x.hit && !sunk.has(`${x.r},${x.c}`));
  const pick = (list) => list[crypto.randomInt(list.length)];
  if (hits.length) {
    const inLine = [];
    const around = [];
    for (const h of hits) {
      for (const [dr, dc] of [[0, 1], [0, -1], [1, 0], [-1, 0]]) {
        if (!open(h.r + dr, h.c + dc)) continue;
        // a hit on the other side means this continues a line of hits
        if (shot.get(`${h.r - dr},${h.c - dc}`) === true && !sunk.has(`${h.r - dr},${h.c - dc}`)) inLine.push([h.r + dr, h.c + dc]);
        else around.push([h.r + dr, h.c + dc]);
      }
    }
    if (inLine.length) return pick(inLine);
    if (around.length) return pick(around);
  }
  const parity = [];
  const any = [];
  for (let r = 0; r < BS_SIZE; r++) for (let c = 0; c < BS_SIZE; c++) if (open(r, c)) { any.push([r, c]); if ((r + c) % 2 === 0) parity.push([r, c]); }
  return parity.length ? pick(parity) : any.length ? pick(any) : null;
}
function bsMaybeBot(code, g) {
  if (g.phase !== 'battle') return;
  const bot = g.seats.find((p) => p.isBot && p.id === g.turn);
  if (!bot) return;
  const turnId = g.turn;
  setTimeout(() => {
    if (g.phase !== 'battle' || g.turn !== turnId) return;
    const target = g.seats.find((p) => p !== bot);
    const mv = bsBotPick(target);
    if (mv) bsFire(code, g, bot, mv[0], mv[1]);
    bsSendState(g);
    bsMaybeBot(code, g);
  }, botThinkMs());
}

function leaveBs(ws) {
  const code = ws.bsRoom;
  if (!code) return;
  const room = rooms.get(code);
  const g = room && room.bs;
  if (g) {
    const me = g.clients.get(ws);
    g.clients.delete(ws);
    if (me) {
      clearRoomActivity(code, me.name);
      if (g.phase === 'lobby' || g.phase === 'over') g.seats = g.seats.filter((p) => p !== me);
      else if (g.seats.includes(me)) {
        me.left = true;
        clearTimeout(g.turnTimer);
        const other = g.seats.find((p) => p !== me);
        g.phase = 'over';
        g.turn = null;
        g.winner = other ? other.id : null;
        if (other && g.wasBattle) {
          other.wins += 1;
          if (!g.seats.some((p) => p.isBot)) db.addLeaderboardPoint(code, 'battleship', other.name, other.accountId);
        }
      }
    }
    if (g.clients.size === 0) { clearTimeout(g.turnTimer); delete room.bs; }
    else bsSendState(g);
  }
  ws.bsRoom = null;
}

// ---- 🔴⚫ Checkers: 2 players (or vs Valk Bot) on the dark squares. Captures are compulsory;
// after a capture the same piece keeps jumping if it can; reaching the far row makes a king (and
// ends the turn). Red starts at the bottom and moves first. 40 moves in a row without a capture
// is a draw. The server checks every step. ----
const CK_TURN_MS = Number(process.env.CK_TURN_MS) || 90 * 1000;
function ckNewBoard() {
  const b = Array(64).fill(null);
  for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) {
    if ((r + c) % 2 !== 1) continue;
    if (r < 3) b[r * 8 + c] = { c: 'b', k: false };
    else if (r > 4) b[r * 8 + c] = { c: 'r', k: false };
  }
  return b;
}
function ckDirs(piece) { return piece.k ? [[-1, -1], [-1, 1], [1, -1], [1, 1]] : piece.c === 'r' ? [[-1, -1], [-1, 1]] : [[1, -1], [1, 1]]; }
function ckIn(r, c) { return r >= 0 && r < 8 && c >= 0 && c < 8; }
function ckJumpsFrom(b, r, c) {
  const p = b[r * 8 + c]; if (!p) return [];
  const out = [];
  for (const [dr, dc] of ckDirs(p)) {
    const mr = r + dr, mc = c + dc, tr = r + 2 * dr, tc = c + 2 * dc;
    if (!ckIn(tr, tc)) continue;
    const mid = b[mr * 8 + mc];
    if (mid && mid.c !== p.c && !b[tr * 8 + tc]) out.push({ from: [r, c], to: [tr, tc], cap: [mr, mc] });
  }
  return out;
}
function ckStepsFrom(b, r, c) {
  const p = b[r * 8 + c]; if (!p) return [];
  const out = [];
  for (const [dr, dc] of ckDirs(p)) { const tr = r + dr, tc = c + dc; if (ckIn(tr, tc) && !b[tr * 8 + tc]) out.push({ from: [r, c], to: [tr, tc] }); }
  return out;
}
// Legal single steps for `color` right now (respecting compulsory capture / a piece that must keep jumping).
function ckLegal(b, color, mustFrom = null) {
  if (mustFrom) return ckJumpsFrom(b, mustFrom[0], mustFrom[1]);
  let jumps = [];
  const steps = [];
  for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) {
    const p = b[r * 8 + c];
    if (!p || p.c !== color) continue;
    jumps = jumps.concat(ckJumpsFrom(b, r, c));
    if (!jumps.length) steps.push(...ckStepsFrom(b, r, c));
  }
  return jumps.length ? jumps : steps;
}
// Apply one step to a copy; returns { board, crowned, more } (more = the piece must jump again).
function ckApply(b, mv) {
  const nb = b.map((x) => (x ? { ...x } : null));
  const p = nb[mv.from[0] * 8 + mv.from[1]];
  nb[mv.from[0] * 8 + mv.from[1]] = null;
  nb[mv.to[0] * 8 + mv.to[1]] = p;
  if (mv.cap) nb[mv.cap[0] * 8 + mv.cap[1]] = null;
  let crowned = false;
  if (!p.k && ((p.c === 'r' && mv.to[0] === 0) || (p.c === 'b' && mv.to[0] === 7))) { p.k = true; crowned = true; }
  const more = !!mv.cap && !crowned && ckJumpsFrom(nb, mv.to[0], mv.to[1]).length > 0;
  return { board: nb, crowned, more };
}
// Every complete turn (chains of jumps followed to the end) for the bot.
function ckTurns(b, color, mustFrom = null) {
  const out = [];
  const walk = (board, path, from) => {
    const moves = ckLegal(board, color, from);
    if (!moves.length) { if (path.length) out.push({ path, board }); return; }
    for (const mv of moves) {
      const res = ckApply(board, mv);
      if (res.more) walk(res.board, path.concat([mv]), mv.to);
      else out.push({ path: path.concat([mv]), board: res.board });
    }
  };
  walk(b, [], mustFrom);
  return out;
}
function ckCount(b) { let r = 0, k = 0; for (const p of b) if (p) { if (p.c === 'r') r++; else k++; } return { r, b: k }; }
function ckEval(b, color) {
  let s = 0;
  for (let i = 0; i < 64; i++) {
    const p = b[i]; if (!p) continue;
    const row = Math.floor(i / 8);
    let v = p.k ? 1.7 : 1 + (p.c === 'r' ? 7 - row : row) * 0.04;
    if (!p.k && ((p.c === 'r' && row === 7) || (p.c === 'b' && row === 0))) v += 0.1; // keep the back row
    s += p.c === color ? v : -v;
  }
  return s;
}
function ckBotTurn(b, color, mustFrom) {
  const them = color === 'r' ? 'b' : 'r';
  let best = []; let bestScore = -Infinity;
  for (const t of ckTurns(b, color, mustFrom)) {
    const replies = ckTurns(t.board, them);
    let score;
    if (!replies.length) score = 1000;
    else { score = Infinity; for (const rp of replies) score = Math.min(score, ckEval(rp.board, color)); }
    score += Math.random() * 0.1;
    if (score > bestScore + 0.001) { bestScore = score; best = [t]; } else if (Math.abs(score - bestScore) <= 0.001) best.push(t);
  }
  return best.length ? best[crypto.randomInt(best.length)] : null;
}
function broadcastCk(code, data) {
  const room = rooms.get(code);
  if (!room || !room.ck) return;
  const payload = JSON.stringify(data);
  for (const client of room.ck.clients.keys()) if (client.readyState === client.OPEN) client.send(payload);
}
function ckState(g) {
  return {
    type: 'ck-state', phase: g.phase, board: g.board, turn: g.turn, mustFrom: g.mustFrom, turnEndsAt: g.turnEndsAt, last: g.last,
    winner: g.winner, count: ckCount(g.board), quiet: g.quiet,
    moves: g.phase === 'playing' ? ckLegal(g.board, g.turn, g.mustFrom) : [],
    players: g.seats.map((p) => ({ id: p.id, name: p.name, color: p.color, wins: p.wins, bot: !!p.isBot, left: !!p.left })),
    watching: [...g.clients.values()].filter((c) => !g.seats.includes(c)).map((c) => c.name),
    hasBot: g.seats.some((p) => p.isBot),
  };
}
function ckEnd(code, g, winnerColor) {
  clearTimeout(g.turnTimer);
  g.phase = 'over';
  g.turn = null;
  g.mustFrom = null;
  g.winner = winnerColor; // 'r' | 'b' | 'draw'
  const wp = g.seats.find((p) => p.color === winnerColor);
  if (wp) {
    wp.wins += 1;
    if (!g.seats.some((p) => p.isBot)) db.addLeaderboardPoint(code, 'checkers', wp.name, wp.accountId);
    announceGameResult(code, 'checkers', winLine(wp.name, g.seats.filter((p) => p !== wp).map((p) => p.name), 'Checkers'));
  }
}
function ckSetTurn(code, g, color) {
  clearTimeout(g.turnTimer);
  g.turn = color;
  g.turnEndsAt = Date.now() + CK_TURN_MS;
  if (!ckLegal(g.board, color, g.mustFrom).length) { ckEnd(code, g, color === 'r' ? 'b' : 'r'); return; } // no moves = you lose
  g.turnTimer = setTimeout(() => {
    if (g.phase !== 'playing' || g.turn !== color) return;
    const t = ckTurns(g.board, color, g.mustFrom);
    if (t.length) ckDoTurn(code, g, color, t[crypto.randomInt(t.length)].path, true);
    broadcastCk(code, ckState(g));
    ckMaybeBot(code, g);
  }, CK_TURN_MS);
}
// Play one step; returns false if it's not allowed.
function ckStep(code, g, color, mv, auto = false) {
  const legal = ckLegal(g.board, color, g.mustFrom).find((x) => x.from[0] === mv.from[0] && x.from[1] === mv.from[1] && x.to[0] === mv.to[0] && x.to[1] === mv.to[1]);
  if (!legal) return false;
  const res = ckApply(g.board, legal);
  g.board = res.board;
  g.last = { from: legal.from, to: legal.to, cap: legal.cap || null, color, auto };
  g.quiet = legal.cap ? 0 : g.quiet + 1;
  const { r, b } = ckCount(g.board);
  if (!r || !b) { ckEnd(code, g, r ? 'r' : 'b'); return true; }
  if (g.quiet >= 80) { ckEnd(code, g, 'draw'); return true; } // 40 moves each without a capture
  if (res.more) { g.mustFrom = legal.to; ckSetTurn(code, g, color); } else { g.mustFrom = null; ckSetTurn(code, g, color === 'r' ? 'b' : 'r'); }
  return true;
}
function ckDoTurn(code, g, color, path, auto = false) {
  for (const mv of path) { if (g.phase !== 'playing' || g.turn !== color) break; ckStep(code, g, color, mv, auto); }
}
function ckMaybeBot(code, g) {
  if (g.phase !== 'playing') return;
  const bot = g.seats.find((p) => p.isBot && p.color === g.turn);
  if (!bot) return;
  const color = g.turn;
  setTimeout(() => {
    if (g.phase !== 'playing' || g.turn !== color) return;
    const t = ckBotTurn(g.board, color, g.mustFrom);
    if (t) ckDoTurn(code, g, color, t.path);
    broadcastCk(code, ckState(g));
    ckMaybeBot(code, g);
  }, botThinkMs());
}
function leaveCk(ws) {
  const code = ws.ckRoom;
  if (!code) return;
  const room = rooms.get(code);
  const g = room && room.ck;
  if (g) {
    const me = g.clients.get(ws);
    g.clients.delete(ws);
    if (me) {
      clearRoomActivity(code, me.name);
      if (g.phase !== 'playing') g.seats = g.seats.filter((p) => p !== me);
      else if (g.seats.includes(me)) { me.left = true; ckEnd(code, g, me.color === 'r' ? 'b' : 'r'); }
    }
    if (g.clients.size === 0) { clearTimeout(g.turnTimer); delete room.ck; }
    else broadcastCk(code, ckState(g));
  }
  ws.ckRoom = null;
}

// ---- 🥣 Mancala (Kalah): 2 players or vs Valk Bot. Pits 0–5 are player A's (store 6), 7–12
// player B's (store 13). Pick one of your pits; its seeds are sown one per pit counter-clockwise
// (skipping the other player's store). Last seed in your store = another turn; last seed in an
// empty pit on your side = capture it plus the seeds opposite. When one side is empty the game
// ends and the other side's seeds go to its owner. ----
const MC_TURN_MS = Number(process.env.MC_TURN_MS) || 60 * 1000;
function mcNewBoard() { const b = Array(14).fill(4); b[6] = 0; b[13] = 0; return b; }
function mcPits(side) { return side === 0 ? [0, 1, 2, 3, 4, 5] : [7, 8, 9, 10, 11, 12]; }
function mcStore(side) { return side === 0 ? 6 : 13; }
// Returns { board, again, over, captured } — doesn't touch the original board.
function mcSow(board, side, pit) {
  const b = board.slice();
  let seeds = b[pit];
  b[pit] = 0;
  let i = pit;
  const skip = mcStore(1 - side);
  while (seeds > 0) { i = (i + 1) % 14; if (i === skip) continue; b[i]++; seeds--; }
  let again = i === mcStore(side);
  let captured = 0;
  if (!again && mcPits(side).includes(i) && b[i] === 1 && b[12 - i] > 0) {
    captured = b[12 - i] + 1;
    b[mcStore(side)] += captured;
    b[i] = 0; b[12 - i] = 0;
  }
  let over = false;
  if (mcPits(0).every((x) => !b[x]) || mcPits(1).every((x) => !b[x])) {
    over = true; again = false;
    for (const sd of [0, 1]) for (const x of mcPits(sd)) { b[mcStore(sd)] += b[x]; b[x] = 0; }
  }
  return { board: b, again, over, captured };
}
function mcMoves(b, side) { return mcPits(side).filter((x) => b[x] > 0); }
function mcSearch(b, side, me, depth) {
  const moves = mcMoves(b, side);
  if (depth === 0 || !moves.length) return b[mcStore(me)] - b[mcStore(1 - me)];
  let best = side === me ? -Infinity : Infinity;
  for (const pit of moves) {
    const r = mcSow(b, side, pit);
    const v = r.over ? (r.board[mcStore(me)] - r.board[mcStore(1 - me)]) * 10 : mcSearch(r.board, r.again ? side : 1 - side, me, depth - 1);
    best = side === me ? Math.max(best, v) : Math.min(best, v);
  }
  return best;
}
function mcBotPick(b, side) {
  let best = []; let bestV = -Infinity;
  for (const pit of mcMoves(b, side)) {
    const r = mcSow(b, side, pit);
    const v = (r.over ? (r.board[mcStore(side)] - r.board[mcStore(1 - side)]) * 10 : mcSearch(r.board, r.again ? side : 1 - side, side, 4)) + Math.random() * 0.3;
    if (v > bestV) { bestV = v; best = [pit]; }
  }
  return best[0];
}
function broadcastMc(code, data) {
  const room = rooms.get(code);
  if (!room || !room.mc) return;
  const payload = JSON.stringify(data);
  for (const client of room.mc.clients.keys()) if (client.readyState === client.OPEN) client.send(payload);
}
function mcState(g) {
  return {
    type: 'mc-state', phase: g.phase, board: g.board, turn: g.turn, turnEndsAt: g.turnEndsAt, last: g.last, winner: g.winner,
    players: g.seats.map((p) => ({ id: p.id, name: p.name, side: p.side, wins: p.wins, bot: !!p.isBot, left: !!p.left })),
    watching: [...g.clients.values()].filter((c) => !g.seats.includes(c)).map((c) => c.name),
    hasBot: g.seats.some((p) => p.isBot),
  };
}
function mcEnd(code, g, forfeitSide = null) {
  clearTimeout(g.turnTimer);
  g.phase = 'over';
  g.turn = null;
  const a = g.board[6], b = g.board[13];
  let win = a > b ? 0 : b > a ? 1 : 'draw';
  if (forfeitSide !== null) win = 1 - forfeitSide;
  g.winner = win;
  const wp = g.seats.find((p) => p.side === win);
  if (wp) {
    wp.wins += 1;
    if (!g.seats.some((p) => p.isBot)) db.addLeaderboardPoint(code, 'mancala', wp.name, wp.accountId);
    announceGameResult(code, 'mancala', winLine(wp.name, g.seats.filter((p) => p !== wp).map((p) => p.name), 'Mancala', forfeitSide === null ? ` (${Math.max(a, b)}–${Math.min(a, b)})` : ''));
  }
}
function mcSetTurn(code, g, side) {
  clearTimeout(g.turnTimer);
  g.turn = side;
  g.turnEndsAt = Date.now() + MC_TURN_MS;
  g.turnTimer = setTimeout(() => {
    if (g.phase !== 'playing' || g.turn !== side) return;
    const moves = mcMoves(g.board, side);
    if (moves.length) mcPlay(code, g, side, moves[crypto.randomInt(moves.length)], true);
    broadcastMc(code, mcState(g));
    mcMaybeBot(code, g);
  }, MC_TURN_MS);
}
function mcPlay(code, g, side, pit, auto = false) {
  if (!mcPits(side).includes(pit) || !g.board[pit]) return false;
  const r = mcSow(g.board, side, pit);
  g.board = r.board;
  g.n = (g.n || 0) + 1;
  g.last = { n: g.n, side, pit, again: r.again, captured: r.captured, auto };
  if (r.over) mcEnd(code, g);
  else mcSetTurn(code, g, r.again ? side : 1 - side);
  return true;
}
function mcMaybeBot(code, g) {
  if (g.phase !== 'playing') return;
  const bot = g.seats.find((p) => p.isBot && p.side === g.turn);
  if (!bot) return;
  const side = g.turn;
  const n = g.n;
  setTimeout(() => {
    if (g.phase !== 'playing' || g.turn !== side || g.n !== n) return;
    mcPlay(code, g, side, mcBotPick(g.board, side));
    broadcastMc(code, mcState(g));
    mcMaybeBot(code, g);
  }, botThinkMs());
}
function leaveMc(ws) {
  const code = ws.mcRoom;
  if (!code) return;
  const room = rooms.get(code);
  const g = room && room.mc;
  if (g) {
    const me = g.clients.get(ws);
    g.clients.delete(ws);
    if (me) {
      clearRoomActivity(code, me.name);
      if (g.phase !== 'playing') g.seats = g.seats.filter((p) => p !== me);
      else if (g.seats.includes(me)) { me.left = true; mcEnd(code, g, me.side); }
    }
    if (g.clients.size === 0) { clearTimeout(g.turnTimer); delete room.mc; }
    else broadcastMc(code, mcState(g));
  }
  ws.mcRoom = null;
}

// ---- ☃️ Snowball Duel: each round both players secretly pick a lane to STAND in and a lane to
// THROW at (left / middle / right). Your snowball hits if it goes where they're standing. Both
// can hit in the same round. First to 3 hits wins (if both reach 3 together, keep going until
// someone is ahead). Picks are hidden until both are in; a round auto-picks after SB_ROUND_MS.
const SB_ROUND_MS = Number(process.env.SB_ROUND_MS) || 20000;
const SB_TARGET = 3;
function broadcastSb(code, data) {
  const room = rooms.get(code);
  if (!room || !room.sb) return;
  const payload = JSON.stringify(data);
  for (const client of room.sb.clients.keys()) if (client.readyState === client.OPEN) client.send(payload);
}
function sbState(g) {
  return {
    type: 'sb-state', phase: g.phase, round: g.round, roundEndsAt: g.roundEndsAt, last: g.last, winner: g.winner,
    players: g.seats.map((p) => ({ id: p.id, name: p.name, hits: p.hits || 0, wins: p.wins, bot: !!p.isBot, left: !!p.left, ready: !!(g.picks && g.picks.has(p.id)) })),
    watching: [...g.clients.values()].filter((c) => !g.seats.includes(c)).map((c) => c.name),
    hasBot: g.seats.some((p) => p.isBot),
  };
}
// Valk Bot remembers which lanes you like and leans the other way (with plenty of randomness).
function sbBotPick(g, bot) {
  const opp = g.seats.find((p) => p !== bot);
  const hist = (opp && opp.history) || [];
  const standCount = [1, 1, 1]; const throwCount = [1, 1, 1];
  for (const h of hist.slice(-8)) { standCount[h.stand] += 1; throwCount[h.throw] += 1; }
  const weighted = (w) => { const t = w.reduce((a, b) => a + b, 0); let r = Math.random() * t; for (let i = 0; i < 3; i++) { r -= w[i]; if (r <= 0) return i; } return 2; };
  const throwAt = Math.random() < 0.6 ? weighted(standCount) : crypto.randomInt(3);
  const stand = Math.random() < 0.6 ? weighted(throwCount.map((c) => 1 / c)) : crypto.randomInt(3);
  return { throw: throwAt, stand };
}
function sbStartRound(code, g) {
  clearTimeout(g.roundTimer);
  g.round += 1;
  g.picks = new Map();
  g.roundEndsAt = Date.now() + SB_ROUND_MS;
  const round = g.round;
  for (const bot of g.seats.filter((p) => p.isBot)) {
    setTimeout(() => {
      if (g.phase !== 'playing' || g.round !== round || g.picks.has(bot.id)) return;
      g.picks.set(bot.id, sbBotPick(g, bot));
      if (!sbMaybeResolve(code, g)) broadcastSb(code, sbState(g));
    }, botThinkMs());
  }
  g.roundTimer = setTimeout(() => {
    if (g.phase !== 'playing' || g.round !== round) return;
    for (const p of g.seats) if (!g.picks.has(p.id)) g.picks.set(p.id, { throw: crypto.randomInt(3), stand: crypto.randomInt(3), auto: true });
    sbMaybeResolve(code, g);
  }, SB_ROUND_MS);
}
// Returns true when it resolved the round (and already broadcast the new state).
function sbMaybeResolve(code, g) {
  if (g.phase !== 'playing' || g.seats.some((p) => !g.picks.has(p.id))) return false;
  clearTimeout(g.roundTimer);
  const [a, b] = g.seats;
  const pa = g.picks.get(a.id); const pb = g.picks.get(b.id);
  const aHit = pa.throw === pb.stand; const bHit = pb.throw === pa.stand;
  if (aHit) a.hits += 1;
  if (bHit) b.hits += 1;
  a.history = (a.history || []).concat([{ throw: pa.throw, stand: pa.stand }]).slice(-12);
  b.history = (b.history || []).concat([{ throw: pb.throw, stand: pb.stand }]).slice(-12);
  g.last = { round: g.round, picks: [{ id: a.id, ...pa, hit: aHit }, { id: b.id, ...pb, hit: bHit }] };
  if (Math.max(a.hits, b.hits) >= SB_TARGET && a.hits !== b.hits) sbEnd(code, g, a.hits > b.hits ? a : b);
  else sbStartRound(code, g);
  broadcastSb(code, sbState(g));
  return true;
}
function sbEnd(code, g, winner, forfeit = false) {
  clearTimeout(g.roundTimer);
  g.phase = 'over';
  g.winner = winner ? winner.id : null;
  if (!winner) return;
  winner.wins += 1;
  if (!g.seats.some((p) => p.isBot)) db.addLeaderboardPoint(code, 'snowball', winner.name, winner.accountId);
  const loser = g.seats.find((p) => p !== winner);
  announceGameResult(code, 'snowball', winLine(winner.name, loser ? [loser.name] : [], 'Snowball Duel', forfeit ? '' : ` (${winner.hits}–${loser ? loser.hits : 0})`));
}
function leaveSb(ws) {
  const code = ws.sbRoom;
  if (!code) return;
  const room = rooms.get(code);
  const g = room && room.sb;
  if (g) {
    const me = g.clients.get(ws);
    g.clients.delete(ws);
    if (me) {
      clearRoomActivity(code, me.name);
      if (g.phase !== 'playing') g.seats = g.seats.filter((p) => p !== me);
      else if (g.seats.includes(me)) { me.left = true; sbEnd(code, g, g.seats.find((p) => p !== me), true); }
    }
    if (g.clients.size === 0) { clearTimeout(g.roundTimer); delete room.sb; }
    else broadcastSb(code, sbState(g));
  }
  ws.sbRoom = null;
}

// ---- 🔠 Word Hunt: everyone in the room gets the same 4×4 letter grid for 2 minutes and traces
// words through touching letters (each tile once per word). Words must be 3+ letters and in the
// dictionary (data/wordhunt-words.txt, a filtered SCOWL list — see its LICENSE file). Longer
// words score more; at the end, words only you found score a bonus. ----
const WH_ROUND_MS = Number(process.env.WH_ROUND_MS) || 120 * 1000;
const WH_COUNTDOWN_MS = Number(process.env.WH_COUNTDOWN_MS) || 3000;
let WH_WORDS = new Set();
let WH_PREFIXES = new Set();
try {
  for (const w of fs.readFileSync(path.join(__dirname, 'data', 'wordhunt-words.txt'), 'utf8').split('\n')) {
    if (!w) continue;
    WH_WORDS.add(w);
    for (let i = 1; i < w.length; i++) WH_PREFIXES.add(w.slice(0, i));
  }
} catch (err) { console.log('Word Hunt dictionary missing — the game is off:', err.message); }
const WH_LETTERS = 'eeeeeeeeeeaaaaaaaaiiiiiiiooooooonnnnnnrrrrrrttttttllllssssssuuuuddddgggbbccmmppffhhvvwwyykjxz';
function whScore(word) { return word.length <= 4 ? 1 : word.length === 5 ? 2 : word.length === 6 ? 3 : word.length === 7 ? 5 : 11; }
function whNeighbours(i) { const r = Math.floor(i / 4), c = i % 4; const out = []; for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) { if (!dr && !dc) continue; const y = r + dr, x = c + dc; if (y >= 0 && y < 4 && x >= 0 && x < 4) out.push(y * 4 + x); } return out; }
function whSolve(grid) {
  const found = new Set();
  const walk = (i, used, str) => {
    const s2 = str + grid[i];
    if (!WH_PREFIXES.has(s2) && !WH_WORDS.has(s2)) return;
    if (s2.length >= 3 && WH_WORDS.has(s2)) found.add(s2);
    used.add(i);
    for (const n of whNeighbours(i)) if (!used.has(n)) walk(n, used, s2);
    used.delete(i);
  };
  for (let i = 0; i < 16; i++) walk(i, new Set(), '');
  return found;
}
function whNewGrid() {
  let best = null;
  for (let tries = 0; tries < 40; tries++) {
    const grid = Array.from({ length: 16 }, () => WH_LETTERS[crypto.randomInt(WH_LETTERS.length)]);
    const words = whSolve(grid);
    if (!best || words.size > best.words.size) best = { grid, words };
    if (words.size >= 40) break;
  }
  return best;
}
function whPathOk(grid, word, path) {
  if (!Array.isArray(path) || path.length !== word.length) return false;
  const seen = new Set();
  for (let k = 0; k < path.length; k++) {
    const i = path[k];
    if (!Number.isInteger(i) || i < 0 || i > 15 || seen.has(i) || grid[i] !== word[k]) return false;
    if (k && !whNeighbours(path[k - 1]).includes(i)) return false;
    seen.add(i);
  }
  return true;
}
function broadcastWh(code, data) {
  const room = rooms.get(code);
  if (!room || !room.wh) return;
  const payload = JSON.stringify(data);
  for (const client of room.wh.players.keys()) if (client.readyState === client.OPEN) client.send(payload);
}
function whPlayers(g) { return [...g.players.values()].map((p) => ({ id: p.id, name: p.name, count: p.words.size, inRound: p.inRound })); }
function whEnd(code) {
  const room = rooms.get(code);
  const g = room && room.wh;
  if (!g || g.phase !== 'playing') return;
  clearTimeout(g.endTimer);
  g.phase = 'over';
  const inRound = [...g.players.entries()].filter(([, p]) => p.inRound);
  const counts = new Map();
  for (const [, p] of inRound) for (const w of p.words) counts.set(w, (counts.get(w) || 0) + 1);
  const results = inRound.map(([ws, p]) => {
    let score = 0; const words = [];
    for (const w of p.words) { const unique = counts.get(w) === 1 && inRound.length > 1; const pts = whScore(w) + (unique ? 1 : 0); score += pts; words.push({ w, pts, unique }); }
    words.sort((a, b) => b.w.length - a.w.length || a.w.localeCompare(b.w));
    if (score > 0) db.bumpLeaderboard(code, 'wordhunt', p.name, score, ws.scoreAccountId);
    return { id: p.id, name: p.name, score, words };
  }).sort((a, b) => b.score - a.score);
  const missed = [...g.allWords].filter((w) => !counts.has(w)).sort((a, b) => b.length - a.length).slice(0, 12);
  if (results.length && results[0].score > 0) {
    const top = results[0];
    const longest = top.words[0] ? top.words[0].w.toUpperCase() : '';
    announceGameResult(code, 'wordhunt', results.length > 1
      ? `🔠 ${top.name} won Word Hunt with ${top.score} points${longest ? ` (best word: ${longest})` : ''}!`
      : `🔠 ${top.name} scored ${top.score} in Word Hunt${longest ? ` (best word: ${longest})` : ''}`);
  }
  broadcastWh(code, { type: 'wh-over', results, missed, total: g.allWords.size });
}
function leaveWh(ws) {
  const code = ws.whRoom;
  if (!code) return;
  const room = rooms.get(code);
  const g = room && room.wh;
  if (g) {
    const me = g.players.get(ws);
    g.players.delete(ws);
    if (me) clearRoomActivity(code, me.name);
    if (g.players.size === 0) { clearTimeout(g.endTimer); clearTimeout(g.goTimer); delete room.wh; }
    else broadcastWh(code, { type: 'wh-players', players: whPlayers(g) });
  }
  ws.whRoom = null;
}

// 🏆 A short line in the room's chat when someone wins one of the board games (at most one per
// game per room per minute, so a quick run of rematches can't flood the chat).
function announceGameResult(code, game, text) {
  const room = rooms.get(code);
  if (!room || !room.clients || !room.clients.size) return;
  room.resultAnnounced = room.resultAnnounced || new Map();
  const lastAt = room.resultAnnounced.get(game) || 0;
  if (Date.now() - lastAt < 60 * 1000) return;
  room.resultAnnounced.set(game, Date.now());
  broadcastRoom(code, { type: 'system', text, at: Date.now(), gameResult: game });
}
function winLine(winnerName, loserNames, gameTitle, extra = '') {
  const losers = loserNames.filter(Boolean);
  const isBot = (n) => /Valk Bot/.test(n);
  if (isBot(winnerName)) return `🤖 ${winnerName.replace(/^🤖\s*/, '')} beat ${losers.join(' & ')} at ${gameTitle}${extra} — rematch?`;
  return `🏆 ${winnerName} beat ${losers.length ? losers.join(' & ') : 'everyone'} at ${gameTitle}${extra}!`;
}

// ---- Type Race: everyone types the same passage; live progress, server-timed WPM. ----
const TR_PASSAGES = [
  'The quick brown fox jumps over the lazy dog while the sleepy cat watches from a sunny window.',
  'Every great adventure starts with a single step, a packed lunch, and a really good pair of shoes.',
  'My robot learned to make pancakes, but now it only makes pancakes, and the kitchen is full of them.',
  'The dragon was not scary at all. It just wanted someone to share its giant bowl of popcorn with.',
  'If you stack enough pillows on the couch, you can build a castle that no grown up can enter.',
  'Stars are just faraway suns, which means somewhere out there it is always the middle of the day.',
  'The pizza arrived with extra cheese, extra sauce, and somehow an extra pizza we never ordered.',
  'Penguins cannot fly through the air, but they zoom through the water faster than you can blink.',
  'Our team won the game in the last second, and the whole crowd jumped up and screamed with joy.',
  'Never trust a squirrel with your snacks. It will smile, nod politely, and then run off with them.',
  'A good friend is someone who laughs at your jokes even when they are not that funny at all.',
  'The volcano rumbled loudly, so the scientists packed up their notes and ran down the hill.',
  'Practice every day and your fingers will learn to fly across the keyboard like tiny ninjas.',
  'The library was so quiet that you could hear a page turn from all the way across the room.',
  'We built a snowman with a carrot nose, two button eyes, and a scarf that was way too long.',
  'Space explorers float around their ship, eat food from little bags, and sleep tied to the wall.',
  'The thunderstorm knocked the power out, so we played board games by flashlight until midnight.',
  'Octopuses have three hearts and blue blood, which honestly sounds like a superhero origin story.',
  'My little brother tried to cook breakfast and somehow set off every smoke alarm in the house.',
  'The best part of a road trip is singing loudly to songs you only know half of the words to.',
  'A tiny seed can grow into a giant tree if it gets enough sunlight, water, and lots of patience.',
  'The museum had a real dinosaur skeleton that was taller than our whole school building.',
  'Learning to ride a bike takes a few wobbles and scraped knees, but then you never forget it.',
  'The cookies came out of the oven warm and gooey, and the whole kitchen smelled like heaven.',
  'Some people say that if you listen closely to a seashell, you can hear the ocean inside it.',
  'The game was tied, the clock was ticking, and everyone held their breath for the final shot.',
  'Cats sleep for most of the day so they have plenty of energy to knock things off the table.',
  'When the bell rang, the whole class rushed outside to play in the first snow of the winter.',
  'The treasure map led us to an old oak tree, a muddy hole, and a box full of bottle caps.',
  'Bees dance to tell each other where the best flowers are, which is honestly very impressive.',
];
const TR_RACE_MAX_MS = 3 * 60 * 1000;
const TR_COUNTDOWN_MS = 3500;
const TR_MAX_CPS = 22; // ~260 WPM — anything faster is clamped, not believed

function broadcastTr(code, data, exclude) {
  const room = rooms.get(code);
  if (!room || !room.tr) return;
  const payload = JSON.stringify(data);
  for (const client of room.tr.players.keys()) {
    if (client !== exclude && client.readyState === client.OPEN) client.send(payload);
  }
}
function trPlayers(tr) {
  return [...tr.players.values()].map((p) => ({ id: p.id, name: p.name, chars: p.chars, wpm: p.wpm, place: p.place, racing: p.racing }));
}
function trWpm(chars, ms) {
  return ms > 0 ? Math.round((chars / 5) / (ms / 60000)) : 0;
}
function endTrRace(code) {
  const room = rooms.get(code);
  const tr = room && room.tr;
  if (!tr || tr.state === 'idle') return;
  clearTimeout(tr.endTimer);
  tr.state = 'idle';
  const results = [...tr.players.values()].filter((p) => p.racing)
    .map((p) => ({ id: p.id, name: p.name, wpm: p.place ? p.wpm : trWpm(p.chars, Date.now() - tr.startAt), place: p.place || null, finished: !!p.place, chars: p.chars }))
    .sort((a, b) => (a.place || 99) - (b.place || 99) || b.chars - a.chars);
  broadcastTr(code, { type: 'tr-race-end', results, textLength: tr.text.length });
}
function leaveTr(ws) {
  const code = ws.trRoom;
  if (!code) return;
  const room = rooms.get(code);
  if (room && room.tr) {
    const tr = room.tr;
    const me = tr.players.get(ws);
    tr.players.delete(ws);
    if (me) {
      broadcastTr(code, { type: 'tr-player-left', id: me.id });
      clearRoomActivity(code, me.name);
    }
    if (tr.state !== 'idle' && ![...tr.players.values()].some((p) => p.racing && !p.place)) endTrRace(code);
    if (tr.players.size === 0) { clearTimeout(tr.endTimer); delete room.tr; }
  }
  ws.trRoom = null;
  ws.trId = null;
}

function leaveWg(ws) {
  const code = ws.wgRoom;
  if (!code) return;
  const room = rooms.get(code);
  if (room && room.wg) {
    const wg = room.wg;
    const me = wg.players.get(ws);
    wg.players.delete(ws);
    if (me) broadcastWg(code, { type: 'wg-player-left', id: me.id });
    if (me) clearRoomActivity(code, me.name);
    // A round only ever completes inside the wg-guess handler's "is everyone done" check — if the
    // one remaining not-yet-done player leaves mid-round instead of finishing, that check never
    // runs again and every already-done player would be stuck waiting on a round that can no
    // longer end. Re-check here too so their departure can also close out the round.
    if (wg.roundActive && wg.players.size > 0 && [...wg.players.values()].every((p) => p.done)) {
      wg.roundActive = false;
      broadcastWg(code, { type: 'wg-round-end', word: wg.word });
    }
    if (wg.players.size === 0) delete room.wg;
  }
  ws.wgRoom = null;
}

// ---- Pictionary-style drawing/guessing game (room.dg) ----
// Modeled on room.bc/room.gw: a lazy per-room Map of players keyed by ws. Only one round
// runs at a time per room; the word is sent solely to the drawer, never broadcast.
function broadcastDg(code, data, exclude) {
  const room = rooms.get(code);
  if (!room || !room.dg) return;
  const payload = JSON.stringify(data);
  for (const client of room.dg.players.keys()) {
    if (client !== exclude && client.readyState === client.OPEN) client.send(payload);
  }
}

function dgScores(dg) {
  return [...dg.players.values()].map((p) => ({ id: p.id, name: p.name, score: p.score, isSpectator: !!p.isSpectator }));
}

// See endTvRound's comment above — same reasoning, this also runs from a bare setTimeout
// callback (dg.timer below), so it needs its own try/catch rather than relying on the dispatch
// wrapper, or a throw here would take the whole process down.
function endDgRound(code) {
  try {
    const room = rooms.get(code);
    const dg = room && room.dg;
    if (!dg || !dg.roundEndAt) return;
    clearTimeout(dg.timer);
    dg.timer = null;
    const word = dg.word;
    dg.roundEndAt = null;
    dg.drawerId = null;
    dg.word = null;
    dg.guessedThisRound = new Set();
    broadcastDg(code, { type: 'dg-round-end', word, scores: dgScores(dg) });
  } catch (err) {
    reportError('server', err, { fn: 'endDgRound', code });
  }
}

function leaveDg(ws) {
  const code = ws.dgRoom;
  if (!code) return;
  const room = rooms.get(code);
  if (room && room.dg) {
    const dg = room.dg;
    const me = dg.players.get(ws);
    dg.players.delete(ws);
    if (me) broadcastDg(code, { type: 'dg-player-left', id: me.id });
    if (me) clearRoomActivity(code, me.name);
    if (me && dg.drawerId === me.id) endDgRound(code);
    if (dg.players.size === 0) {
      clearTimeout(dg.timer);
      delete room.dg;
    }
  }
  ws.dgRoom = null;
}

// ---- Collaborative whiteboard (room.wb) — unlike Pictionary, everyone connected can draw
// at once; strokes persist to SQLite so a fresh joiner (or a server restart) sees the full
// board, hydrated the same way chat history is. ----
function broadcastWb(code, data, exclude) {
  const room = rooms.get(code);
  if (!room || !room.wb) return;
  const payload = JSON.stringify(data);
  for (const client of room.wb.players.keys()) {
    if (client !== exclude && client.readyState === client.OPEN) client.send(payload);
  }
}

function leaveWb(ws) {
  const code = ws.wbRoom;
  if (!code) return;
  const room = rooms.get(code);
  if (room && room.wb) {
    const player = room.wb.players.get(ws);
    room.wb.players.delete(ws);
    if (player) {
      broadcastWb(code, { type: 'wb-player-left', id: ws.wbId });
      clearRoomActivity(code, player.name);
    }
    // Strokes are already persisted (db.getWhiteboardStrokes rehydrates them on the next wb-join),
    // so it's safe to drop this in-memory session once nobody's left drawing — otherwise the
    // cached stroke array (up to 3000 entries) stays resident for as long as the room itself does,
    // same pattern leaveBc/leaveTv/leaveDg already use.
    if (room.wb.players.size === 0) delete room.wb;
  }
  ws.wbRoom = null;
}

// Found by a room-host/moderation-powers audit: every host-only check in this file used to compare
// dbRoom.host_name === ws.profile.name directly — host_name is a client-supplied, unauthenticated
// display-name string with no uniqueness enforcement, so anyone who simply typed the exact same
// display name as the host would pass every one of these checks too. Concretely: join-room's
// same-name eviction (below, "Reconnected from another tab") has no account check, so an attacker
// could join as "<hostName>", force-disconnect the real host's live session, and have their OWN
// connection now match host_name — full host powers (kick/mute/ban, rename, announcement,
// wallpaper, pin, unban) with the real host actively locked out, not just impersonating an absent
// one. Fixed by keying off host_account_id (set at room creation when the creator is signed in —
// see setRoomHostIfUnset) whenever it's present: a display name can never satisfy that, since it
// requires ws.accountId to match a durable account id, not a string. A guest-created room (no
// account, host_account_id stays NULL) has no durable identity to key off at all and keeps the
// original name-only check — an accepted, explicitly-documented trust model already ("no accounts
// to actually verify identity"), not something this fix can or should change.
function isRoomHost(dbRoom, ws) {
  if (!dbRoom) return false;
  if (dbRoom.host_account_id) return ws.accountId === dbRoom.host_account_id;
  return dbRoom.host_name === ws.profile.name;
}

// Co-hosts (room_cohosts) are signed-in members the host promoted to help moderate. They get
// the moderation powers (kick/mute/unmute/ban/unban, delete any message, announcement, slow mode,
// cancel events) but NOT the room-owner ones (rename, PIN, wallpaper, emojis, invites, word
// filter, disappearing messages, managing co-hosts). Keyed by account id only — a guest can't be
// one, so a copied display name can never pass this.
const EIGHT_BALL = [
  'It is certain.', 'Without a doubt.', 'Yes — definitely.', 'You may rely on it.', 'Most likely.',
  'Outlook good.', 'Signs point to yes.', 'Reply hazy, try again.', 'Ask again later.',
  'Better not tell you now.', 'Cannot predict now.', "Don't count on it.", 'My reply is no.',
  'Outlook not so good.', 'Very doubtful.',
];
const ICEBREAKERS = [
  "What's the best thing that happened to you this week?", 'If you could live in any video game world, which one?',
  "What's a food you could eat every day and never get bored of?", 'What superpower would you pick, and what would you do first?',
  "What's the funniest thing you've ever seen happen at school or work?", 'If you had a pet dragon, what would you name it?',
  "What's a song you'd put on repeat right now?", 'Which fictional character would be your best friend?',
  "What's the weirdest dream you remember?", 'If you could instantly master one skill, what would it be?',
  "What's your go-to snack while gaming or watching something?", "What's a movie or show you think everyone should watch?",
  'Would you rather explore space or the deep ocean?', "What's the best present you've ever been given?",
  'If you could swap lives with anyone for a day, who?', "What's something small that always makes your day better?",
  "What's the most useless talent you have?", 'If you opened a shop, what would it sell?',
  'What would your perfect weekend look like?', "What's an app or game you were obsessed with once?",
  "What's the best place you've ever been to?", 'If animals could talk, which would be the rudest?',
  "What's a hobby you'd love to try?", "What's your favourite season and why?",
  'If you could have dinner with anyone ever, who would it be?', "What's the last thing that made you laugh out loud?",
  "What's one thing on your bucket list?", 'Pineapple on pizza: yes or no? Defend your answer.',
  'If you were a ghost, who or what would you haunt?', "What's something you're really proud of?",
  "What's the most interesting fact you know?", 'Which emoji do you use the most?',
  'If you could invent a new holiday, what would it celebrate?', "What's a game you'd love to play with this room?",
  'Cats or dogs, and why?', 'If you got a free plane ticket, where would you go tomorrow?',
  "What's the best advice you've ever been given?", "What's a word you just love the sound of?",
  'If your life were a movie, what genre would it be?', "What's a smell that brings back a memory?",
];
// This person's best placings on this room's game leaderboards (top 10 only, best 5 shown).
function roomGameRanks(code, name) {
  const byGame = new Map();
  for (const r of db.getRoomLeaderboardAll(code)) {
    if (!byGame.has(r.game)) byGame.set(r.game, []);
    byGame.get(r.game).push(r);
  }
  const out = [];
  for (const [game, rows] of byGame) {
    const i = rows.findIndex((r) => r.name === name);
    if (i >= 0 && i < 10) out.push({ game, rank: i + 1, score: rows[i].score, of: rows.length });
  }
  return out.sort((a, b) => a.rank - b.rank).slice(0, 5);
}

// 🎂 Birthdays (accounts only): the first time someone joins a room on their birthday, that
// room gets one cheerful note — once per person per room per day.
function todayMMDD(d = new Date()) {
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function announceBirthday(code, ws) {
  if (!ws.accountId) return;
  const acct = db.getAccountById(ws.accountId);
  const today = todayMMDD();
  if (!acct || acct.birthday !== today) return;
  const room = rooms.get(code);
  if (!room) return;
  const key = `${ws.accountId}|${new Date().toDateString()}`;
  room.birthdaysAnnounced = room.birthdaysAnnounced || new Set();
  if (room.birthdaysAnnounced.has(key)) return;
  room.birthdaysAnnounced.add(key);
  broadcastRoom(code, { type: 'system', text: `🎂 It's ${ws.profile.name}'s birthday today! Say happy birthday 🎉`, at: Date.now(), birthday: true });
}

// 📺 Watch together: /watch <YouTube link> posts a card; everyone who opens it shares one
// play/pause/position (kept per message in room.watches, in memory).
function youtubeIdFrom(raw) {
  let u;
  try { u = new URL(raw); } catch { return null; }
  const host = u.hostname.replace(/^(www\.|m\.|music\.)/, '');
  let id = null;
  if (host === 'youtu.be') id = u.pathname.slice(1).split('/')[0];
  else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    if (u.pathname === '/watch') id = u.searchParams.get('v');
    else { const m = u.pathname.match(/^\/(?:shorts|embed|live)\/([^/]+)/); if (m) id = m[1]; }
  }
  return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
}
function watchStateOf(w) {
  const pos = w.playing ? w.pos + (Date.now() - w.at) / 1000 : w.pos;
  return { playing: w.playing, pos: Math.max(0, pos), rate: 1 };
}
function watchersOf(room, messageId) {
  return [...room.clients].filter((c) => c.watching === messageId).map((c) => c.profile.name);
}
function broadcastWatch(code, messageId, extra = {}) {
  const room = rooms.get(code);
  if (!room || !room.watches || !room.watches.has(messageId)) return;
  const w = room.watches.get(messageId);
  broadcastRoom(code, { type: 'watch-state', messageId, ...watchStateOf(w), watchers: watchersOf(room, messageId), ...extra });
}

// 📖 /story: everyone adds one line at a time to a shared story.
const STORY_LINE_MAX = 160;
const STORY_MAX_LINES = 40;
// Shared checklists (/todo): anyone in the room can tick items off or add more.
const CHECKLIST_MAX_ITEMS = 30;
const CHECKLIST_ITEM_MAX = 120;
// 🎯 Room number game: /numbergame picks a secret 1–100 for the room; /guess N says higher/lower.
const NUMBER_GAME_TTL_MS = 60 * 60 * 1000;
function numberGameCommand(text, room) {
  if (!room) return null;
  if (room.numberGame && Date.now() - room.numberGame.startedAt > NUMBER_GAME_TTL_MS) room.numberGame = null;
  if (/^\/(?:numbergame|guessgame)\s*$/i.test(text)) {
    if (room.numberGame) return { kind: 'roll', text: `🎯 A number game is already going (${room.numberGame.tries} guesses so far) — guess with /guess 50` };
    room.numberGame = { secret: crypto.randomInt(1, 101), tries: 0, lo: 1, hi: 100, startedAt: Date.now() };
    return { kind: 'roll', text: '🎯 started a number game! I picked a number from 1 to 100 — everyone guess with /guess 50' };
  }
  const g = text.match(/^\/guess\s+(\d{1,3})\s*$/i);
  if (!g) return null;
  const n = parseInt(g[1], 10);
  if (!room.numberGame) return { kind: 'roll', text: `🎯 guessed ${n}, but there's no number game going — start one with /numbergame` };
  const game = room.numberGame;
  if (n < 1 || n > 100) return { kind: 'roll', text: `🎯 guessed ${n} — it's between 1 and 100!` };
  game.tries++;
  if (n === game.secret) {
    room.numberGame = null;
    return { kind: 'roll', text: `🎯 guessed ${n} — 🎉 CORRECT! Found in ${game.tries} ${game.tries === 1 ? 'guess' : 'guesses'} by the room.` };
  }
  if (n < game.secret) game.lo = Math.max(game.lo, n + 1); else game.hi = Math.min(game.hi, n - 1);
  return { kind: 'roll', text: `🎯 guessed ${n} — ${n < game.secret ? 'higher ⬆️' : 'lower ⬇️'} (it's ${game.lo}–${game.hi})` };
}

const FORTUNES = [
  'Something fun is coming your way this week.', 'A good friend will make you laugh today.', 'Your next idea will be a great one.',
  'Today is a lucky day to try something new.', 'Someone in this room thinks you are awesome.', 'You will find something you lost.',
  'Adventure is waiting — say yes to it.', 'A small kindness from you will mean a lot to someone.', 'Your hard work is about to pay off.',
  'You will soon learn a really cool fact.', 'Snacks are in your near future.', 'A surprise message will make you smile.',
  'You are braver than you think.', 'Good things come to those who keep trying.', 'You will win your next game (probably).',
  'The best is yet to come.', 'Your laugh is contagious — use it often.', 'A new friendship is just around the corner.',
  'You will be asked for your advice, and it will be good.', 'Today is a great day to be creative.', 'Lucky numbers: 7, 13, 21, 42.',
  'Patience now, celebration later.', 'You will discover a new favourite song.', 'The answer you need is closer than you think.',
  'Someone is proud of you right now.', 'A great story will start with you saying “hey, watch this”.',
];
const COMPLIMENTS = [
  'you make this chat 10× more fun.', 'your ideas are always interesting.', 'you have great taste in memes.',
  'you are a really good friend.', 'your laugh would make anyone smile.', 'you are way smarter than you give yourself credit for.',
  'you make people feel welcome.', 'you are the main character today.', 'you have the best energy.', 'you are a legend, honestly.',
  'you always know how to cheer people up.', 'you are super creative.', 'you are brave and kind — a great combo.',
  'your vibe is immaculate.', 'you are someone people can count on.', 'you make hard things look easy.',
  'the room is better when you’re here.', 'you are a genius in disguise.', 'you have a great sense of humour.', 'you are awesome, plain and simple.',
];

// 🧠 Chat quizzes (/scramble, /mathrace, /emojiquiz): Valk posts a puzzle and the first person
// to type the answer as a normal message wins a point on the room's 'chatquiz' leaderboard.
// One puzzle per room at a time, kept in memory (room.chatQuiz); a hint comes after 30s and the
// answer is revealed after 2 minutes if nobody gets it. /skip reveals it straight away.
const QUIZ_HINT_MS = 30 * 1000;
const QUIZ_TTL_MS = 2 * 60 * 1000;
const SCRAMBLE_WORDS = [
  'planet', 'rocket', 'garden', 'pirate', 'castle', 'dragon', 'jungle', 'pencil', 'rabbit', 'winter',
  'summer', 'puzzle', 'guitar', 'banana', 'cookie', 'pickle', 'turtle', 'monkey', 'wizard', 'island',
  'basket', 'candle', 'button', 'carrot', 'circle', 'dinner', 'forest', 'friend', 'hammer', 'kitten',
  'ladder', 'magnet', 'meadow', 'mirror', 'museum', 'orange', 'parrot', 'pepper', 'pillow', 'pocket',
  'potato', 'puppet', 'school', 'silver', 'spider', 'sunset', 'tomato', 'travel', 'violin', 'window',
  'balloon', 'blanket', 'cabbage', 'captain', 'chicken', 'dolphin', 'diamond', 'example', 'feather', 'freedom',
  'gallery', 'giraffe', 'harvest', 'kitchen', 'lantern', 'library', 'machine', 'monster', 'morning', 'mystery',
  'octopus', 'painter', 'pancake', 'penguin', 'picture', 'popcorn', 'pumpkin', 'rainbow', 'sandals', 'science',
  'snowman', 'spinach', 'sticker', 'teacher', 'thunder', 'tornado', 'trumpet', 'unicorn', 'vampire', 'volcano',
  'weekend', 'whistle', 'airplane', 'backpack', 'birthday', 'blizzard', 'building', 'champion', 'computer', 'dinosaur',
  'elephant', 'emerald', 'fireworks', 'football', 'hamburger', 'keyboard', 'lollipop', 'marathon', 'mountain', 'notebook',
  'pineapple', 'treasure', 'umbrella', 'vacation', 'skeleton', 'sandwich', 'scissors', 'starfish', 'sunflower', 'waterfall',
];
const EMOJI_QUIZ = [
  ['🕷️🧑', 'a superhero', ['spiderman', 'spider man']], ['❄️👸', 'a movie', ['frozen']],
  ['🦁👑', 'a movie', ['the lion king', 'lion king']], ['🧽🟨🍍', 'a cartoon', ['spongebob', 'spongebob squarepants']],
  ['⭐⚔️', 'a movie series', ['star wars']], ['🧙‍♂️💍🌋', 'a movie series', ['lord of the rings', 'the lord of the rings']],
  ['🏴‍☠️🦜🌊', 'a word', ['pirate', 'pirates']], ['🍕🇮🇹', 'a food', ['pizza']], ['🦈🎵', 'a song', ['baby shark']],
  ['🐼🥋', 'a movie', ['kung fu panda']], ['🚗⚡', 'a movie character', ['lightning mcqueen', 'cars']],
  ['🐠🔍', 'a movie', ['finding nemo', 'finding dory']], ['👻👻👻🚫', 'a movie', ['ghostbusters']],
  ['🧊🏰👨‍👩‍👧', 'a game', ['minecraft']], ['🍄👨‍🔧', 'a game character', ['mario', 'super mario']],
  ['🦔💨', 'a game character', ['sonic', 'sonic the hedgehog']], ['🔵🦔', 'a game character', ['sonic', 'sonic the hedgehog']],
  ['🐉🔥🐲', 'a word', ['dragon', 'dragons']], ['🌧️🌈', 'a word', ['rainbow']], ['🌞🌻', 'a flower', ['sunflower']],
  ['🎃👻🍬', 'a holiday', ['halloween']], ['🎄🎅🎁', 'a holiday', ['christmas']], ['🐰🥚', 'a holiday', ['easter']],
  ['🍿🎬', 'a place', ['cinema', 'movies', 'movie theater', 'movie theatre']], ['🏖️☀️🌊', 'a place', ['beach']],
  ['🔥🚒', 'a job', ['firefighter', 'fireman']], ['👨‍🍳🍳', 'a job', ['chef', 'cook']], ['👩‍🚀🚀', 'a job', ['astronaut']],
  ['🐝🍯', 'a food', ['honey']], ['🍩☕', 'a snack', ['donut', 'doughnut', 'coffee and donut']],
  ['🌙🚶‍♂️', 'a dance move', ['moonwalk']], ['🦖🏞️', 'a movie', ['jurassic park', 'jurassic world']],
  ['🧸📖', 'a word', ['bedtime story', 'storybook']], ['🐸👑', 'a fairy tale', ['the frog prince', 'frog prince']],
  ['🥶🧊🏔️', 'a word', ['cold', 'freezing', 'ice', 'glacier']], ['🎂🕯️🎉', 'a day', ['birthday']],
  ['⚡👓🧙', 'a movie series', ['harry potter']], ['🕸️🦇🌃', 'a superhero', ['batman']],
  ['🐟🍚🥢', 'a food', ['sushi']], ['🌮🌮🌮', 'a food', ['tacos', 'taco']], ['🍫🏭', 'a movie', ['charlie and the chocolate factory', 'willy wonka', 'wonka']],
  ['🤖❤️🌱', 'a movie', ['wall-e', 'walle', 'wall e']], ['👸🍎😴', 'a fairy tale', ['snow white']],
];
// [flag, accepted answers] — first answer is the one shown when revealed.
const FLAG_QUIZ = [
  ['🇫🇷', ['france']], ['🇩🇪', ['germany']], ['🇮🇹', ['italy']], ['🇪🇸', ['spain']], ['🇵🇹', ['portugal']],
  ['🇬🇧', ['united kingdom', 'uk', 'britain', 'great britain', 'england']], ['🇮🇪', ['ireland']], ['🇳🇱', ['netherlands', 'holland']],
  ['🇧🇪', ['belgium']], ['🇨🇭', ['switzerland']], ['🇦🇹', ['austria']], ['🇸🇪', ['sweden']], ['🇳🇴', ['norway']],
  ['🇩🇰', ['denmark']], ['🇫🇮', ['finland']], ['🇵🇱', ['poland']], ['🇬🇷', ['greece']], ['🇹🇷', ['turkey', 'turkiye']],
  ['🇺🇦', ['ukraine']], ['🇺🇸', ['united states', 'usa', 'us', 'america']], ['🇨🇦', ['canada']], ['🇲🇽', ['mexico']],
  ['🇧🇷', ['brazil']], ['🇦🇷', ['argentina']], ['🇨🇱', ['chile']], ['🇨🇴', ['colombia']], ['🇵🇪', ['peru']],
  ['🇯🇲', ['jamaica']], ['🇯🇵', ['japan']], ['🇨🇳', ['china']], ['🇰🇷', ['south korea', 'korea']], ['🇮🇳', ['india']],
  ['🇵🇰', ['pakistan']], ['🇹🇭', ['thailand']], ['🇻🇳', ['vietnam']], ['🇮🇩', ['indonesia']], ['🇵🇭', ['philippines']],
  ['🇦🇺', ['australia']], ['🇳🇿', ['new zealand']], ['🇿🇦', ['south africa']], ['🇳🇬', ['nigeria']], ['🇪🇬', ['egypt']],
  ['🇰🇪', ['kenya']], ['🇲🇦', ['morocco']], ['🇸🇦', ['saudi arabia']], ['🇮🇱', ['israel']], ['🇦🇪', ['united arab emirates', 'uae']],
  ['🇷🇺', ['russia']], ['🇮🇸', ['iceland']], ['🇨🇺', ['cuba']], ['🇯🇴', ['jordan']], ['🇬🇭', ['ghana']], ['🇪🇹', ['ethiopia']],
];
// 🎄 /xmasquiz: [question, accepted answers (first = shown)]
const XMAS_QUIZ = [
  ['What colour is Rudolph’s nose?', ['red']],
  ['How many reindeer pull Santa’s sleigh (not counting Rudolph)?', ['8', 'eight']],
  ['What do you call a snowman’s nose? (usually!)', ['carrot', 'a carrot']],
  ['Which month is Christmas in?', ['december', 'dec']],
  ['What is the date of Christmas Day? (just the number)', ['25', '25th', 'twenty five', 'twenty-fifth']],
  ['What do people hang by the fireplace for Santa to fill?', ['stockings', 'stocking', 'socks']],
  ['Who helps Santa make toys in his workshop?', ['elves', 'elf', 'the elves']],
  ['Where does Santa live?', ['north pole', 'the north pole']],
  ['What is frozen rain called when it falls as soft white flakes?', ['snow']],
  ['Which reindeer has a name that sounds like lightning in German: Donner or Blitzen?', ['blitzen']],
  ['What kind of tree do people decorate at Christmas?', ['fir', 'pine', 'evergreen', 'christmas tree', 'spruce', 'fir tree', 'pine tree']],
  ['What sweet striped treat is shaped like a hook?', ['candy cane', 'candycane', 'candy canes']],
  ['What do you call a house made of cookies and icing?', ['gingerbread house', 'gingerbread']],
  ['What plant do people kiss under?', ['mistletoe']],
  ['In “Frosty the Snowman”, what magic thing brings Frosty to life?', ['hat', 'a hat', 'top hat', 'silk hat', 'old silk hat']],
  ['What goes on top of a Christmas tree? (one of the two usual things)', ['star', 'angel', 'a star', 'an angel']],
  ['Do wild penguins live near the North Pole or the South Pole?', ['south pole', 'south', 'the south pole']],
  ['What do you leave out for Santa to eat?', ['cookies', 'cookie', 'mince pies', 'mince pie', 'milk and cookies', 'cookies and milk']],
  ['What is the name of the day before Christmas Day?', ['christmas eve']],
  ['What is the day after Christmas called in the UK?', ['boxing day']],
  ['How many days of Christmas are there in the song?', ['12', 'twelve']],
  ['In the song, what did my true love give to me on the first day of Christmas? (the bird)', ['partridge', 'a partridge', 'partridge in a pear tree']],
  ['What shape is every snowflake? (how many sides)', ['6', 'six', 'hexagon', 'six sided', '6 sided']],
  ['What is a baby reindeer called?', ['calf', 'a calf']],
  ['What do Santa’s reindeer pull?', ['sleigh', 'a sleigh', 'sled', 'a sled']],
];
const CAPITAL_QUIZ = [
  ['France', ['paris']], ['Japan', ['tokyo']], ['Italy', ['rome']], ['Spain', ['madrid']], ['Germany', ['berlin']],
  ['the United Kingdom', ['london']], ['Canada', ['ottawa']], ['Australia', ['canberra']], ['the USA', ['washington dc', 'washington', 'dc']],
  ['Mexico', ['mexico city']], ['Brazil', ['brasilia']], ['Argentina', ['buenos aires']], ['Egypt', ['cairo']], ['Kenya', ['nairobi']],
  ['China', ['beijing']], ['India', ['new delhi', 'delhi']], ['Russia', ['moscow']], ['Greece', ['athens']], ['Portugal', ['lisbon']],
  ['Ireland', ['dublin']], ['the Netherlands', ['amsterdam']], ['Belgium', ['brussels']], ['Sweden', ['stockholm']], ['Norway', ['oslo']],
  ['Denmark', ['copenhagen']], ['Finland', ['helsinki']], ['Poland', ['warsaw']], ['Austria', ['vienna']], ['Switzerland', ['bern', 'berne']],
  ['Turkey', ['ankara']], ['South Korea', ['seoul']], ['Thailand', ['bangkok']], ['Vietnam', ['hanoi']], ['Indonesia', ['jakarta']],
  ['the Philippines', ['manila']], ['New Zealand', ['wellington']], ['South Africa', ['pretoria', 'cape town']], ['Nigeria', ['abuja']],
  ['Morocco', ['rabat']], ['Saudi Arabia', ['riyadh']], ['Iceland', ['reykjavik']], ['Cuba', ['havana']], ['Peru', ['lima']],
  ['Chile', ['santiago']], ['Colombia', ['bogota']], ['Ukraine', ['kyiv', 'kiev']], ['Scotland', ['edinburgh']], ['Wales', ['cardiff']],
  ['Hungary', ['budapest']], ['the Czech Republic', ['prague']], ['Jamaica', ['kingston']], ['Ghana', ['accra']], ['Pakistan', ['islamabad']],
];
function quizNorm(s) { return String(s).toLowerCase().replace(/[^a-z0-9]/g, ''); }
function scrambleWord(w) {
  for (let tries = 0; tries < 20; tries++) {
    const a = w.split('');
    for (let i = a.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; }
    const out = a.join('');
    if (out !== w) return out;
  }
  return w.split('').reverse().join('');
}
function makeMathQuestion() {
  const op = ['+', '−', '×'][crypto.randomInt(3)];
  let a, b, ans;
  if (op === '+') { a = crypto.randomInt(12, 90); b = crypto.randomInt(12, 90); ans = a + b; }
  else if (op === '−') { a = crypto.randomInt(30, 120); b = crypto.randomInt(5, a); ans = a - b; }
  else { a = crypto.randomInt(3, 13); b = crypto.randomInt(3, 13); ans = a * b; }
  return { prompt: `${a} ${op} ${b}`, answer: String(ans) };
}
function clearQuizTimers(q) { if (q) { clearTimeout(q.hintTimer); clearTimeout(q.endTimer); } }
function quizSystem(code, text, extra = {}) {
  broadcastRoom(code, { type: 'system', text, at: Date.now(), quiz: true, ...extra });
}
function startChatQuiz(code, room, type) {
  let q = null;
  if (type === 'scramble') {
    const word = SCRAMBLE_WORDS[crypto.randomInt(SCRAMBLE_WORDS.length)];
    q = { type, answers: [word], reveal: word.toUpperCase(),
      text: `🔤 Unscramble this word: **${scrambleWord(word).toUpperCase()}** — first to type it wins!`,
      hint: `💡 Hint: it starts with **${word[0].toUpperCase()}** and has ${word.length} letters.` };
  } else if (type === 'math') {
    const m = makeMathQuestion();
    q = { type, answers: [m.answer], reveal: m.answer, text: `➗ Math race: what is **${m.prompt}**? First correct answer wins!`,
      hint: `💡 Hint: the answer has ${m.answer.length} digit${m.answer.length === 1 ? '' : 's'} and ends in ${m.answer.slice(-1)}.` };
  } else if (type === 'whosaid') {
    const pick = db.pickWhoSaidMessage(code);
    if (!pick) return null;
    q = { type, answers: [pick.name], reveal: pick.name, text: `🗣️ Who said this in here? “${pick.text}” — type their name!`,
      hint: `💡 Hint: their name starts with **${pick.name[0].toUpperCase()}**.` };
  } else if (type === 'flag') {
    const [flag, answers] = FLAG_QUIZ[crypto.randomInt(FLAG_QUIZ.length)];
    const shown = answers[0].replace(/\b\w/g, (c) => c.toUpperCase());
    q = { type, answers, reveal: shown, text: `🏳️ Flag quiz — which country is this? ${flag}`,
      hint: `💡 Hint: it starts with **${shown[0]}** and has ${answers[0].replace(/ /g, '').length} letters.` };
  } else if (type === 'xmas') {
    const [question, answers] = XMAS_QUIZ[crypto.randomInt(XMAS_QUIZ.length)];
    const shown = answers[0].replace(/\b\w/g, (c) => c.toUpperCase());
    q = { type, answers, reveal: shown, text: `🎄 Christmas quiz — ${question}`,
      hint: `💡 Hint: it starts with **${shown[0]}**.` };
  } else if (type === 'capital') {
    const [country, answers] = CAPITAL_QUIZ[crypto.randomInt(CAPITAL_QUIZ.length)];
    const shown = answers[0].replace(/\b\w/g, (c) => c.toUpperCase());
    q = { type, answers, reveal: shown, text: `🏛️ Capitals quiz — what is the capital of **${country}**?`,
      hint: `💡 Hint: it starts with **${shown[0]}**.` };
  } else {
    const [emoji, what, answers] = EMOJI_QUIZ[crypto.randomInt(EMOJI_QUIZ.length)];
    q = { type, answers, reveal: answers[0], text: `🧩 Emoji quiz — guess ${what}: ${emoji}`,
      hint: `💡 Hint: it starts with **${answers[0][0].toUpperCase()}** (${answers[0].replace(/[a-z0-9]/gi, '_').replace(/_/g, '_ ').trim()})` };
  }
  if (!q) return null;
  q.answersNorm = q.answers.map(quizNorm);
  q.startedAt = Date.now();
  q.hintTimer = setTimeout(() => { if (room.chatQuiz === q) quizSystem(code, q.hint); }, QUIZ_HINT_MS);
  q.endTimer = setTimeout(() => {
    if (room.chatQuiz !== q) return;
    room.chatQuiz = null;
    quizSystem(code, `⏰ Nobody got it! The answer was **${q.reveal}**.`);
  }, QUIZ_TTL_MS);
  room.chatQuiz = q;
  return q;
}
// Returns a command result for /scramble, /mathrace, /emojiquiz, /skip, or null.
function chatQuizCommand(text, room, code) {
  if (!room || !code) return null;
  const m = text.match(/^\/(scramble|mathrace|math|emojiquiz|flagquiz|flags|capitals|capital|whosaid|xmasquiz|christmasquiz|skip)\s*$/i);
  if (!m) return null;
  const cmd = m[1].toLowerCase();
  if (cmd === 'skip') {
    const q = room.chatQuiz;
    if (!q) return { kind: 'roll', text: '🧠 There’s no quiz going — start one with /scramble, /mathrace or /emojiquiz' };
    clearQuizTimers(q);
    room.chatQuiz = null;
    return { kind: 'roll', text: `🧠 skipped the quiz — the answer was **${q.reveal}**` };
  }
  if (room.chatQuiz) return { kind: 'roll', text: `🧠 A quiz is already going! ${room.chatQuiz.text.replace(/ — first.*$| First correct.*$/, '')} (or /skip)` };
  const type = cmd === 'scramble' ? 'scramble' : cmd === 'emojiquiz' ? 'emoji' : cmd === 'whosaid' ? 'whosaid'
    : (cmd === 'flagquiz' || cmd === 'flags') ? 'flag' : (cmd === 'capitals' || cmd === 'capital') ? 'capital'
    : (cmd === 'xmasquiz' || cmd === 'christmasquiz') ? 'xmas' : 'math';
  const q = startChatQuiz(code, room, type);
  if (!q) return { kind: 'roll', text: '🗣️ Not enough chat here yet for “Who said it?” — talk a bit more and try again!' };
  return { kind: 'roll', text: q.text };
}
// Called for every normal chat message: did it answer the room's quiz?
function checkChatQuizAnswer(code, room, ws, text) {
  const q = room && room.chatQuiz;
  if (!q || !text || text.startsWith('/')) return;
  if (!q.answersNorm.includes(quizNorm(text))) return;
  clearQuizTimers(q);
  room.chatQuiz = null;
  const secs = ((Date.now() - q.startedAt) / 1000).toFixed(1);
  const wins = db.addLeaderboardPoint(code, 'chatquiz', ws.profile.name, ws.accountId || null);
  setTimeout(() => quizSystem(code, `🏆 **${ws.profile.name}** got it in ${secs}s! The answer was **${q.reveal}**. (${wins} quiz win${wins === 1 ? '' : 's'} in this room)`, { quizWinner: ws.profile.name }), 50);
}

// 🐣 Room pet: /adopt hatches an egg for the room. It grows from everyone chatting (1 xp per
// person per 30s), /feed (+5, once an hour each) and /pat (+2, once every 10 min each). Its tummy
// empties over a day; hungry pets are just sad, never sick. Stage + emoji come from xp.
const PET_SPECIES = {
  dragon: ['🥚', '🐣', '🦎', '🐲', '🐉'], cat: ['🥚', '🐱', '🐈', '🐆', '🦁'], bird: ['🥚', '🐣', '🐥', '🐦', '🦅'],
  ocean: ['🥚', '🐟', '🐠', '🐬', '🐋'], bunny: ['🥚', '🐰', '🐇', '🦘', '🦄'], pup: ['🥚', '🐶', '🐕', '🐺', '🦊'],
};
const PET_STAGES = [0, 20, 120, 400, 1200];
const PET_STAGE_NAMES = ['egg', 'baby', 'kid', 'grown-up', 'legend'];
const PET_NAMES = ['Sprout', 'Pixel', 'Mochi', 'Biscuit', 'Nova', 'Pebble', 'Comet', 'Waffles', 'Ziggy', 'Bubbles', 'Noodle', 'Sparky'];
function petStage(xp) { let s = 0; for (let i = 0; i < PET_STAGES.length; i++) if (xp >= PET_STAGES[i]) s = i; return s; }
function petFullness(pet) { return Math.max(0, Math.round(100 - (Date.now() - (pet.last_fed_at || 0)) / 3600000 * 4)); }
function petLine(pet) {
  const st = petStage(pet.xp);
  const emoji = (PET_SPECIES[pet.species] || PET_SPECIES.dragon)[st];
  const full = petFullness(pet);
  const mood = full >= 70 ? '😊 happy' : full >= 35 ? '🙂 okay' : full > 0 ? '😕 getting hungry' : '😢 very hungry — /feed me!';
  const next = PET_STAGES[st + 1];
  const grow = next ? ` · ${next - pet.xp} xp to grow` : ' · fully grown!';
  return `${emoji} ${pet.name} the ${PET_STAGE_NAMES[st]} — Lv ${st + 1} (${pet.xp} xp${grow}) · 🍎 ${full}% full · ${mood}`;
}
// What the header chip shows (null = no pet).
function petSummary(pet) {
  if (!pet) return null;
  const st = petStage(pet.xp);
  return { emoji: (PET_SPECIES[pet.species] || PET_SPECIES.dragon)[st], name: pet.name, level: st + 1, full: petFullness(pet), line: petLine(pet) };
}
function broadcastPet(code) { broadcastRoom(code, { type: 'pet-updated', pet: petSummary(db.getRoomPet(code)) }); }
function petAnnounceGrowth(code, before, after) {
  if (!after || petStage(after.xp) <= petStage(before)) return;
  const st = petStage(after.xp);
  const emoji = (PET_SPECIES[after.species] || PET_SPECIES.dragon)[st];
  broadcastRoom(code, { type: 'system', text: st === 1 ? `🐣 The egg hatched! Say hi to ${after.name} ${emoji}` : `🎉 ${after.name} grew into a ${PET_STAGE_NAMES[st]}! ${emoji}`, at: Date.now(), pet: true });
}
function roomPetCommand(text, room, code, ws) {
  if (!code || !ws) return null;
  const m = text.match(/^\/(adopt|pet|feed|pat|petname)\b\s*(.*)$/i);
  if (!m) return null;
  const cmd = m[1].toLowerCase();
  const arg = m[2].trim();
  let pet = db.getRoomPet(code);
  if (cmd === 'adopt') {
    if (pet) return { kind: 'roll', text: `🐾 This room already has a pet: ${petLine(pet)}` };
    const kinds = Object.keys(PET_SPECIES);
    const species = kinds.includes(arg.toLowerCase()) ? arg.toLowerCase() : kinds[crypto.randomInt(kinds.length)];
    pet = db.adoptRoomPet(code, species, PET_NAMES[crypto.randomInt(PET_NAMES.length)]);
    setTimeout(() => broadcastPet(code), 50);
    return { kind: 'roll', text: `🥚 adopted a mystery egg for the room! Its name is ${pet.name}. Chat, /feed and /pat to help it hatch and grow.` };
  }
  if (!pet) return { kind: 'roll', text: '🐾 No room pet yet — type /adopt to get an egg!' };
  if (cmd === 'pet') return { kind: 'roll', text: petLine(pet) };
  room.petCooldown = room.petCooldown || new Map();
  const who = ws.accountId || `name:${ws.profile.name}`;
  if (cmd === 'feed') {
    const key = `feed|${who}`;
    const wait = (room.petCooldown.get(key) || 0) + 3600000 - Date.now();
    if (wait > 0) return { kind: 'roll', text: `🍎 ${pet.name} is still munching your last snack — you can feed again in ${Math.ceil(wait / 60000)} min.` };
    room.petCooldown.set(key, Date.now());
    const before = pet.xp;
    db.setRoomPet(code, { last_fed_at: Date.now() });
    pet = db.addRoomPetXp(code, 5);
    setTimeout(() => { petAnnounceGrowth(code, before, pet); broadcastPet(code); }, 100);
    const snack = ['🍎', '🍓', '🥕', '🍪', '🍌', '🧀', '🐟', '🍉'][crypto.randomInt(8)];
    return { kind: 'roll', text: `${snack} fed ${pet.name}! Yum! (+5 xp) — ${petLine(pet)}` };
  }
  if (cmd === 'pat') {
    const key = `pat|${who}`;
    const wait = (room.petCooldown.get(key) || 0) + 600000 - Date.now();
    if (wait > 0) return { kind: 'roll', text: `🤗 ${pet.name} loved that — pat again in ${Math.ceil(wait / 60000)} min.` };
    room.petCooldown.set(key, Date.now());
    const before = pet.xp;
    pet = db.addRoomPetXp(code, 2);
    setTimeout(() => { petAnnounceGrowth(code, before, pet); broadcastPet(code); }, 100);
    return { kind: 'roll', text: `🤗 patted ${pet.name} (+2 xp) ${['💕', '✨', '😸', '🎶'][crypto.randomInt(4)]}` };
  }
  if (cmd === 'petname') {
    const dbRoom = db.getRoom(code);
    if (!isRoomMod(dbRoom, ws)) return { kind: 'roll', text: '🐾 Only the host can rename the room pet.' };
    const name = arg.replace(/[^\p{L}\p{N} '\-]/gu, '').trim().slice(0, 20);
    if (!name) return { kind: 'roll', text: '🐾 Try /petname Sparkle' };
    pet = db.setRoomPet(code, { name: applyWordFilter(dbRoom, name) });
    setTimeout(() => broadcastPet(code), 50);
    return { kind: 'roll', text: `🐾 renamed the room pet to ${pet.name}!` };
  }
  return null;
}
// Called for each normal chat message: the pet gets a little xp (1 per person per 30s).
function petChatXp(code, room, ws) {
  const pet = db.getRoomPet(code);
  if (!pet) return;
  room.petChatAt = room.petChatAt || new Map();
  const who = ws.accountId || `name:${ws.profile.name}`;
  if (Date.now() - (room.petChatAt.get(who) || 0) < 30000) return;
  room.petChatAt.set(who, Date.now());
  const after = db.addRoomPetXp(code, 1);
  petAnnounceGrowth(code, pet.xp, after);
  if (petStage(after.xp) !== petStage(pet.xp)) broadcastPet(code);
}

// 🎅 Secret Santa: /santa join, /santa leave, /santa list, /santa draw (host, 3+ people),
// /santa (privately shows who you give to), /santa reset (host). The draw shuffles everyone into
// one loop (each gives to the next), so nobody gets themselves. Only the giver is ever told.
function santaKey(ws) { return ws.accountId ? `acct:${ws.accountId}` : `name:${String(ws.profile.name).toLowerCase()}`; }
function santaTell(code, key, text) {
  const room = rooms.get(code);
  if (!room) return;
  for (const c of room.clients) if (c.readyState === c.OPEN && santaKey(c) === key) send(c, { type: 'system', text, at: Date.now(), private: true });
}
function santaCommand(text, code, ws) {
  const wishM = text.match(/^\/(?:santa|secretsanta)\s+wish\b\s*(.*)$/is);
  const m = wishM ? [null, 'wish'] : text.match(/^\/(?:santa|secretsanta)\b\s*(\w*)\s*$/i);
  if (!m || !code || !ws) return null;
  const sub = (m[1] || '').toLowerCase();
  const key = santaKey(ws);
  const list = db.getSanta(code);
  const drawn = list.some((e) => e.receiver_key);
  const me = list.find((e) => e.who_key === key);
  const names = () => db.getSanta(code).map((e) => e.name);
  if (sub === 'join') {
    if (drawn) return { privateReply: '🎅 Names were already drawn here — ask the host to /santa reset to start a new one.' };
    db.joinSanta(code, key, ws.profile.name);
    const n = names();
    return { kind: 'roll', text: `🎅 joined Secret Santa! (${n.length} in: ${n.join(', ')}) — type /santa join to join too` };
  }
  if (sub === 'wish') {
    if (!me) return { privateReply: '🎅 Join first with /santa join, then add your wish.' };
    const wish = applyWordFilter(db.getRoom(code), String(wishM[1] || '').replace(/\s+/g, ' ').trim().slice(0, 140));
    db.setSantaWish(code, key, wish || null);
    if (drawn && wish) { const giver = list.find((e) => e.receiver_key === key); if (giver) santaTell(code, giver.who_key, `🎁 Your Secret Santa person ${ws.profile.name} added a wish: “${wish}”`); }
    return { privateReply: wish ? `📝 Saved your wish: “${wish}” — your Secret Santa will see it.` : '📝 Cleared your wish.' };
  }
  if (sub === 'leave') {
    if (drawn) return { privateReply: '🎅 Names were already drawn — ask the host to /santa reset if someone needs to drop out.' };
    if (!db.leaveSanta(code, key)) return { privateReply: '🎅 You weren’t in the Secret Santa.' };
    return { kind: 'roll', text: `🎅 left Secret Santa (${names().length} still in)` };
  }
  if (sub === 'list') {
    if (!list.length) return { privateReply: '🎅 Nobody has joined yet — /santa join to start one!' };
    return { privateReply: `🎅 Secret Santa (${list.length}): ${list.map((e) => e.name).join(', ')}${drawn ? ' — names are drawn! Type /santa to see yours.' : ''}` };
  }
  if (sub === 'draw' || sub === 'reset') {
    if (!isRoomMod(db.getRoom(code), ws)) return { privateReply: `🎅 Only the host can ${sub} the Secret Santa.` };
    if (sub === 'reset') { db.resetSanta(code); return { kind: 'roll', text: '🎅 reset the Secret Santa — /santa join to start a new one' }; }
    if (drawn) return { privateReply: '🎅 Names were already drawn. /santa reset to start over.' };
    if (list.length < 3) return { privateReply: `🎅 Need at least 3 people to draw (have ${list.length}). Everyone types /santa join.` };
    const order = list.map((e) => e.who_key);
    for (let i = order.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [order[i], order[j]] = [order[j], order[i]]; }
    const pairs = order.map((g, i) => [g, order[(i + 1) % order.length]]);
    db.setSantaPairs(code, pairs);
    const byKey = new Map(list.map((e) => [e.who_key, e.name]));
    const wishOf = new Map(list.map((e) => [e.who_key, e.wish]));
    setTimeout(() => { for (const [g, r] of pairs) santaTell(code, g, `🤫🎁 Secret Santa: you’re giving a gift to **${byKey.get(r)}**!${wishOf.get(r) ? ` They wished for: “${wishOf.get(r)}”.` : ''} Don’t tell anyone. (Type /santa any time to see it again.)`); }, 150);
    return { kind: 'roll', text: `🎅 drew names for ${list.length} people! Everyone got a private message with who they’re giving to — type /santa to see yours 🤫` };
  }
  // plain /santa
  if (!me) return { privateReply: list.length ? `🎅 You’re not in this room’s Secret Santa${drawn ? ' (names are already drawn)' : ' — /santa join'}.` : '🎅 Start a Secret Santa: everyone types /santa join, then the host types /santa draw.' };
  if (!me.receiver_key) return { privateReply: `🎅 You’re in! Waiting for the host to /santa draw (${list.length} in so far).${me.wish ? ` Your wish: “${me.wish}”.` : ' Tip: /santa wish a puppy plushie'}` };
  const to = list.find((e) => e.who_key === me.receiver_key);
  return { privateReply: `🤫🎁 You’re giving a gift to **${to ? to.name : '(someone who left)'}**.${to && to.wish ? ` Their wish: “${to.wish}”.` : ''} Shh!${me.wish ? '' : ' (Add your own wish with /santa wish …)'}` };
}

// 💸 Fake Robux — pretend money just for fun (NOT real Roblox Robux: can't be bought, sold or
// traded for anything real). Account-only so it can't be farmed by renaming as a guest.
const ROBUX_NOTE = '(Fake Robux — just for fun on Valk, not real Roblox Robux.)';
function fmtRobux(n) { return `R$ ${Number(n || 0).toLocaleString('en-US')}`; }
function robuxTarget(name, code) {
  const clean = String(name || '').replace(/^@/, '').trim();
  if (!clean) return null;
  const acct = db.getAccountByUsername(clean);
  if (acct) return { id: acct.id, name: acct.username };
  const id = code ? db.getAccountIdForNameInRoom(code, clean) : null;
  return id ? { id, name: clean } : null;
}
function robuxCommand(text, code, ws) {
  const m = text.match(/^\/(?:robux|rbx)(?:\s+([\s\S]*))?$/i);
  if (!m) return null;
  const args = (m[1] || '').trim();
  const sub = (args.split(/\s+/)[0] || '').toLowerCase();
  if (sub === 'top' || sub === 'rich' || sub === 'leaderboard') {
    const top = db.getRobuxLeaderboard(10);
    if (!top.length) return { privateReply: '💸 Nobody has any fake Robux yet — be the first with /robux daily!' };
    const medals = ['🥇', '🥈', '🥉'];
    return { kind: 'roll', text: `💸 Richest on Valk (fake Robux):\n${top.map((r, i) => `${medals[i] || `${i + 1}.`} ${r.username} — ${fmtRobux(r.robux)}`).join('\n')}` };
  }
  if (!ws) return null; // scheduled messages: only /robux top makes sense
  if (!ws.accountId) return { privateReply: `💸 Sign in to an account to get fake Robux. ${ROBUX_NOTE}` };
  const me = ws.accountId;
  if (sub === 'daily' || sub === 'claim') {
    const amount = 25 + crypto.randomInt(76); // 25–100
    const r = db.claimDailyRobux(me, amount, Date.now());
    if (!r.ok) {
      const mins = Math.max(1, Math.ceil(((r.nextAt || Date.now()) - Date.now()) / 60000));
      const wait = mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins}m`;
      return { privateReply: `💸 You already claimed today. Come back in ${wait}! You have ${fmtRobux(r.balance)}.` };
    }
    return { kind: 'roll', text: `💸 claimed their daily ${fmtRobux(amount)} (fake Robux)! Now has ${fmtRobux(r.balance)}.` };
  }
  if (sub === 'give' || sub === 'send' || sub === 'pay') {
    const g = args.match(/^\S+\s+@?(.{1,30}?)\s+(\d{1,9})\s*$/);
    if (!g) return { privateReply: '💸 Usage: /robux give @name 50' };
    const amount = parseInt(g[2], 10);
    if (amount < 1) return { privateReply: '💸 Give at least R$ 1.' };
    const to = robuxTarget(g[1], code);
    if (!to) return { privateReply: `💸 Couldn’t find an account called “${g[1]}”. They need to be signed in.` };
    if (to.id === me) return { privateReply: '💸 You can’t give Robux to yourself 😄' };
    const r = db.transferRobux(me, to.id, amount);
    if (!r.ok) return { privateReply: r.reason === 'poor' ? `💸 Not enough — you only have ${fmtRobux(r.balance)}.` : '💸 That didn’t work, try again.' };
    return { kind: 'roll', text: `💸 gave ${fmtRobux(amount)} (fake Robux) to ${to.name}!` };
  }
  if (sub === 'grant' || sub === 'gift' || sub === 'take') {
    const flair = db.accountFlair(me);
    if (!flair || !flair.admin) return { privateReply: '💸 Only the Valk admin can do that.' };
    const g = args.match(/^\S+\s+@?(.{1,30}?)\s+(\d{1,9})\s*$/);
    if (!g) return { privateReply: `💸 Usage: /robux ${sub} @name 500` };
    const to = robuxTarget(g[1], code);
    if (!to) return { privateReply: `💸 Couldn’t find an account called “${g[1]}”.` };
    const amount = parseInt(g[2], 10) * (sub === 'take' ? -1 : 1);
    const bal = db.addRobux(to.id, amount);
    // Admin gifts are free (made out of thin air) and announced so everyone sees them.
    if (sub !== 'take') return { kind: 'roll', text: `🎁💸 gifted ${fmtRobux(amount)} (free fake Robux) to ${to.name}! They now have ${fmtRobux(bal)}.` };
    return { privateReply: `💸 ${sub === 'take' ? 'Took' : 'Gave'} ${fmtRobux(Math.abs(amount))} ${sub === 'take' ? 'from' : 'to'} ${to.name}. They now have ${fmtRobux(bal)}.` };
  }
  if (sub && sub !== 'balance' && sub !== 'bal') return { privateReply: `💸 Fake Robux: /robux (your balance) · /robux daily · /robux give @name 50 · /robux top${(db.accountFlair(me) || {}).admin ? ' · admin: /robux gift @name 500 (free) · /robux take @name 100' : ''}` };
  const r = db.getRobux(me) || { balance: 0, dailyAt: 0 };
  const ready = Date.now() - r.dailyAt >= 22 * 3600 * 1000;
  return { privateReply: `💸 You have ${fmtRobux(r.balance)}.\n${ready ? '🎁 Your daily Robux is ready — type /robux daily!' : '✅ Daily claimed.'} You also earn R$ 1 per message (up to ${db.ROBUX_CHAT_DAILY_CAP} a day).\nGive some away: /robux give @name 50 · Richest: /robux top\n${ROBUX_NOTE}` };
}

// 🚫 /ban <username> · /unban <username> · /bans — site admins only (db.isSiteAdmin). Bans the
// whole ACCOUNT site-wide: signed out everywhere, kicked out of every room, can't sign back in.
function banCommand(text, ws) {
  const m = text.match(/^\/(ban|unban|bans)(?:\s+@?(\S{1,40}))?\s*$/i);
  if (!m) return null;
  const sub = m[1].toLowerCase();
  const me = ws && ws.accountId ? db.getAccountById(ws.accountId) : null;
  if (!me || !db.isSiteAdmin(me.username)) return { privateReply: '🚫 Only Valk admins can ban accounts.' };
  if (sub === 'bans') {
    const rows = db.listAccountBans();
    return { privateReply: rows.length ? `🚫 Banned accounts (${rows.length}): ${rows.map((r) => r.username).join(', ')}\nUnban with /unban name` : '🚫 Nobody is banned.' };
  }
  if (!m[2]) return { privateReply: `🚫 Usage: /${sub} username` };
  const target = db.getAccountByUsername(m[2]);
  if (!target) return { privateReply: `🚫 There's no account called “${m[2]}”.` };
  if (sub === 'unban') {
    return { privateReply: db.unbanAccount(target.id) ? `✅ Unbanned ${target.username}. They can sign in again.` : `${target.username} isn't banned.` };
  }
  if (target.id === me.id) return { privateReply: "🚫 You can't ban yourself 😄" };
  if (db.isSiteAdmin(target.username)) return { privateReply: "🚫 You can't ban another admin." };
  db.banAccount(target.id, target.username, me.username);
  for (const client of wss.clients) {
    if (client.accountId !== target.id) continue;
    try { client.send(JSON.stringify({ type: 'account-banned', text: '🚫 Your Valk account was banned by an admin.' })); } catch {}
    try { client.close(4001, 'Account banned'); } catch {}
  }
  return { kind: 'roll', text: `🔨 banned the account ${target.username} from Valk.` };
}

function resolveServerCommand(text, room = null, code = null, ws = null) {
  const bc = banCommand(text, ws);
  if (bc) return bc;
  const rc = robuxCommand(text, code, ws);
  if (rc) return rc;
  const sc = santaCommand(text, code, ws);
  if (sc) return sc;
  const pc = roomPetCommand(text, room, code, ws);
  if (pc) return pc;
  const cq = chatQuizCommand(text, room, code);
  if (cq) return cq;
  const ng = numberGameCommand(text, room);
  if (ng) return ng;
  const roll = text.match(/^\/roll(?:\s+(\d*)d(\d+))?\s*$/i);
  if (roll) {
    const count = Math.min(20, Math.max(1, parseInt(roll[1] || '1', 10) || 1));
    const sides = Math.min(1000, Math.max(2, parseInt(roll[2] || '6', 10) || 6));
    const rolls = Array.from({ length: count }, () => crypto.randomInt(1, sides + 1));
    const total = rolls.reduce((a, b) => a + b, 0);
    return { kind: 'roll', text: count === 1 ? `🎲 rolled a d${sides}: ${total}` : `🎲 rolled ${count}d${sides}: ${rolls.join(' + ')} = ${total}` };
  }
  if (/^\/flip\s*$/i.test(text)) return { kind: 'roll', text: `🪙 flipped a coin: ${crypto.randomInt(2) ? 'Heads' : 'Tails'}` };
  // 🎡 /wheel a, b, c — a spinning wheel; Valk picks where it lands (2–12 options).
  const wheel = text.match(/^\/wheel\s+(.+)$/is);
  if (wheel) {
    const options = wheel[1].split(/\s*(?:,|\bor\b|\|)\s*/i).map((o) => o.trim().slice(0, 40)).filter(Boolean).slice(0, 12);
    if (options.length >= 2) {
      const result = crypto.randomInt(options.length);
      return { kind: 'wheel', text: `🎡 spun the wheel: ${options.join(', ')} → **${options[result]}**`, meta: { options, result } };
    }
  }
  // 🎁 /mywrapped — your own year (only you see it; /mywrapped share posts it)
  const mw = text.match(/^\/mywrapped(?:\s+(share))?\s*$/i);
  if (mw && code && ws) {
    const year = new Date().getUTCFullYear();
    const w = db.getMyWrapped({ accountId: ws.accountId || null, name: ws.profile.name, code }, Date.UTC(year, 0, 1), Date.UTC(year + 1, 0, 1));
    const share = !!mw[1];
    if (w.total < 3) return { privateReply: `🎁 Your ${year} Wrapped is nearly empty — chat a bit more and try again!` };
    const lines = [
      share ? `🎁 My ${year} on Valk!` : `🎁 Your ${year} on Valk${ws.accountId ? '' : ' (in this room — sign in to count every room)'}:`,
      `💬 ${w.total.toLocaleString('en-US')} messages${w.rooms > 1 ? ` in ${w.rooms} rooms` : ''}`,
    ];
    if (w.got) lines.push(`💖 ${w.got} reaction${w.got === 1 ? '' : 's'} on ${share ? 'my' : 'your'} messages`);
    if (w.gave) lines.push(`😍 Favourite reaction: ${w.gave.emoji} (used ${w.gave.n}×)`);
    if (w.media) lines.push(`📸 ${w.media} photo${w.media === 1 ? '' : 's'} & video${w.media === 1 ? '' : 's'} shared`);
    if (w.busiest) {
      const d = new Date(`${w.busiest.day}T12:00:00Z`);
      lines.push(`🔥 Chattiest day: ${d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' })} (${w.busiest.n} messages)`);
    }
    if (!share) lines.push('Type /mywrapped share to post this in the room.');
    return share ? { kind: 'roll', text: lines.join('\n') } : { privateReply: lines.join('\n') };
  }
  // 🎁 /wrapped — this room's year so far (messages, top chatters, favourite reactions, busiest day)
  if (/^\/wrapped\s*$/i.test(text) && code) {
    const now = new Date();
    const year = now.getUTCFullYear();
    const w = db.getRoomWrapped(code, Date.UTC(year, 0, 1), Date.UTC(year + 1, 0, 1));
    if (w.total < 5) return { kind: 'roll', text: `🎁 ${year} Wrapped: this room is just getting started — chat some more and try again!` };
    const medals = ['🥇', '🥈', '🥉'];
    const lines = [
      `🎁 This room’s ${year} Wrapped!`,
      `💬 ${w.total.toLocaleString('en-US')} messages from ${w.chatters} ${w.chatters === 1 ? 'person' : 'people'}`,
      `🗣️ Top chatters: ${w.people.map((p, i) => `${medals[i]} ${p.name} (${p.n})`).join('  ')}`,
    ];
    if (w.emojis.length) lines.push(`😍 Favourite reactions: ${w.emojis.map((e) => `${e.emoji}×${e.n}`).join('  ')}`);
    if (w.media) lines.push(`📸 ${w.media} photo${w.media === 1 ? '' : 's'} & video${w.media === 1 ? '' : 's'} shared`);
    if (w.busiest) {
      const d = new Date(`${w.busiest.day}T12:00:00Z`);
      lines.push(`🔥 Busiest day: ${d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' })} (${w.busiest.n} messages)`);
    }
    return { kind: 'roll', text: lines.join('\n') };
  }
  // 💌 /capsule [7d|2w|…] text — a sealed message for the room that opens later (default: New
  // Year's Day 08:00 UTC = midnight on the US west coast, morning in Europe). The words are kept
  // server-side (message secret) until it opens.
  const cap = text.match(/^\/capsule\s+(?:(\d{1,3})\s*(d|days?|w|weeks?|s)\s+)?([\s\S]+)$/i);
  if (cap && code) {
    const words = cap[3].trim().slice(0, 500);
    let opensAt;
    if (cap[1]) {
      const unit = cap[2][0].toLowerCase();
      if (unit === 's' && !process.env.CAPSULE_ALLOW_SECONDS) return null; // tests only
      opensAt = Date.now() + Number(cap[1]) * (unit === 'w' ? 7 * 86400000 : unit === 'd' ? 86400000 : 1000);
      if (unit !== 's' && (Number(cap[1]) < 1 || opensAt - Date.now() > 366 * 86400000)) return { privateReply: '💌 A capsule can open in 1 day up to a year — e.g. /capsule 30d Hello future me!' };
    } else {
      const y = new Date().getUTCFullYear();
      opensAt = Date.UTC(y + 1, 0, 1, 8, 0, 0);
    }
    if (!words) return null;
    const when = new Date(opensAt).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'America/Los_Angeles' });
    return { kind: 'capsule', text: `💌 sealed a time capsule — it opens on ${when}`, meta: { opensAt, sealed: true }, secret: words, capsule: { opensAt } };
  }
  // 🎁 /gift @name — a wrapped present only they can open (or /gift alone: first to tap gets it).
  // What's inside is picked now but kept server-side (message secret) until it's unwrapped.
  const gift = text.match(/^\/gift(?:\s+@?(.{1,30}?))?\s*$/i);
  if (gift) {
    const to = gift[1] ? gift[1].trim() : null;
    return { kind: 'gift', text: to ? `🎁 sent a present to ${to}!` : '🎁 left a present — first to tap it gets it!', meta: { to, opened: false }, secret: String(crypto.randomInt(GIFT_ITEMS.length)) };
  }
  // ❄️ /letitsnow — the host makes it snow for everyone in the room (again to stop)
  if (/^\/(letitsnow|snow\s+(on|off))\s*$/i.test(text) && code && ws) {
    const dbRoom = db.getRoom(code);
    if (!dbRoom) return null;
    if (!isRoomMod(dbRoom, ws)) return { privateReply: '❄️ Only the host can make it snow for the whole room — turn on your own snow in ☰ menu → My settings.' };
    const m2 = text.match(/\s(on|off)\s*$/i);
    const on = m2 ? m2[1].toLowerCase() === 'on' : !dbRoom.snow;
    db.setRoomSnow(code, on);
    setTimeout(() => broadcastRoom(code, { type: 'room-snow', on }), 50);
    return { kind: 'roll', text: on ? '❄️ made it snow in the room! (/letitsnow again to stop)' : '☀️ stopped the snow in the room' };
  }
  // ☃️ /snowball @name — a friendly snowball throw with a random outcome
  const sb = text.match(/^\/snowball(?:\s+@?(.{1,30}))?\s*$/i);
  if (sb) {
    const who = sb[1] ? sb[1].trim() : 'the whole room';
    const outcomes = [
      `☃️ threw a snowball at ${who} — SPLAT! Direct hit! ❄️💥`,
      `☃️ threw a snowball at ${who}… and missed completely 😅`,
      `☃️ threw a snowball at ${who}, but it turned out to be a giant snowman ⛄`,
      `☃️ threw a snowball at ${who} — they caught it and threw it back! 🔁`,
      `☃️ threw a snowball at ${who} — it hit a tree and dumped snow on everyone 🌲❄️`,
      `☃️ threw a snowball at ${who} — perfect hit, right on the hat! 🎩`,
      `☃️ tried to throw a snowball at ${who} but it melted 💧`,
    ];
    return { kind: 'roll', text: outcomes[crypto.randomInt(outcomes.length)] };
  }
  // 🎄 /christmas and /newyear: how long until the next one (server clock, UTC-ish is fine for kids)
  const hol = text.match(/^\/(christmas|xmas|newyear|new\s*year)\s*$/i);
  if (hol) {
    const now = new Date();
    const isXmas = /^(christmas|xmas)$/i.test(hol[1]);
    let target = isXmas ? new Date(now.getFullYear(), 11, 25) : new Date(now.getFullYear() + 1, 0, 1);
    if (isXmas && now >= new Date(now.getFullYear(), 11, 26)) target = new Date(now.getFullYear() + 1, 11, 25);
    const ms = target - now;
    if (isXmas && ms <= 0) return { kind: 'roll', text: '🎄 It’s Christmas Day! Merry Christmas! 🎁' };
    const days = Math.floor(ms / 86400000);
    const hours = Math.floor((ms % 86400000) / 3600000);
    return { kind: 'roll', text: isXmas
      ? `🎄 ${days} day${days === 1 ? '' : 's'} and ${hours} hour${hours === 1 ? '' : 's'} until Christmas! 🎅`
      : `🎆 ${days} day${days === 1 ? '' : 's'} and ${hours} hour${hours === 1 ? '' : 's'} until New Year! 🥳` };
  }
  if (/^\/fortune\s*$/i.test(text)) return { kind: 'roll', text: `🥠 cracked a fortune cookie: “${FORTUNES[crypto.randomInt(FORTUNES.length)]}”` };
  const rate = text.match(/^\/rate\s+(.{1,80})$/is);
  if (rate) {
    const n = crypto.randomInt(0, 11);
    const face = n >= 9 ? '🤩' : n >= 7 ? '😄' : n >= 5 ? '🙂' : n >= 3 ? '😐' : '😬';
    return { kind: 'roll', text: `⭐ Valk rates “${rate[1].trim()}” a ${n}/10 ${face}` };
  }
  const comp = text.match(/^\/compliment(?:\s+@?(.{1,30}))?\s*$/i);
  if (comp) {
    const who = comp[1] ? comp[1].trim() : null;
    const line = COMPLIMENTS[crypto.randomInt(COMPLIMENTS.length)];
    return { kind: 'roll', text: who ? `💐 to ${who}: ${line}` : `💐 ${line}` };
  }
  const ball = text.match(/^\/8ball\s+(.+)$/is);
  if (ball) return { kind: 'roll', text: `🎱 asked: "${ball[1].trim().slice(0, 300)}" — ${EIGHT_BALL[crypto.randomInt(EIGHT_BALL.length)]}` };
  const pick = text.match(/^\/pick\s+(.+)$/is);
  if (pick) {
    const options = pick[1].split(/\s*(?:,|\bor\b)\s*/i).map((o) => o.trim()).filter(Boolean).slice(0, 20);
    if (options.length >= 2) return { kind: 'roll', text: `🤔 picked from ${options.join(', ')}: **${options[crypto.randomInt(options.length)]}**` };
  }
  const cd = text.match(/^\/countdown\s+(\d+(?:\.\d+)?)\s*(s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?)\b\s*([\s\S]*)$/i);
  if (cd) {
    const unit = { s: 1000, m: 60000, h: 3600000 }[cd[2][0].toLowerCase()];
    const ms = Math.round(parseFloat(cd[1]) * unit);
    if (ms >= 5000 && ms <= 24 * 3600000) {
      return { kind: 'countdown', text: cd[3].trim().slice(0, 200) || 'Countdown', meta: { endsAt: Date.now() + ms } };
    }
  }
  const fx = text.match(/^\/(confetti|hearts|snow|stars|fireworks)\b\s*([\s\S]*)$/i);
  if (fx) {
    const effect = fx[1].toLowerCase();
    const label = { confetti: '🎉', hearts: '💖', snow: '❄️', stars: '✨', fireworks: '🎆' }[effect];
    return { kind: 'effect', text: fx[2].trim().slice(0, 300) || label, meta: { effect } };
  }
  const rps = text.match(/^\/rps\s+(rock|paper|scissors|r|p|s)\s*$/i);
  if (rps) {
    const names = ['rock', 'paper', 'scissors'];
    const icon = { rock: '🪨', paper: '📄', scissors: '✂️' };
    const mine = names.find((n) => n[0] === rps[1][0].toLowerCase());
    const valk = names[crypto.randomInt(3)];
    const diff = (names.indexOf(mine) - names.indexOf(valk) + 3) % 3;
    const result = diff === 0 ? "It's a tie!" : diff === 1 ? 'They win! 🏆' : 'Valk wins! 🤖';
    return { kind: 'roll', text: `✊ played ${icon[mine]} ${mine} vs Valk's ${icon[valk]} ${valk} — ${result}` };
  }
  const num = text.match(/^\/number(?:\s+(-?\d{1,9})\s*(?:-|to|\s)\s*(-?\d{1,9}))?\s*$/i);
  if (num) {
    let lo = num[1] != null ? parseInt(num[1], 10) : 1;
    let hi = num[2] != null ? parseInt(num[2], 10) : 100;
    if (lo > hi) [lo, hi] = [hi, lo];
    if (hi > lo) return { kind: 'roll', text: `🔢 picked a number from ${lo} to ${hi}: **${crypto.randomInt(lo, hi + 1)}**` };
  }
  const teams = text.match(/^\/teams\s+(\d{1,2})\s+(.+)$/is);
  if (teams) {
    const n = parseInt(teams[1], 10);
    const people = teams[2].split(/\s*,\s*|\s+/).map((x) => x.trim()).filter(Boolean).slice(0, 40);
    if (n >= 2 && n <= 10 && people.length >= n) {
      for (let i = people.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [people[i], people[j]] = [people[j], people[i]]; }
      const groups = Array.from({ length: n }, () => []);
      people.forEach((p, i) => groups[i % n].push(p));
      return { kind: 'roll', text: `👥 split into ${n} teams — ` + groups.map((g, i) => `Team ${i + 1}: ${g.join(', ')}`).join(' · ') };
    }
  }
  if (/^\/(?:icebreaker|question|qotd)\s*$/i.test(text)) return { kind: 'icebreaker', text: ICEBREAKERS[crypto.randomInt(ICEBREAKERS.length)] };
  const ttal = text.match(/^\/(?:2truths|twotruths|ttal)\s+([\s\S]+)$/i);
  if (ttal) {
    const parts = ttal[1].split('|').map((p) => p.trim()).filter(Boolean);
    const starred = parts.map((p, i) => (p.startsWith('*') ? i : -1)).filter((i) => i >= 0);
    if (parts.length === 3 && starred.length === 1) {
      const statements = parts.map((p) => p.replace(/^\*\s*/, '').slice(0, 140));
      if (statements.every(Boolean)) return { kind: 'ttal', text: 'Two truths and a lie', meta: { statements, votes: {}, revealed: false }, secret: String(starred[0]) };
    }
  }
  // ❓ /quiz Question? | answer | *right answer | answer — like a poll, but one answer is right
  // (only the asker knows which until they reveal it).
  const myq = text.match(/^\/quiz\s+([\s\S]+)$/i);
  if (myq) {
    const parts = myq[1].split('|').map((p) => p.trim()).filter(Boolean);
    const question = (parts.shift() || '').slice(0, 200);
    const starred = parts.map((p, i) => (p.startsWith('*') ? i : -1)).filter((i) => i >= 0);
    if (question && parts.length >= 2 && parts.length <= 6 && starred.length === 1) {
      const options = parts.map((p) => p.replace(/^\*\s*/, '').slice(0, 100));
      if (options.every(Boolean)) return { kind: 'myquiz', text: question, meta: { question, options, votes: {}, revealed: false }, secret: String(starred[0]) };
    }
  }
  const watch = text.match(/^\/watch\s+(\S+)\s*([\s\S]*)$/i);
  if (watch) {
    const videoId = youtubeIdFrom(watch[1]);
    if (videoId) return { kind: 'watch', text: watch[2].trim().slice(0, 120) || 'Watch together', meta: { videoId } };
  }
  const story = text.match(/^\/story\s+([\s\S]+)$/i);
  if (story) {
    const first = story[1].replace(/\s+/g, ' ').trim().slice(0, STORY_LINE_MAX);
    if (first) return { kind: 'story', text: 'Story', meta: { lines: [{ t: first, by: null }] } };
  }
  const todo = text.match(/^\/(?:todo|checklist|list)\s+([\s\S]+)$/i);
  if (todo) {
    let body = todo[1].trim();
    let title = 'To-do';
    const colon = body.match(/^([^:\n,]{1,80}):\s*([\s\S]+)$/);
    if (colon) { title = colon[1].trim(); body = colon[2]; }
    const items = body.split(/\s*(?:\n|,)\s*/).map((x) => x.replace(/^[-*•]\s*/, '').trim().slice(0, CHECKLIST_ITEM_MAX)).filter(Boolean).slice(0, CHECKLIST_MAX_ITEMS);
    if (items.length) return { kind: 'checklist', text: title, meta: { items: items.map((t) => ({ t, d: null })) } };
  }
  const me = text.match(/^\/me\s+(.+)$/is);
  if (me) return { kind: 'me', text: me[1].trim() };
  return null;
}

function isRoomCohost(dbRoom, ws) {
  return !!(dbRoom && ws.accountId && db.isRoomCohost(dbRoom.code, ws.accountId));
}
function isRoomMod(dbRoom, ws) {
  return isRoomHost(dbRoom, ws) || isRoomCohost(dbRoom, ws);
}
// Is the person called targetName (in this room) the host or a co-host? Co-hosts may moderate
// regular members only — never the host or each other.
function isProtectedFromCohost(dbRoom, room, targetName) {
  if (!dbRoom) return false;
  const targetClient = room && [...room.clients].find((c) => c.profile && c.profile.name === targetName);
  const acct = (targetClient && targetClient.accountId)
    || (room && room.recentAccountsByName && room.recentAccountsByName.get(targetName))
    || null;
  if (dbRoom.host_account_id ? acct === dbRoom.host_account_id : dbRoom.host_name === targetName) return true;
  return !!(acct && db.isRoomCohost(dbRoom.code, acct));
}
const MAX_COHOSTS = 10;
function sendCohostsUpdate(code) {
  const room = rooms.get(code);
  if (!room) return;
  const cohosts = db.getRoomCohosts(code);
  const ids = new Set(cohosts.map((c) => c.accountId));
  for (const client of room.clients) {
    send(client, { type: 'cohosts-updated', cohosts: cohosts.map((c) => c.name), isCohost: !!(client.accountId && ids.has(client.accountId)) });
  }
  broadcastRoom(code, { type: 'presence', users: roomUsers(code) });
}

// Shared by kick-user/mute-user/ban-user (host check + target-name parsing + in-memory room
// lookup) — was copy-pasted verbatim at all three call sites. unmute-user isn't included: its
// shape genuinely differs (no empty/self-name guard, doesn't bail if the room is already gone),
// so folding it in here would risk a subtle behavior change rather than a pure extraction.
function resolveModerationTarget(ws, msg) {
  // Shared by kick/mute/ban — host-only, but a flood still costs a synchronous DB write plus a
  // full room broadcast every call, blocking the shared event loop for every room on the server,
  // not just the attacker's own.
  if (isWsMsgRateLimited(ws)) return null;
  const dbRoom = db.getRoom(ws.room);
  if (!isRoomMod(dbRoom, ws)) return null;
  const targetName = String(msg.name || '').trim();
  if (!targetName || targetName === ws.profile.name) return null;
  const room = rooms.get(ws.room);
  if (!room) return null;
  if (!isRoomHost(dbRoom, ws) && isProtectedFromCohost(dbRoom, room, targetName)) {
    send(ws, { type: 'error', message: "Co-hosts can't do that to the host or another co-host" });
    return null;
  }
  return { dbRoom, room, targetName };
}

wss.on('connection', (ws, req) => {
  // Paired with the heartbeat setInterval above — a client starts "alive" so it survives until the
  // first ping cycle, and any real pong response (browsers/ws clients answer pings automatically,
  // no application code involved) refreshes it.
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  // Registered before anything else, including the connect-rate-limit check right below that can
  // close the connection immediately — without a listener for the 'error' event, Node's
  // EventEmitter throws an unhandled 'error' as an uncaught exception, which escapes past any
  // try/catch (this happens at the stream/frame level, not application code) into the
  // process-level uncaughtException handler near the top of this file, which deliberately calls
  // process.exit(1) — turning ONE bad frame from ANY connected client into a crash of the entire
  // server for every single connected user. Registering this any later left a real gap: a
  // connection rejected by isWsConnectRateLimited below (closed before this line used to run) had
  // no error protection at all during its own rejection.
  ws.on('error', (err) => {
    // reportError itself does a synchronous DB write — if that throws (locked/corrupted DB, disk
    // full, whatever), the exception would propagate back out through ws's own internal emit()
    // call stack rather than through this file's application code, right back to the exact
    // uncaught-exception crash this handler exists to prevent. try/catch this specific call so a
    // failure to *log* the error can never itself become the crash.
    try {
      reportError('server', err, { wsConnectionError: true });
    } catch {
      // Deliberately swallowed — see comment above.
    }
  });
  // Only used to defend against a single IP claiming an outsized share of one stream's
  // viewer slots (see MAX_SCORPTURE_VIEWERS_PER_IP below) — 'trust proxy' above only affects
  // req.ip on HTTP routes, not this raw upgrade request, so the X-Forwarded-For header (set by
  // the same local reverse proxy) is read directly here. isFromTrustedProxy (see its own comment
  // near 'trust proxy' above) gates that read the same way Express's own trust-proxy setting
  // would — without it, a direct connection to this port could forge X-Forwarded-For outright.
  const xff = isFromTrustedProxy(req.socket.remoteAddress) ? req.headers['x-forwarded-for'] : null;
  ws._ip = (xff ? xff.split(',')[0].trim() : null) || req.socket.remoteAddress || 'unknown';
  if (isWsConnectRateLimited(ws._ip)) {
    ws.close(1013, 'Too many connections too quickly — slow down a bit.');
    return;
  }
  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    // JSON.parse("null") succeeds and returns null (not caught above) — every dispatch check
    // below assumes msg is an object and reads msg.type unconditionally, which throws on null
    // (and would throw the same way on a bare number/string/boolean, though only null is valid
    // JSON that isn't also a plain object/array). That throw used to escape uncaught (the catch
    // block further down reads msg.type on the same null a second time while building its error
    // context, throwing again with nothing left to catch it) straight into the process-level
    // uncaughtException handler, which calls process.exit(1) — a single `ws.send("null")` from
    // any connected client killed the entire server for every room/user, not just that connection.
    if (!msg || typeof msg !== 'object') return;

    // The entire dispatch below is one big try/catch: a bug in any single message handler
    // must not kill this connection's message loop (or, since all clients share one process,
    // every other connection too). See reportError() near the top of this file.
    try {
    if (msg.type === 'join-server') {
      // No rate limit here meant any client (no prior room join needed — this is the very first
      // message a connection can send) could flood broadcastWorldwideCount() below, which does
      // two full passes over every connected client on the whole server, not just one room.
      if (isWsMsgRateLimited(ws)) return;
      const name = String(msg.username || 'Anonymous').slice(0, 30).trim() || 'Anonymous';
      const saved = db.getProfile(name);
      ws.profile = {
        name,
        sub: crypto.randomUUID(),
        avatarUrl: saved ? saved.avatar_url : null,
        status: saved ? saved.status : null,
      };
      // Found by the landing/room-join-flow correctness audit: an expired/invalid accountToken
      // was silently ignored here — the client never learned its token was rejected, so its
      // account panel/menu kept showing "signed in" indefinitely while cross-device sync,
      // friends, and push silently did nothing. accountTokenInvalid (only true when a token was
      // actually supplied but didn't resolve to a real session, never merely "no token sent") lets
      // the client clear its stale local token and re-render as signed-out instead of leaving that
      // misleading zombie state up.
      let accountTokenInvalid = false;
      if (msg.accountToken) {
        const account = db.getSessionAccount(String(msg.accountToken));
        if (account) registerAccountConnection(ws, account.id);
        else accountTokenInvalid = true;
      }
      ws.guestPass = msg.guestPass && db.getGuestPass(String(msg.guestPass)) ? String(msg.guestPass).slice(0, 100) : null;
      // A random id the browser keeps (shared by all its tabs): lets one person have many tabs in
      // the same room under one name (see sameOwner) instead of each new tab kicking the last.
      if (typeof msg.deviceId === 'string' && /^[\w-]{8,64}$/.test(msg.deviceId)) ws.deviceId = msg.deviceId;
      send(ws, { type: 'joined-server', profile: ws.profile, accountTokenInvalid });
      broadcastWorldwideCount();
      return;
    }

    // Sent right after a guest redeems a promo code, so their next messages carry the flair
    // without a reconnect. Only ever accepts a token that resolves to a live pass.
    if (msg.type === 'set-guest-pass') {
      if (isWsMsgRateLimited(ws)) return;
      if (msg.guestPass && db.getGuestPass(String(msg.guestPass))) ws.guestPass = String(msg.guestPass).slice(0, 100);
      return;
    }

    // Scorpture (videos.html) opens its own WebSocket, independent of the room-oriented
    // join-server flow above — it has no room, no display-name profile, just an account. This is
    // the minimal registration it needs: resolve the token, register in accountConnections (so a
    // viewer can look a streamer up by username -> account id), and nothing else.
    if (msg.type === 'scorpture-hello') {
      const account = msg.accountToken ? db.getSessionAccount(String(msg.accountToken)) : null;
      if (account) registerAccountConnection(ws, account.id);
      send(ws, { type: 'scorpture-hello-ack', username: account ? account.username : null });
      return;
    }

    if (msg.type === 'scorpture-go-live') {
      if (!ws.accountId) return;
      // Fans out a real push notification to every subscriber on every call (notifyScorptureSubscribers
      // below) — same reason POST /api/scorpture/videos gates this with isPostMediaRateLimited.
      if (isWsMsgRateLimited(ws)) return;
      const title = String(msg.title || 'Untitled stream').slice(0, 100).trim() || 'Untitled stream';
      const account = db.getAccountById(ws.accountId);
      if (!account) return;
      // A stale tab still registered as this account's live stream (e.g. a second tab, or this
      // same tab calling go-live again after a reconnect) must be properly torn down — its
      // viewers notified via endScorptureLive — before this one takes over. Without this, the
      // stale tab's later close/end-live would blow away *this* stream's viewers instead of its
      // own, since both were only ever keyed by accountId with no way to tell tabs apart.
      if (liveStreams.has(ws.accountId)) endScorptureLive(ws.accountId);
      liveStreams.set(ws.accountId, { ws, username: account.username, title, startedAt: Date.now(), viewers: new Map(), viewerIps: new Map() });
      send(ws, { type: 'scorpture-go-live-ack', ok: true });
      notifyScorptureSubscribers(ws.accountId, { title: `${account.username} is live`, body: title });
      return;
    }

    if (msg.type === 'scorpture-end-live') {
      // Only end the stream if this connection is the one actually on file — a stale/superseded
      // tab (see scorpture-go-live above) explicitly ending "its" stream must not tear down a
      // newer one that already replaced it.
      if (ws.accountId) {
        const stream = liveStreams.get(ws.accountId);
        if (stream && stream.ws === ws) endScorptureLive(ws.accountId);
      }
      return;
    }

    if (msg.type === 'scorpture-watch-live') {
      // Rate-limited (not scorpture-leave-live, its counterpart below — that one only ever does
      // cleanup, and throttling it risks leaving stream.viewers/viewerIps stuck over-counted,
      // defeating the very cap this is meant to protect). Without this, a single connection
      // could loop watch→leave against one streamer as fast as the network allows, each cycle
      // forcing that streamer's browser to open/close a fresh RTCPeerConnection — an
      // unauthenticated DoS against a specific broadcaster's tab.
      if (isWsMsgRateLimited(ws)) return;
      const streamerAccount = db.getAccountByUsername(String(msg.streamerUsername || '').trim());
      const stream = streamerAccount ? liveStreams.get(streamerAccount.id) : null;
      if (!stream) {
        send(ws, { type: 'scorpture-watch-ack', live: false });
        return;
      }
      // Watching is anonymous-by-design (no sign-in required), but a signed-in viewer who's
      // blocked (either direction) shouldn't be able to watch/signal with this streamer at all —
      // same block enforcement every other cross-account channel already respects.
      if (ws.accountId && db.isBlockedBetween(streamerAccount.id, ws.accountId)) {
        send(ws, { type: 'scorpture-watch-ack', live: false });
        return;
      }
      // A connection can only ever watch one stream at a time (ws.scorptureViewerId is a single
      // scalar field) — clear out any prior viewer registration first, whether it's for this same
      // stream or a different one. Without this, repeated watch-live calls from the same socket
      // (same streamer or switching streamers) leak an orphaned entry into stream.viewers on every
      // call — never removed since ws.scorptureViewerId just gets overwritten — and force the
      // streamer's browser to open a brand-new RTCPeerConnection each time.
      if (ws.scorptureStreamerAccountId) leaveScorptureLive(ws);
      if (stream.viewers.size >= MAX_SCORPTURE_VIEWERS) {
        send(ws, { type: 'scorpture-watch-ack', live: false });
        return;
      }
      // No sign-in is required to watch (by design — anonymous spectating), so there's nothing
      // to rate-limit auth attempts against; instead cap concurrent viewer slots per IP so one
      // machine can't force the streamer's browser to open hundreds of RTCPeerConnections or eat
      // a large share of the global MAX_SCORPTURE_VIEWERS budget.
      const viewerIp = ws._ip || 'unknown';
      const ipCount = stream.viewerIps.get(viewerIp) || 0;
      if (ipCount >= MAX_SCORPTURE_VIEWERS_PER_IP) {
        send(ws, { type: 'scorpture-watch-ack', live: false });
        return;
      }
      stream.viewerIps.set(viewerIp, ipCount + 1);
      ws._scorptureViewerIp = viewerIp;
      const viewerId = crypto.randomUUID();
      stream.viewers.set(viewerId, ws);
      ws.scorptureStreamerAccountId = streamerAccount.id;
      ws.scorptureViewerId = viewerId;
      if (stream.obs) {
        // OBS streams have no broadcaster tab to negotiate WebRTC with — the viewer entry above
        // is still kept (viewer count + live chat), but video comes from the HLS playlist.
        send(ws, { type: 'scorpture-watch-ack', live: true, title: stream.title, obs: true, hlsUrl: `/scorpture-hls/${encodeURIComponent(stream.username)}/index.m3u8` });
        return;
      }
      send(ws, { type: 'scorpture-watch-ack', live: true, title: stream.title });
      send(stream.ws, { type: 'scorpture-viewer-joined', viewerId });
      return;
    }

    if (msg.type === 'scorpture-leave-live') {
      leaveScorptureLive(ws);
      return;
    }

    // Generic SDP offer/answer + ICE relay, both directions. A viewer only ever has one
    // streamer, so it addresses implicitly via ws.scorptureStreamerAccountId; the streamer
    // addresses a specific viewer explicitly via msg.viewerId (it may be broadcasting to several).
    if (msg.type === 'scorpture-signal') {
      // Real signaling traffic is naturally low-volume (a handful of SDP/ICE messages per call
      // setup), so this is cheap insurance rather than a load-bearing limit — but it was missing
      // entirely, unlike every other WS path that relays content to another connection.
      if (isWsMsgRateLimited(ws)) return;
      // A single connection can be simultaneously live (broadcasting) AND watching someone else's
      // stream (the mini-widget lets you keep your own stream running while browsing elsewhere) —
      // ws.scorptureStreamerAccountId being set doesn't mean every scorpture-signal this connection
      // sends is viewer-to-broadcaster traffic. msg.viewerId is only ever set by a broadcaster
      // addressing one specific viewer of its own (see the comment above), so check that first and
      // only fall back to "I'm a viewer, forward to the streamer I'm watching" when it's absent.
      // Previously the viewer branch fired unconditionally whenever scorptureStreamerAccountId was
      // set, silently rerouting a simultaneous broadcaster's own outbound signaling to whichever
      // OTHER stream they were watching instead of to their real viewers — any viewer joining
      // during that window never received an SDP offer/ICE candidate and was stuck on an eternal
      // "connecting" spinner, with no error anywhere.
      if (ws.accountId && msg.viewerId) {
        const stream = liveStreams.get(ws.accountId);
        // Gate on this actually being the stream's on-file connection, not just "same account as
        // the broadcaster" — mirrors the check scorpture-end-live already uses. Without it, a
        // second tab/device signed into the same account as an active broadcaster could inject
        // signaling into that stream's real viewers despite not holding their RTCPeerConnections
        // (self-harm only — glitches your own stream's negotiation, can't reach another account's
        // stream — but the same-tab-only invariant is worth enforcing consistently, not just here).
        const viewerWs = stream && stream.ws === ws && stream.viewers.get(msg.viewerId);
        if (viewerWs) send(viewerWs, { type: 'scorpture-signal', signal: msg.signal });
        return;
      }
      if (ws.scorptureStreamerAccountId) {
        const stream = liveStreams.get(ws.scorptureStreamerAccountId);
        if (stream) send(stream.ws, { type: 'scorpture-signal', viewerId: ws.scorptureViewerId, signal: msg.signal });
      }
      return;
    }

    // Live chat — one flat broadcast to the streamer + every current viewer (including the
    // sender, so their own message renders the same way whether they sent it or received it
    // back). Sign-in required (need a real username to attribute it to); watching itself doesn't.
    if (msg.type === 'scorpture-live-chat') {
      const text = String(msg.text || '').slice(0, 300).trim();
      if (!text || !ws.accountId) return;
      const account = db.getAccountById(ws.accountId);
      if (!account) return;
      const streamerAccountId = ws.scorptureStreamerAccountId || ws.accountId;
      const stream = liveStreams.get(streamerAccountId);
      if (!stream) return;
      // Same block enforcement every other cross-account channel already respects — a no-op when
      // streamerAccountId is this same sender's own id (the broadcaster chatting in their own
      // stream), since an account can't be blocked with itself.
      if (db.isBlockedBetween(ws.accountId, streamerAccountId)) return;
      // Same flood gate as regular chat/DM messages — was missing here, letting an unthrottled
      // viewer spam every other viewer + the streamer at unlimited speed.
      if (isWsMsgRateLimited(ws)) return;
      // 🛡️ Streamer moderation: banned from this channel's chat, or timed out for a few minutes.
      if (account.id !== streamerAccountId) {
        if (db.isScorptureChatBanned(streamerAccountId, account.id)) { send(ws, { type: 'scorpture-live-chat-blocked', message: "You've been banned from this channel's chat." }); return; }
        const until = stream.timeouts && stream.timeouts.get(account.id);
        if (until && until > Date.now()) { send(ws, { type: 'scorpture-live-chat-blocked', message: `You're timed out from chat for ${Math.ceil((until - Date.now()) / 60000)} more minute(s).` }); return; }
      }
      const chatMsg = { type: 'scorpture-live-chat', id: crypto.randomBytes(6).toString('hex'), username: account.username, text, at: Date.now() };
      // Kept for the stream replay's chat playback.
      stream.chatLog = stream.chatLog || [];
      if (stream.chatLog.length < 5000) stream.chatLog.push({ id: chatMsg.id, at: chatMsg.at, username: account.username, text });
      send(stream.ws, chatMsg);
      for (const viewerWs of stream.viewers.values()) send(viewerWs, chatMsg);
      for (const overlayWs of chatOverlays.get(streamerAccountId) || []) send(overlayWs, chatMsg);
      stream.chatters = stream.chatters || new Set();
      if (account.id !== streamerAccountId) stream.chatters.add(account.username);
      // 📊 Viewers vote in an on-stream poll by typing the option number.
      const poll = streamPolls.get(streamerAccountId);
      const vote = text.match(/^\s*([1-9])\s*$/);
      if (poll && poll.open && vote && Number(vote[1]) <= poll.options.length) {
        poll.votes.set(account.username, Number(vote[1]) - 1);
        broadcastOverlay(streamerAccountId, pollStateMsg(streamerAccountId));
      }
      // 🤖 !commands
      const reply = text.startsWith('!') ? streamChatCommand(streamerAccountId, text) : null;
      if (reply) {
        const now = Date.now();
        stream.lastBotAt = stream.lastBotAt || {};
        const key = text.toLowerCase().split(/\s/)[0];
        if (now - (stream.lastBotAt[key] || 0) > 5000) { stream.lastBotAt[key] = now; setTimeout(() => streamBotSay(streamerAccountId, reply), 300); }
      }
      return;
    }

    // 🛡️ Live chat moderation — only the streamer, on their own live stream.
    if (msg.type === 'scorpture-live-mod') {
      if (!ws.accountId || isWsMsgRateLimited(ws)) return;
      const stream = liveStreams.get(ws.accountId);
      const action = String(msg.action || '');
      if (action === 'delete') {
        if (!stream) return;
        const id = String(msg.messageId || '');
        if (stream.chatLog) stream.chatLog = stream.chatLog.filter((m) => m.id !== id);
        const del = { type: 'scorpture-live-chat-delete', id };
        send(stream.ws, del);
        for (const v of stream.viewers.values()) send(v, del);
        broadcastOverlay(ws.accountId, del);
        return;
      }
      const target = db.getAccountByUsername(String(msg.username || ''));
      if (!target || target.id === ws.accountId) return;
      if (action === 'timeout') {
        if (!stream) return;
        stream.timeouts = stream.timeouts || new Map();
        stream.timeouts.set(target.id, Date.now() + 5 * 60000);
        streamBotSay(ws.accountId, `⏱️ ${target.username} was timed out for 5 minutes.`);
      } else if (action === 'ban' || action === 'unban') {
        db.setScorptureChatBan(ws.accountId, target.id, target.username, action === 'ban');
        if (action === 'ban') streamBotSay(ws.accountId, `🚫 ${target.username} was banned from chat.`);
      } else return;
      send(ws, { type: 'scorpture-live-mod-ok', action, username: target.username });
      return;
    }

    // 💬 OBS chat box: chat-overlay.html?u=<username> listens to that channel's live chat. Read-only
    // (the same messages any viewer of the stream sees) and doesn't count as a viewer.
    if (msg.type === 'scorpture-chat-overlay') {
      if (isWsMsgRateLimited(ws)) return;
      const streamer = db.getAccountByUsername(String(msg.username || '').slice(0, 40));
      if (!streamer) { send(ws, { type: 'scorpture-chat-overlay-error', message: 'No Scorpture channel with that name' }); return; }
      leaveChatOverlay(ws);
      if (!chatOverlays.has(streamer.id)) chatOverlays.set(streamer.id, new Set());
      const set = chatOverlays.get(streamer.id);
      if (set.size >= 20) return; // a handful of OBS scenes, not unlimited sockets
      set.add(ws);
      ws.chatOverlayFor = streamer.id;
      send(ws, { type: 'scorpture-chat-overlay-ok', username: streamer.username, live: liveStreams.has(streamer.id) });
      send(ws, overlayStatus(streamer.id));
      send(ws, pollStateMsg(streamer.id));
      return;
    }

    // Build Craft and Geometry Wave each open their own WebSocket connection from their own page
    // (not the chat page), so these never go through 'join-server' / ws.profile — handled here,
    // before the chat-identity gate below.
    if (msg.type === 'bc-join') {
      // Every *-join handler funnels into getOrCreateRoom (real DB writes, can manufacture a
      // brand-new room+world from any arbitrary code) and setRoomActivity (another DB write plus
      // a full room broadcast) with zero prior dedup — a raw client resending this could flood
      // both at the raw message rate. Same shared gate every other write/broadcast path uses.
      if (isWsMsgRateLimited(ws)) return;
      const code = String(msg.code || '').toUpperCase().trim();
      const name = String(msg.name || 'Player').slice(0, 30).trim() || 'Player';
      const color = /^#[0-9a-fA-F]{6}$/.test(msg.color || '') ? msg.color : '#2fb6ac';
      if (!code) return;
      if (db.isBannedFromRoom(code, ws.accountId || null, name)) {
        send(ws, { type: 'bc-join-error', message: "You've been banned from this room" });
        return;
      }
      // Without this, a second bc-join on the same connection for a different room overwrites
      // ws.bcRoom without ever removing this ws from the OLD room's bc.players Map — same class of
      // bug fg-join's own comment documents. The stale entry is unreachable (its ws no longer
      // reports ws.bcRoom === that room), so real disconnect cleanup never finds it, permanently
      // pinning that old room's whole state (chat history, voice, every other minigame) in memory.
      if (ws.bcRoom === code) return;
      if (ws.bcRoom) leaveBc(ws);
      const room = getOrCreateRoom(code);
      if (!room.bc) {
        // A room absent from memory (server restart) might still have a saved world in
        // SQLite — hydrate seed + overrides from there instead of generating a fresh one,
        // the same pattern chat history and whiteboard strokes already use.
        let world = db.getBcWorld(code);
        if (!world) {
          const seed = Math.floor(Math.random() * 2 ** 31);
          db.createBcWorld(code, seed);
          world = { seed };
        }
        // Claims are now persisted (see db.js's bc_claims table comment) -- previously always
        // started as [] here, so any claim made in a session silently vanished once the room's
        // last player left and this branch ran again on the next join.
        room.bc = { seed: world.seed, overrides: new Map(db.getBcOverrides(code)), players: new Map(), dayNightOffsetMs: 0, sleeping: new Set(), claims: db.getBcClaims(code) };
      }
      if (room.bc.players.size >= MAX_GAME_PLAYERS) {
        send(ws, { type: 'bc-full' });
        return;
      }
      const id = crypto.randomUUID();
      ws.bcRoom = code;
      ws.bcId = id;
      // A stable per-browser id (localStorage-generated, see buildcraft.js) used for land-claim
      // ownership instead of display name — two players sharing a name (plausible with the
      // default "Player") used to treat each other's claims as their own. Optional: an older
      // client that hasn't picked this up yet just falls back to the legacy name-based check.
      const stableId = typeof msg.playerId === 'string' ? msg.playerId.slice(0, 64) : null;
      const players = [...room.bc.players.values()].map((p) => ({ id: p.id, name: p.name, x: p.x, y: p.y, z: p.z, yaw: p.yaw, health: p.health, color: p.color, armorTier: p.armorTier || null }));
      // gameMode starts unset (treated as survival by applyBcDamage) — bc-join fires the instant
      // the socket opens, before the player has actually picked Creative/Survival on the start
      // screen; the real value arrives moments later via bc-set-mode once they click a mode.
      room.bc.players.set(ws, { id, name, stableId, x: 0, y: 2.4, z: 0, yaw: 0, health: BC_MAX_HEALTH, lastPunchAt: 0, lastDamageAt: 0, armorReduction: 0, armorTier: null, color, gameMode: null });
      send(ws, {
        type: 'bc-init',
        id,
        seed: room.bc.seed,
        overrides: [...room.bc.overrides.entries()],
        players,
        dayNightOffsetMs: room.bc.dayNightOffsetMs || 0,
        claims: (room.bc.claims || []).map((c) => bcClaimForClient(c, { stableId, name })),
      });
      broadcastBc(code, { type: 'bc-player-joined', id, name, color }, ws);
      setRoomActivity(code, name, 'bc');
      return;
    }

    if (msg.type === 'bc-block' && ws.bcRoom) {
      // Unlike bc-pos (which got the same isStrokeRateLimited gate for the same reason — the
      // standard chat gate is too tight for legitimate fast play), buildcraft.js sends one
      // bc-block per break/place with no client-side batching/throttling, so a fast player mining
      // several blocks in quick succession is real, expected traffic, not just an attacker.
      if (isStrokeRateLimited(ws)) return;
      const room = rooms.get(ws.bcRoom);
      if (!room || !room.bc) return;
      // Land-claim protection was previously enforced client-side only (buildcraft.js's own
      // isCellClaimedByOther checks before ever sending bc-block) — a raw WS client bypassing
      // that JS entirely (or a modified build) could ignore claims completely, since this handler
      // never checked them itself. `me` may be undefined for a connection that reconnected
      // mid-session without a fresh bc-join; in that case fall back to rejecting any claimed cell
      // outright rather than risking a false "it's mine" match via bcClaimOwnedBy.
      const me = room.bc.players.get(ws);
      const claims = room.bc.claims || [];
      const isClaimedByOther = (x, z) => claims.some((c) => (!me || !bcClaimOwnedBy(c, me)) && Math.hypot(x - c.x, z - c.z) <= c.radius);
      const rawChanges = Array.isArray(msg.changes) ? msg.changes.slice(0, 2000) : [];
      const validChanges = [];
      const persistEntries = [];
      for (const c of rawChanges) {
        const type = (c.t === null || c.t === undefined) ? null : (c.t | 0);
        if (type !== null && (type < 0 || type > BC_MAX_BLOCK_TYPE)) continue;
        // Block type already had this bound (BC_MAX_BLOCK_TYPE) but the coordinates themselves
        // didn't, unlike every other position field in this game (bc-pos, gw-pos, sw-pos all
        // clamp to BC_MAX_COORD) -- an out-of-range override persists to SQLite forever and grows
        // every future joiner's bc-init payload, so reject rather than clamp (a clamp would still
        // let someone pile up thousands of garbage entries at the boundary).
        const bx = c.x | 0, by = c.y | 0, bz = c.z | 0;
        if (Math.abs(bx) > BC_MAX_COORD || Math.abs(by) > BC_MAX_COORD || Math.abs(bz) > BC_MAX_COORD) continue;
        if (isClaimedByOther(bx, bz)) continue;
        const key = `${bx},${by},${bz}`;
        room.bc.overrides.set(key, type);
        persistEntries.push([key, type]);
        validChanges.push({ x: bx, y: by, z: bz, t: type });
      }
      if (persistEntries.length) db.setBcOverrides(ws.bcRoom, persistEntries);
      // Evict oldest-changed cells once over BC_MAX_OVERRIDES — Map iteration order is insertion
      // order, so the first keys() are the longest-standing overrides. Mirrored in the DB by
      // setBcOverrides itself (see db.js) so a room that empties out and reloads from disk can't
      // resurrect the unbounded pre-cap history.
      while (room.bc.overrides.size > BC_MAX_OVERRIDES) {
        room.bc.overrides.delete(room.bc.overrides.keys().next().value);
      }
      if (validChanges.length) broadcastBc(ws.bcRoom, { type: 'bc-block', changes: validChanges }, ws);
      return;
    }

    if (msg.type === 'bc-pos' && ws.bcRoom) {
      // No throttle at all before this — a raw WS client ignoring buildcraft.js's own 120ms
      // client-side send throttle (updateBcPosBroadcast) could flood the whole room with
      // position broadcasts. The standard chat gate (isWsMsgRateLimited, ~1.3/sec) would be far
      // too tight for legitimate use here — position streams are meant to run much faster than
      // chat — so this reuses isStrokeRateLimited (20/sec) instead, the same "faster than chat
      // but still bounded" gate whiteboard/Pictionary strokes already use, which comfortably
      // covers the real ~8/sec (120ms) legitimate rate with headroom for jitter.
      if (isStrokeRateLimited(ws)) return;
      const room = rooms.get(ws.bcRoom);
      const p = room && room.bc && room.bc.players.get(ws);
      if (!p) return;
      const clamp = (n) => Math.max(-BC_MAX_COORD, Math.min(BC_MAX_COORD, +n || 0));
      p.x = clamp(msg.x); p.y = clamp(msg.y); p.z = clamp(msg.z); p.yaw = +msg.yaw || 0;
      broadcastBc(ws.bcRoom, { type: 'bc-pos', id: ws.bcId, x: p.x, y: p.y, z: p.z, yaw: p.yaw }, ws);
      return;
    }

    if (msg.type === 'bc-punch' && ws.bcRoom) {
      const room = rooms.get(ws.bcRoom);
      const bc = room && room.bc;
      if (!bc) return;
      const attacker = bc.players.get(ws);
      if (!attacker || attacker.health <= 0) return;
      const now = Date.now();
      if (now - (attacker.lastPunchAt || 0) < BC_PUNCH_COOLDOWN_MS) return;
      // Set as soon as the cooldown itself clears, not only once a punch actually connects — a
      // punch that misses (bad targetId, dead target, out of range) still cost the attacker their
      // swing in a real fight, and this is what makes the cooldown check above actually throttle
      // the message rate. Setting it only on a landed hit left every miss free: a raw WS client
      // spamming bc-punch at a target it knows is out of range paid no cooldown at all, an
      // unthrottled flood of messages (same bug independently found and fixed in fg-shoot/
      // sw-strike, which used to follow this exact same shape).
      attacker.lastPunchAt = now;

      let targetWs = null;
      let target = null;
      for (const [w, p] of bc.players) {
        if (p.id === msg.targetId) { targetWs = w; target = p; break; }
      }
      if (!target || target.health <= 0) return;
      // Loose sanity check against each side's last-reported position — positions here are
      // trust-the-client (same as every other bc-pos-driven thing), this just stops a wildly
      // out-of-range punch, not a fully server-validated hit.
      const dx = attacker.x - target.x, dy = attacker.y - target.y, dz = attacker.z - target.z;
      if (Math.sqrt(dx * dx + dy * dy + dz * dz) > BC_PUNCH_RANGE + 3) return;

      applyBcDamage(ws.bcRoom, targetWs, target, 1, attacker.id);
      return;
    }

    if (msg.type === 'bc-fall-damage' && ws.bcRoom) {
      const room = rooms.get(ws.bcRoom);
      const bc = room && room.bc;
      const me = bc && bc.players.get(ws);
      if (!me || me.health <= 0) return;
      // Only ever damages the sender's own health (byId: null), so unlike bc-punch this can't
      // directly harm another player — but applyBcDamage broadcasts a real bc-hit to the whole
      // room on every call, and this had no cooldown at all, unlike bc-punch's dedicated one. A
      // raw WS client spamming this was a room-wide broadcast flood, not just self-harm.
      if (isWsMsgRateLimited(ws)) return;
      const amount = Math.max(0, Math.min(BC_MAX_HEALTH, Math.floor(+msg.amount || 0)));
      if (amount <= 0) return;
      applyBcDamage(ws.bcRoom, ws, me, amount, null);
      return;
    }

    if (msg.type === 'bc-set-mode' && ws.bcRoom) {
      const room = rooms.get(ws.bcRoom);
      const me = room && room.bc && room.bc.players.get(ws);
      if (!me) return;
      me.gameMode = msg.gameMode === 'creative' ? 'creative' : 'survival';
      return;
    }

    if (msg.type === 'bc-set-armor' && ws.bcRoom) {
      // Unlike bc-claim/dg-start/tv-start (naturally bounded by a per-player cap or "can't
      // restart an active round"), this and bc-set-skin below have no such natural limit — a
      // cosmetic/loadout choice can be toggled at will, with a room-wide broadcast every time.
      if (isWsMsgRateLimited(ws)) return;
      const room = rooms.get(ws.bcRoom);
      const me = room && room.bc && room.bc.players.get(ws);
      if (!me) return;
      // Clamp well below what any real armor tier grants (max 0.55) — a malicious client
      // sending reduction:1 shouldn't be able to make itself unkillable.
      me.armorReduction = Math.max(0, Math.min(0.6, +msg.reduction || 0));
      me.armorTier = BC_ARMOR_TIERS.includes(msg.armorTier) ? msg.armorTier : null;
      broadcastBc(ws.bcRoom, { type: 'bc-armor-changed', id: me.id, armorTier: me.armorTier }, ws);
      return;
    }

    if (msg.type === 'bc-set-skin' && ws.bcRoom) {
      if (isWsMsgRateLimited(ws)) return;
      const room = rooms.get(ws.bcRoom);
      const me = room && room.bc && room.bc.players.get(ws);
      if (!me || !/^#[0-9a-fA-F]{6}$/.test(msg.color || '')) return;
      me.color = msg.color;
      broadcastBc(ws.bcRoom, { type: 'bc-skin-changed', id: me.id, color: me.color }, ws);
      return;
    }

    if (msg.type === 'bc-claim' && ws.bcRoom) {
      // Found by an unbounded-memory-growth audit: bc-claim was the one bc-* handler with no
      // flood gate at all (every sibling — bc-pos/bc-block via isStrokeRateLimited, bc-sleep/
      // bc-wake/bc-set-armor/bc-set-skin via isWsMsgRateLimited — has one).
      if (isWsMsgRateLimited(ws)) return;
      const room = rooms.get(ws.bcRoom);
      const bc = room && room.bc;
      const me = bc && bc.players.get(ws);
      if (!bc || !me) return;
      if (!bc.claims) bc.claims = [];
      // Same audit: BC_MAX_CLAIMS_PER_PLAYER alone doesn't bound room.bc.claims' total size — it's
      // keyed on a client-supplied stableId (bc-join), so a connection cycling through fresh
      // stableIds resets its own count to zero every time, letting claims grow without bound. A
      // room-wide ceiling closes that regardless of how ownership is being computed.
      if (bc.claims.length >= BC_MAX_ROOM_CLAIMS) {
        send(ws, { type: 'bc-claim-denied' });
        return;
      }
      const ownedCount = bc.claims.filter((c) => bcClaimOwnedBy(c, me)).length;
      if (ownedCount >= BC_MAX_CLAIMS_PER_PLAYER) {
        send(ws, { type: 'bc-claim-denied' });
        return;
      }
      const claimX = Math.max(-BC_MAX_COORD, Math.min(BC_MAX_COORD, Math.floor(+msg.x || 0)));
      const claimZ = Math.max(-BC_MAX_COORD, Math.min(BC_MAX_COORD, Math.floor(+msg.z || 0)));
      const claim = { x: claimX, z: claimZ, radius: BC_CLAIM_RADIUS, owner: me.name, ownerId: me.stableId || null };
      bc.claims.push(claim);
      db.addBcClaim(ws.bcRoom, claim.x, claim.z, claim.radius, claim.owner, claim.ownerId);
      // Per-recipient, not broadcastBc's single shared payload — isMine differs per viewer (see
      // bcClaimForClient's own comment).
      for (const [client, p] of bc.players) {
        if (client.readyState === client.OPEN) send(client, { type: 'bc-claim-added', ...bcClaimForClient(claim, p) });
      }
      return;
    }

    if (msg.type === 'bc-sleep' && ws.bcRoom) {
      // A toggle like bc-wake below, not a continuous stream like bc-pos — the standard gate.
      if (isWsMsgRateLimited(ws)) return;
      const room = rooms.get(ws.bcRoom);
      const bc = room && room.bc;
      const me = bc && bc.players.get(ws);
      if (!bc || !me) return;
      if (!bc.sleeping) bc.sleeping = new Set();
      bc.sleeping.add(ws);
      broadcastBc(ws.bcRoom, { type: 'bc-sleep-count', sleeping: bc.sleeping.size, total: bc.players.size });
      checkBcSleepConsensus(ws.bcRoom, bc);
      return;
    }

    if (msg.type === 'bc-wake' && ws.bcRoom) {
      if (isWsMsgRateLimited(ws)) return; // see bc-sleep's comment on this same guard
      const room = rooms.get(ws.bcRoom);
      const bc = room && room.bc;
      if (!bc || !bc.sleeping) return;
      bc.sleeping.delete(ws);
      broadcastBc(ws.bcRoom, { type: 'bc-sleep-count', sleeping: bc.sleeping.size, total: bc.players.size });
      return;
    }

    if (msg.type === 'bc-eat' && ws.bcRoom) {
      const room = rooms.get(ws.bcRoom);
      const bc = room && room.bc;
      const me = bc && bc.players.get(ws);
      if (!me || me.health <= 0) return;
      const amount = Math.max(0, Math.min(BC_MAX_HEALTH, Math.floor(+msg.amount || 0)));
      if (amount <= 0) return;
      me.health = Math.min(BC_MAX_HEALTH, me.health + amount);
      send(ws, { type: 'bc-heal', health: me.health });
      return;
    }

    if (msg.type === 'bc-leave') {
      leaveBc(ws);
      return;
    }

    if (msg.type === 'bc-voice-join' && ws.bcRoom) {
      const room = rooms.get(ws.bcRoom);
      const bc = room && room.bc;
      const me = bc && bc.players.get(ws);
      if (!bc || !me) return;
      if (isWsMsgRateLimited(ws)) return; // see voice-join's comment on this same guard
      if (!bc.voice) bc.voice = new Map();
      const existing = [...bc.voice.entries()].map(([id, p]) => ({ id, name: p.name }));
      bc.voice.set(ws.bcId, { ws, name: me.name });
      send(ws, { type: 'bc-voice-peers', peers: existing });
      for (const [id, p] of bc.voice) {
        if (id !== ws.bcId) send(p.ws, { type: 'bc-voice-peer-joined', id: ws.bcId, name: me.name });
      }
      return;
    }

    if (msg.type === 'bc-voice-signal' && ws.bcRoom) {
      const room = rooms.get(ws.bcRoom);
      const voice = room && room.bc && room.bc.voice;
      // Mirrors voice-signal's own check: without this, anyone in the Build Craft room (never
      // having sent bc-voice-join) could forge a signal to a real voice participant's id.
      if (!voice || !voice.has(ws.bcId)) return;
      if (isStrokeRateLimited(ws)) return; // see voice-signal's comment on this same guard
      const target = voice.get(String(msg.to || ''));
      if (!target) return;
      send(target.ws, { type: 'bc-voice-signal', from: ws.bcId, signal: msg.signal });
      return;
    }

    if (msg.type === 'bc-voice-leave' && ws.bcRoom) {
      leaveBcVoice(ws);
      return;
    }

    if (msg.type === 'bc-chat' && ws.bcRoom) {
      const room = rooms.get(ws.bcRoom);
      const me = room && room.bc && room.bc.players.get(ws);
      if (!me) return;
      // Same mute check every other free-text broadcast in this app respects (room chat, DMs) —
      // Build Craft's in-game chat is functionally identical (arbitrary text, broadcast to
      // everyone present) and was letting a muted user route around their mute by opening it.
      if (room.muted && room.muted.has(me.name)) return;
      const text = String(msg.text || '').slice(0, 300).trim();
      if (!text) return;
      // Same flood gate every other chat-creation path in this app shares (room chat, DMs,
      // group DMs, Scorpture live chat) — Build Craft's in-game chat was missing it.
      if (isWsMsgRateLimited(ws)) return;
      broadcastBc(ws.bcRoom, { type: 'bc-chat', name: me.name, text });
      return;
    }

    if (msg.type === 'bc-blueprint-save' && ws.bcRoom) {
      // Each call does a JSON.stringify + DB insert on up to 20,000 block entries, with no cap
      // on how many blueprints one player can save — the standard gate at least bounds the rate.
      if (isWsMsgRateLimited(ws)) return;
      const room = rooms.get(ws.bcRoom);
      const me = room && room.bc && room.bc.players.get(ws);
      if (!me) return;
      const name = String(msg.name || 'Untitled').slice(0, 40).trim() || 'Untitled';
      const blocks = Array.isArray(msg.blocks) ? msg.blocks.slice(0, 20000) : [];
      if (!blocks.length) return;
      const sizeX = Math.max(1, Math.min(64, Math.floor(+msg.sizeX || 1)));
      const sizeY = Math.max(1, Math.min(64, Math.floor(+msg.sizeY || 1)));
      const sizeZ = Math.max(1, Math.min(64, Math.floor(+msg.sizeZ || 1)));
      db.saveBlueprint({
        id: crypto.randomUUID(),
        roomCode: ws.bcRoom,
        name,
        author: me.name,
        sizeX,
        sizeY,
        sizeZ,
        blocksJson: JSON.stringify(blocks),
        createdAt: Date.now(),
      });
      send(ws, { type: 'bc-blueprint-list-result', blueprints: db.getBlueprints(ws.bcRoom) });
      return;
    }

    if (msg.type === 'bc-blueprint-list' && ws.bcRoom) {
      send(ws, { type: 'bc-blueprint-list-result', blueprints: db.getBlueprints(ws.bcRoom) });
      return;
    }

    if (msg.type === 'bc-blueprint-get' && ws.bcRoom) {
      const id = String(msg.id || '');
      const bp = db.getBlueprint(id);
      if (!bp || bp.room_code !== ws.bcRoom) return;
      send(ws, { type: 'bc-blueprint-get-result', id: bp.id, name: bp.name, blocks: bp.blocks });
      return;
    }

    // Minigame pages send the signed-in account token with their *-join so leaderboard scores
    // can be tied to the account instead of just the typed name (see db.bumpLeaderboard).
    if (typeof msg.type === 'string' && msg.type.endsWith('-join') && msg.type !== 'join-server') {
      const scoreAccount = typeof msg.accountToken === 'string' && msg.accountToken ? db.getSessionAccount(msg.accountToken) : null;
      ws.scoreAccountId = scoreAccount ? scoreAccount.id : (ws.accountId || null);
    }

    if (msg.type === 'gw-join') {
      if (isWsMsgRateLimited(ws)) return; // see bc-join's comment on this same guard
      const code = String(msg.code || '').toUpperCase().trim();
      const level = String(msg.level || 'easy').slice(0, 20);
      const name = String(msg.name || 'Player').slice(0, 30).trim() || 'Player';
      if (!code) return;
      if (db.isBannedFromRoom(code, ws.accountId || null, name)) {
        send(ws, { type: 'gw-join-error', message: "You've been banned from this room" });
        return;
      }
      // See bc-join's comment on this same guard — a second gw-join for a different room/level
      // combo would otherwise overwrite ws.gwRoom/ws.gwLevel without ever clearing this ws from
      // the OLD level session's players Map, orphaning it (and everything that keeps that room
      // resident) forever. Sessions here are addressed by code+level together, so both must match
      // to skip re-joining.
      if (ws.gwRoom === code && ws.gwLevel === level) return;
      if (ws.gwRoom) leaveGw(ws);
      const room = getOrCreateRoom(code);
      if (!room.gw) room.gw = new Map();
      if (!room.gw.has(level)) room.gw.set(level, { players: new Map() });
      const session = room.gw.get(level);
      if (session.players.size >= MAX_GAME_PLAYERS) {
        send(ws, { type: 'gw-full' });
        return;
      }
      const id = crypto.randomUUID();
      ws.gwRoom = code;
      ws.gwLevel = level;
      ws.gwId = id;
      const players = [...session.players.values()].map((p) => ({ id: p.id, name: p.name, x: p.x, y: p.y }));
      session.players.set(ws, { id, name, x: 0, y: 0 });
      send(ws, { type: 'gw-init', id, players });
      broadcastGw(code, level, { type: 'gw-player-joined', id, name }, ws);
      setRoomActivity(code, name, 'gw');
      return;
    }

    if (msg.type === 'gw-pos' && ws.gwRoom) {
      // Same reasoning as bc-pos above — no throttle before this, and the standard chat gate
      // would be too tight for a real-time position stream (legitimate client throttle is 100ms,
      // ~10/sec).
      if (isStrokeRateLimited(ws)) return;
      const room = rooms.get(ws.gwRoom);
      const session = room && room.gw && room.gw.get(ws.gwLevel);
      const p = session && session.players.get(ws);
      if (!p) return;
      const gwClamp = (n) => Math.max(-BC_MAX_COORD, Math.min(BC_MAX_COORD, +n || 0));
      p.x = gwClamp(msg.x); p.y = gwClamp(msg.y);
      broadcastGw(ws.gwRoom, ws.gwLevel, { type: 'gw-pos', id: ws.gwId, x: p.x, y: p.y }, ws);
      return;
    }

    if (msg.type === 'gw-leave') {
      leaveGw(ws);
      return;
    }

    if (msg.type === 'gw-complete' && ws.gwRoom) {
      const level = String(msg.level || ws.gwLevel || '').slice(0, 20);
      const percent = Math.max(0, Math.min(100, Math.floor(+msg.percent || 0)));
      if (!level || !percent) return;
      // Found by the leaderboard/score-submission-integrity audit: name used to come straight from
      // the client message, unlike every sibling game's submit path (arcade-submit-score, sw-score,
      // and every server-authoritative game's own bumpLeaderboard call all key off the session's
      // own tracked name) — a raw WS client could plant a leaderboard entry under ANY name,
      // including impersonating a real other player. Now reads the session-tracked name gw-join
      // already recorded, the same pattern every other game uses. Score-magnitude fakery itself
      // remains an accepted tradeoff (see below), same as arcade-submit-score/sw-score — this fix
      // is specifically about attribution, not about validating gameplay.
      const gwSession = rooms.get(ws.gwRoom)?.gw?.get(ws.gwLevel);
      const gwPlayer = gwSession?.players?.get(ws);
      if (!gwPlayer) return;
      const name = gwPlayer.name;
      // Fully client-computed like arcade-submit-score (Snake/2048/Fighter Plane) — anyone can
      // fire a gw-complete frame directly to plant a fake leaderboard entry. Reuses that same
      // submission-cooldown mitigation, but deliberately NOT the min-session-time half of it:
      // unlike arcade-join (fires on page load), gw-join fires right when startLevel() actually
      // starts play, so a genuinely fast clear of a short/easy hand-built level could be well
      // under the 3s threshold that's safe for the arcade games — a false block on a real score
      // is worse than leaving this particular gap only partially covered.
      const nowGw = Date.now();
      if (nowGw - (ws.lastGwSubmitAt || 0) < ARCADE_SUBMIT_COOLDOWN_MS) return;
      ws.lastGwSubmitAt = nowGw;
      db.bumpLeaderboard(ws.gwRoom, `gw-${level}`, name, percent, ws.scoreAccountId);
      return;
    }

    if (msg.type === 'gw-leaderboard') {
      // Deliberately not gated on ws.gwRoom (an active session) — the level-select screen wants
      // to show a leaderboard before joining any level, same as it already shows local best %.
      // Same missing-flood-gate fix as tv-leaderboard above (found by the leaderboard-integrity
      // audit — this and sw-leaderboard/fg-leaderboard were the 3 of 9 sibling read handlers this
      // exact gate was never added to in that earlier sweep).
      if (isWsMsgRateLimited(ws)) return;
      const code = String(msg.code || '').toUpperCase().trim();
      const level = String(msg.level || '').slice(0, 20);
      if (!code || !level) return;
      send(ws, { type: 'gw-leaderboard-result', level, scores: db.getLeaderboard(code, `gw-${level}`, 10) });
      return;
    }

    if (msg.type === 'sw-join') {
      if (isWsMsgRateLimited(ws)) return; // see bc-join's comment on this same guard
      const code = String(msg.code || '').toUpperCase().trim();
      const name = String(msg.name || 'Player').slice(0, 30).trim() || 'Player';
      if (!code) return;
      if (db.isBannedFromRoom(code, ws.accountId || null, name)) {
        send(ws, { type: 'sw-join-error', message: "You've been banned from this room" });
        return;
      }
      if (ws.swRoom === code) return; // see bc-join's comment on this same guard
      if (ws.swRoom) leaveSw(ws);
      const room = getOrCreateRoom(code);
      if (!room.sw) room.sw = { players: new Map() };
      if (room.sw.players.size >= MAX_GAME_PLAYERS) {
        send(ws, { type: 'sw-full' });
        return;
      }
      const id = crypto.randomUUID();
      ws.swRoom = code;
      ws.swId = id;
      ws.swJoinedAt = Date.now();
      const players = [...room.sw.players.values()].map((p) => ({ id: p.id, name: p.name, x: p.x, y: p.y, z: p.z, yaw: p.yaw }));
      room.sw.players.set(ws, { id, name, x: 0, y: 0, z: 0, yaw: 0, health: SW_MAX_HEALTH, lastStrikeAt: 0, respawnedAt: 0 });
      send(ws, { type: 'sw-init', id, players, health: SW_MAX_HEALTH });
      broadcastSw(code, { type: 'sw-player-joined', id, name }, ws);
      setRoomActivity(code, name, 'sw');
      return;
    }

    if (msg.type === 'sw-pos' && ws.swRoom) {
      // Same reasoning as bc-pos above — no throttle before this, and the standard chat gate
      // would be too tight for a real-time position stream (legitimate client throttle is 100ms,
      // ~10/sec).
      if (isStrokeRateLimited(ws)) return;
      const room = rooms.get(ws.swRoom);
      const p = room && room.sw && room.sw.players.get(ws);
      if (!p) return;
      const swClamp = (n) => Math.max(-BC_MAX_COORD, Math.min(BC_MAX_COORD, +n || 0));
      p.x = swClamp(msg.x); p.y = swClamp(msg.y); p.z = swClamp(msg.z); p.yaw = +msg.yaw || 0;
      broadcastSw(ws.swRoom, {
        type: 'sw-pos', id: ws.swId, x: p.x, y: p.y, z: p.z, yaw: p.yaw,
        swinging: !!msg.swinging, ax: swClamp(msg.ax), ay: swClamp(msg.ay), az: swClamp(msg.az),
      }, ws);
      return;
    }

    // Web strike — PvP combat. Same shape as bc-punch: a cooldown, a loose position-based range
    // check (not authoritative geometry, matching this game's existing trust-the-client position
    // model), then a direct health decrement with a broadcast death/respawn on elimination.
    if (msg.type === 'sw-strike' && ws.swRoom) {
      const room = rooms.get(ws.swRoom);
      const session = room && room.sw;
      if (!session) return;
      const attacker = session.players.get(ws);
      if (!attacker || attacker.health <= 0) return;
      const now = Date.now();
      if (now - (attacker.lastStrikeAt || 0) < SW_STRIKE_COOLDOWN_MS) return;
      // Set right after the cooldown check clears, not only on a landed hit — see the identical
      // fix (and its full explanation) on bc-punch above; a miss (self-target, dead target,
      // respawn grace, out of range) used to cost nothing, leaving this cooldown check trivially
      // bypassable by spamming sw-strike at a target it knows won't connect.
      attacker.lastStrikeAt = now;

      if (msg.targetId === attacker.id) return;
      let target = null;
      for (const p of session.players.values()) {
        if (p.id === msg.targetId) { target = p; break; }
      }
      if (!target || target.health <= 0) return;
      if (now - (target.respawnedAt || 0) < SW_RESPAWN_GRACE_MS) return;
      const dx = attacker.x - target.x, dy = attacker.y - target.y, dz = attacker.z - target.z;
      if (Math.sqrt(dx * dx + dy * dy + dz * dz) > SW_STRIKE_RANGE) return;

      target.health -= 1;
      if (target.health > 0) {
        broadcastSw(ws.swRoom, { type: 'sw-hit', targetId: target.id, health: target.health, byId: attacker.id });
        return;
      }
      target.health = SW_MAX_HEALTH;
      target.respawnedAt = now;
      broadcastSw(ws.swRoom, { type: 'sw-death', id: target.id, killedBy: attacker.id, health: SW_MAX_HEALTH });
      return;
    }

    if (msg.type === 'sw-leave') {
      leaveSw(ws);
      return;
    }

    if (msg.type === 'sw-score' && ws.swRoom) {
      const room = rooms.get(ws.swRoom);
      const p = room && room.sw && room.sw.players.get(ws);
      const score = Math.max(0, Math.min(100000, Math.floor(+msg.score || 0)));
      if (!p || !score) return;
      // Fully client-computed like gw-complete/arcade-submit-score above — same submission-cooldown
      // mitigation reused here; this was the one leaderboard-writing message left with no cooldown
      // at all, letting a client hammer db.bumpLeaderboard with unbounded writes.
      const nowSw = Date.now();
      // Unlike gw-complete (deliberately skips this — see its own comment on why a short
      // hand-built level can legitimately clear in under 3s), Web Swing's score is an accumulated
      // pickup/near-miss total with no realistic way to reach a large value instantly — the
      // cooldown alone let a fresh connection submit one arbitrary top-of-leaderboard score with
      // zero elapsed session time. Reuses arcade-submit-score's own min-session-time threshold.
      if (nowSw - (ws.swJoinedAt || 0) < ARCADE_SUBMIT_MIN_SESSION_MS) return;
      if (nowSw - (ws.lastSwSubmitAt || 0) < ARCADE_SUBMIT_COOLDOWN_MS) return;
      ws.lastSwSubmitAt = nowSw;
      db.bumpLeaderboard(ws.swRoom, 'sw', p.name, score, ws.scoreAccountId);
      return;
    }

    if (msg.type === 'sw-leaderboard') {
      // Same missing-flood-gate fix as tv-leaderboard above (found by the leaderboard-integrity audit).
      if (isWsMsgRateLimited(ws)) return;
      const code = String(msg.code || '').toUpperCase().trim();
      if (!code) return;
      send(ws, { type: 'sw-leaderboard-result', scores: db.getLeaderboard(code, 'sw', 10) });
      return;
    }

    if (msg.type === 'rl-queue' || msg.type === 'rl-private-create' || msg.type === 'rl-private-join') {
      if (isWsMsgRateLimited(ws)) return;
      if (ws.rlMatch) return;
      rlLeave(ws);
      ws.rlName = rlName(msg);
      if (msg.type === 'rl-queue') {
        if (rlQueue && rlQueue !== ws && rlQueue.readyState === 1) { const other = rlQueue; rlQueue = null; rlStartMatch(other, ws); return; }
        rlQueue = ws;
        send(ws, { type: 'rl-waiting', mode: 'queue' });
        return;
      }
      if (msg.type === 'rl-private-create') {
        const code = rlMakeCode();
        if (!code) return;
        rlPrivate.set(code, ws); ws.rlWaiting = code;
        send(ws, { type: 'rl-waiting', mode: 'private', code });
        return;
      }
      const code = String(msg.code || '').toUpperCase().trim();
      const host = rlPrivate.get(code);
      if (!host || host === ws || host.readyState !== 1) { send(ws, { type: 'rl-error', message: 'No match with that code — check it and try again.' }); return; }
      rlPrivate.delete(code); host.rlWaiting = null;
      rlStartMatch(host, ws);
      return;
    }

    if (msg.type === 'rl-cancel' || msg.type === 'rl-leave') {
      rlLeave(ws);
      return;
    }

    if (msg.type === 'rl-pos' && ws.rlMatch) {
      if (isStrokeRateLimited(ws)) return;
      const m = rlMatches.get(ws.rlMatch);
      const me = m && m.p.get(ws);
      if (!me) return;
      const c = (n) => Math.max(-BC_MAX_COORD, Math.min(BC_MAX_COORD, +n || 0));
      me.x = c(msg.x); me.y = c(msg.y); me.z = c(msg.z);
      send(rlOpp(m, ws), { type: 'rl-opp-pos', x: me.x, y: me.y, z: me.z, yaw: +msg.yaw || 0, pitch: +msg.pitch || 0, crouch: !!msg.crouch, anim: typeof msg.anim === 'string' ? msg.anim.slice(0, 20) : null });
      return;
    }

    if (msg.type === 'rl-shot' && ws.rlMatch) {
      if (isStrokeRateLimited(ws)) return;
      const m = rlMatches.get(ws.rlMatch);
      if (!m || m.phase !== 'active') return;
      const me = m.p.get(ws), oppWs = rlOpp(m, ws), opp = m.p.get(oppWs);
      if (!me || !opp || !me.alive) return;
      const w = RL_WEAPONS[m.weapon];
      const now = Date.now();
      // 25% slack for network jitter bunching two shots together.
      if (now - me.lastShotAt < w.intervalMs * 0.75) return;
      me.lastShotAt = now;
      // Tracer/sound for the other player, hit or miss.
      const pt = (v) => (Array.isArray(v) && v.length === 3 ? v.map((n) => Math.max(-500, Math.min(500, +n || 0))) : null);
      send(oppWs, { type: 'rl-opp-shot', to: pt(msg.to) });
      if (!msg.hit || !opp.alive) return;
      const dist = Math.hypot(me.x - opp.x, me.y - opp.y, me.z - opp.z);
      if (dist > w.range * 2.5 + 3) return;
      const maxDmg = w.dmg * w.head * w.pellets;
      const dmg = Math.max(0, Math.min(maxDmg, +msg.dmg || 0));
      if (!dmg) return;
      opp.hp = Math.max(0, opp.hp - dmg);
      const head = !!msg.head;
      send(ws, { type: 'rl-hit', target: 'opp', hp: opp.hp, dmg, head });
      send(oppWs, { type: 'rl-hit', target: 'you', hp: opp.hp, dmg, head });
      if (opp.hp <= 0) {
        opp.alive = false;
        rlEndRound(m, ws === m.a ? 'a' : 'b', 'kill');
      }
      return;
    }

    if (msg.type === 'fg-join') {
      if (isWsMsgRateLimited(ws)) return; // see bc-join's comment on this same guard
      const code = String(msg.code || '').toUpperCase().trim();
      const name = String(msg.name || 'Player').slice(0, 30).trim() || 'Player';
      if (!code) return;
      if (db.isBannedFromRoom(code, ws.accountId || null, name)) {
        send(ws, { type: 'fg-join-error', message: "You've been banned from this room" });
        return;
      }
      // A connection already active in this exact session must never re-run slot assignment below
      // — fg.slotA/fg.slotB are only ever checked for truthiness ("is a slot open"), not "is this
      // someone else's connection", so a second fg-join on the same ws could otherwise claim BOTH
      // duelist slots for itself: fgSlotOf always resolves such a connection to 'a', so fg-shoot's
      // "target" would resolve back to the same entry as "attacker", guaranteeing every shot lands
      // (zero distance to itself) and letting it farm round/match wins and leaderboard kills solo
      // — the real client never does this (one fg-join per fresh connection), but a raw WS client
      // could, and it broke the whole "genuine 1v1" premise this feature was built for. Already
      // active in a *different* fg session just leaves that one first, same as a normal room switch.
      if (ws.fgRoom === code) return;
      if (ws.fgRoom) leaveFg(ws);
      const room = getOrCreateRoom(code);
      if (!room.fg) room.fg = { players: new Map(), slotA: null, slotB: null, phase: 'waiting', scoreA: 0, scoreB: 0, roundNumber: 0, roundEndAt: null, timer: null };
      const fg = room.fg;
      if (fg.players.size >= MAX_GAME_PLAYERS) {
        send(ws, { type: 'fg-full' });
        return;
      }
      const id = crypto.randomUUID();
      ws.fgRoom = code;
      ws.fgId = id;
      // lastShotAt is keyed per weapon, not one shared timestamp — the whole point of the 4-slot
      // loadout (see FG_WEAPONS) is switching mid-fight, and a single shared timestamp meant
      // firing the grenade (3200ms cooldown) used to lock out every *other* weapon for 3200ms too,
      // and firing anything else left the grenade still on someone else's cooldown clock.
      const entry = { id, name, x: 0, y: 0, z: 0, yaw: 0, health: FG_MAX_HEALTH, alive: false, weapon: FG_DEFAULT_WEAPON, kills: 0, deaths: 0, lastShotAt: {}, respawnedAt: 0 };
      fg.players.set(ws, entry);
      // First two players to ever join a fresh session become the duelists; everyone after that
      // queues as a spectator until a slot opens (see leaveFg's promotion logic).
      let role = 'spectator';
      if (!fg.slotA) { fg.slotA = ws; role = 'a'; }
      else if (!fg.slotB) { fg.slotB = ws; role = 'b'; }
      const totalKills = db.getFgKills(code, name);
      send(ws, {
        type: 'fg-init',
        id,
        role,
        weapons: FG_WEAPONS,
        maxHealth: FG_MAX_HEALTH,
        totalKills,
        unlockedWeapons: fgUnlockedWeapons(totalKills),
        players: [...fg.players.values()],
        slotAId: fg.slotA ? fg.players.get(fg.slotA).id : null,
        slotBId: fg.slotB ? fg.players.get(fg.slotB).id : null,
        phase: fg.phase,
        scoreA: fg.scoreA,
        scoreB: fg.scoreB,
        roundNumber: fg.roundNumber,
        endsAt: fg.roundEndAt,
      });
      broadcastFg(code, { type: 'fg-player-joined', id, name, role }, ws);
      setRoomActivity(code, name, 'fg');
      return;
    }

    if (msg.type === 'fg-start' && ws.fgRoom) {
      const room = rooms.get(ws.fgRoom);
      const fg = room && room.fg;
      if (!fg || fg.phase !== 'waiting' || !fg.slotA || !fg.slotB) return;
      startFgRound(ws.fgRoom);
      return;
    }

    if (msg.type === 'fg-select-weapon' && ws.fgRoom) {
      // Each call does a DB read (getFgKills) plus a room broadcast on success — no cap before.
      if (isWsMsgRateLimited(ws)) return;
      const room = rooms.get(ws.fgRoom);
      const fg = room && room.fg;
      const p = fg && fg.players.get(ws);
      if (!p || !Object.prototype.hasOwnProperty.call(FG_WEAPONS, msg.weapon)) return;
      // Actually enforced here, not just hidden/greyed-out client-side — a raw WS client could
      // otherwise just send fg-select-weapon for a locked weapon directly and skip the unlock
      // requirement entirely.
      if (db.getFgKills(ws.fgRoom, p.name) < FG_WEAPONS[msg.weapon].unlockKills) return;
      p.weapon = msg.weapon;
      broadcastFg(ws.fgRoom, { type: 'fg-weapon-changed', id: p.id, weapon: p.weapon });
      return;
    }

    if (msg.type === 'fg-pos' && ws.fgRoom) {
      // Same reasoning as bc-pos/sw-pos/gw-pos above — real-time position stream, needs the
      // higher-throughput gate, not the tight chat-message one.
      if (isStrokeRateLimited(ws)) return;
      const room = rooms.get(ws.fgRoom);
      const p = room && room.fg && room.fg.players.get(ws);
      if (!p) return;
      const fgClamp = (n) => Math.max(-BC_MAX_COORD, Math.min(BC_MAX_COORD, +n || 0));
      p.x = fgClamp(msg.x); p.y = fgClamp(msg.y); p.z = fgClamp(msg.z); p.yaw = +msg.yaw || 0;
      broadcastFg(ws.fgRoom, { type: 'fg-pos', id: p.id, x: p.x, y: p.y, z: p.z, yaw: p.yaw }, ws);
      return;
    }

    if (msg.type === 'fg-shoot' && ws.fgRoom) {
      const room = rooms.get(ws.fgRoom);
      const fg = room && room.fg;
      if (!fg || fg.phase !== 'active') return;
      const attackerSlot = fgSlotOf(fg, ws);
      if (!attackerSlot) return; // only the two active duelists can deal damage — a queued spectator has nothing to shoot at
      const attacker = fg.players.get(ws);
      if (!attacker || !attacker.alive) return;
      const weapon = FG_WEAPONS[attacker.weapon] || FG_WEAPONS[FG_DEFAULT_WEAPON];
      const now = Date.now();
      if (now - (attacker.lastShotAt[attacker.weapon] || 0) < weapon.cooldownMs) return;
      // Set right after the cooldown check clears, not only on a landed hit — see the identical
      // fix (and its full explanation) on bc-punch above; a shot that misses (dead target,
      // respawn grace, out of range) used to cost nothing, leaving this cooldown check trivially
      // bypassable by spamming fg-shoot at a target known to be out of range.
      attacker.lastShotAt[attacker.weapon] = now;

      const targetWs = attackerSlot === 'a' ? fg.slotB : fg.slotA;
      // Defense in depth alongside fg-join's own guard above (which is what actually prevents
      // fg.slotA and fg.slotB ever being the same connection in the first place) — same
      // belt-and-suspenders self-target check sw-strike already has.
      if (targetWs === ws) return;
      const target = targetWs && fg.players.get(targetWs);
      if (!target || !target.alive) return;
      if (now - (target.respawnedAt || 0) < FG_RESPAWN_GRACE_MS) return;
      const dx = attacker.x - target.x, dy = attacker.y - target.y, dz = attacker.z - target.z;
      if (Math.sqrt(dx * dx + dy * dy + dz * dz) > weapon.range) return;

      const headshot = !!msg.headshot && !!weapon.headshotDamage;
      const damage = headshot ? weapon.headshotDamage : weapon.damage;
      target.health = Math.max(0, target.health - damage);
      if (target.health > 0) {
        broadcastFg(ws.fgRoom, { type: 'fg-hit', targetId: target.id, health: target.health, byId: attacker.id, weapon: attacker.weapon, headshot });
        return;
      }
      target.alive = false;
      target.deaths += 1;
      attacker.kills += 1;
      broadcastFg(ws.fgRoom, { type: 'fg-death', id: target.id, killedBy: attacker.id, weapon: attacker.weapon, headshot });
      // Career total, not the in-memory per-match `attacker.kills` above — persists across matches
      // and reconnects (see fg_stats/bumpFgKills in db.js), which is what weapon unlocks are keyed
      // to. Sent only to the attacker; nobody else's unlock progress is their business.
      const totalKills = db.bumpFgKills(ws.fgRoom, attacker.name);
      send(ws, { type: 'fg-unlock-progress', totalKills, unlockedWeapons: fgUnlockedWeapons(totalKills) });
      endFgRound(ws.fgRoom, attackerSlot);
      return;
    }

    if (msg.type === 'fg-leave') {
      leaveFg(ws);
      return;
    }

    if (msg.type === 'fg-leaderboard') {
      // Same missing-flood-gate fix as tv-leaderboard above (found by the leaderboard-integrity audit).
      if (isWsMsgRateLimited(ws)) return;
      const code = String(msg.code || '').toUpperCase().trim();
      if (!code) return;
      send(ws, { type: 'fg-leaderboard-result', scores: db.getLeaderboard(code, 'fg', 10) });
      return;
    }

    if (msg.type === 'bb-join') {
      if (isWsMsgRateLimited(ws)) return; // see bc-join's comment on this same guard
      // No per-chat-room concept in Block Battle's client (it's a standalone page, not launched
      // from inside a specific room) — everyone defaults into one shared global lobby unless a
      // future client explicitly asks for a different one, same room-code plumbing every other
      // minigame already uses either way.
      const code = String(msg.code || 'GLOBAL-LOBBY').toUpperCase().trim() || 'GLOBAL-LOBBY';
      if (ws.bbRoom === code) return;
      if (ws.bbRoom) leaveBb(ws);
      const room = getOrCreateRoom(code);
      // currentMapId defaults to 'office' — there's no lobby-wide vote anymore (see the map-voting
      // comment above); the shared space just starts on the office and only ever changes when a
      // 1v1/2v2/3v3/4v4's own pre-match vote resolves (finalizeBbDuelVote/finalizeBbMatchVote).
      if (!room.bb) room.bb = { players: new Map(), stations: bbInitStations(), matches: new Map(), duels: new Map(), currentMapId: 'office' };
      const bb = room.bb;
      if (bb.players.size >= MAX_GAME_PLAYERS) { send(ws, { type: 'bb-full' }); return; }
      // Real Valk account only — no free-text name field here (unlike bc/fg/etc's `name` param),
      // since the ask was specifically to show the player's actual signed-in username, not
      // whatever they'd type into a box. An anonymous connection just shows as "Guest".
      const account = msg.accountToken ? db.getSessionAccount(String(msg.accountToken)) : null;
      const name = account ? account.username : 'Guest';
      if (db.isBannedFromRoom(code, account ? account.id : null, name)) {
        send(ws, { type: 'bb-join-error', message: "You've been banned from this room" });
        return;
      }
      const level = Math.max(1, Math.min(100000, Math.floor(+msg.level) || 1));
      let skin = BB_SKIN_IDS.includes(String(msg.skin)) ? String(msg.skin) : 'default';
      // One account-exclusive look, always applied server-side regardless of whatever skin/avatar
      // that account has actually equipped locally — every OTHER skin/avatar lives entirely in
      // localStorage (see BB_SKIN_IDS' own comment above) with no account link at all, so this is
      // the one deliberate exception: username-gated rather than choosable through the shop.
      // Keyed off username rather than account.id — deliberately, not the same mistake the earlier
      // isScorptureAdmin bug made (see that fix's own comment: keyed off a self-reported username+
      // email pair, exploitable by anyone signing up matching values). Two things make that not
      // apply here: this app has no username-rename feature at all (grepped for one — none exists,
      // so a username is exactly as stable as an id would be for this purpose), and this is purely
      // cosmetic — the absolute worst case of someone somehow duplicating this exact already-taken,
      // unique username is another glowing outfit, not the admin-access-escalation Scorpture's own
      // bug actually risked.
      if (account && account.username === 'supdid67') skin = 'exclusive_supdid67';
      const id = crypto.randomUUID();
      ws.bbRoom = code;
      ws.bbId = id;
      // A general feature, not account-specific — anyone with a recorded win streak shows it next
      // to their lobby nametag (see bb-player-joined below and getBbWinStreak's own comment); it's
      // just that most players will have 0 (getBbWinStreak's own null-row fallback) since it's a
      // brand new leaderboard. A snapshot taken at join time, same convention `level` above already
      // uses — not live-updated if it changes again mid-session.
      const winStreak = db.getBbWinStreak(name);
      const entry = {
        id, name, level, skin, winStreak, admin: isBbHackAdmin(account), owner: !!(account && String(account.username).toLowerCase() === 'supdid67'), hacks: {}, x: 0, y: 0, z: 0, yaw: 0, health: BB_MAX_HEALTH, dueling: false, opponentId: null, duelId: null, lastShotAt: 0, respawnedAt: 0,
        // x/y/z start at the spawn default, not "position unknown" — and that default happens to
        // sit within BB_PLATE_ENTER_MAX_DIST of the two central stations (st2/st3). Without this
        // flag, bb-plate-enter's own position check (below) could be satisfied by a client that
        // fires it immediately after bb-join, before ever sending a real bb-pos update reflecting
        // an actual walked position — fails closed until at least one real position lands.
        hasPos: false,
        plateStation: null, plateSide: null, plateSlot: null, matchId: null, matchSide: null, eliminated: false,
        // Found by the Block Battle client-correctness audit: a second incoming challenge used to
        // silently overwrite the client's popup for the first, with no signal ever sent back to
        // the first challenger — who'd be left waiting forever on a challenge no one can now
        // answer. Tracked so a new challenge can auto-decline whichever one it's replacing.
        pendingChallengeFrom: null,
      };
      bb.players.set(ws, entry);
      const stations = Object.keys(bb.stations).map((sid) => bbStationSnapshot(bb, sid));
      // Includes the resolved `skin`, not just what the client itself sent — normally an exact
      // echo, but the one account-exclusive override above means the joining client can't always
      // assume its own locally-equipped skin is what actually took effect (and, before this, had
      // no way to find out — the same class of gap BB_SKIN_IDS' own earlier fix closed for OTHER
      // players' view, just for the client's own local avatar this time).
      send(ws, { type: 'bb-init', id, players: [...bb.players.values()].filter((p) => p.id !== id).map(({ hacks, admin, ...rest }) => rest), stations, mapId: bb.currentMapId, skin, admin: entry.admin });
      broadcastBb(code, { type: 'bb-player-joined', id, name, level, skin, winStreak, x: 0, y: 0, z: 0, yaw: 0 }, ws);
      setRoomActivity(code, name, 'bb');
      return;
    }

    // Casts/changes a vote in whichever pre-match map vote the sender is currently part of — a
    // 1v1 duel (duelId) or an NvN station match (matchId), whichever is actually set; a connection
    // can only ever be in one at a time (bbIsBusy already prevents both from being live together).
    if (msg.type === 'bb-vote-match-map' && ws.bbRoom) {
      if (isWsMsgRateLimited(ws)) return;
      const room = rooms.get(ws.bbRoom);
      const bb = room && room.bb;
      const me = bb && bb.players.get(ws);
      if (!me) return;
      const mapId = String(msg.mapId || '');
      if (!BB_MAP_IDS.includes(mapId)) return;
      if (me.duelId) {
        const duel = bb.duels.get(me.duelId);
        if (!duel || duel.phase !== 'voting') return;
        duel.mapVotes.set(ws, mapId);
        const tally = bbMapTally(duel.mapVotes);
        send(duel.aWs, { type: 'bb-match-map-vote-update', tally });
        send(duel.bWs, { type: 'bb-match-map-vote-update', tally });
        return;
      }
      if (me.matchId) {
        const match = bb.matches.get(me.matchId);
        if (!match || match.phase !== 'voting') return;
        match.mapVotes.set(ws, mapId);
        broadcastToBbMatch(bb, me.matchId, { type: 'bb-match-map-vote-update', tally: bbMapTally(match.mapVotes) });
      }
      return;
    }

    if (msg.type === 'bb-leave') {
      leaveBb(ws);
      return;
    }

    if (msg.type === 'bb-admin-hacks' && ws.bbRoom) {
      if (isWsMsgRateLimited(ws)) return;
      const room = rooms.get(ws.bbRoom);
      const p = room && room.bb && room.bb.players.get(ws);
      if (!p || !p.admin) return; // silently ignored for everyone without dev powers (db.hasDevPowers)
      const src = msg.hacks && typeof msg.hacks === 'object' ? msg.hacks : {};
      p.hacks = {};
      for (const k of BB_SERVER_HACKS) p.hacks[k] = !!src[k];
      return;
    }

    if (msg.type === 'bb-pos' && ws.bbRoom) {
      // Same reasoning as bc-pos/sw-pos/gw-pos/fg-pos above — real-time position stream, needs
      // the higher-throughput gate, not the tight chat-message one.
      if (isStrokeRateLimited(ws)) return;
      const room = rooms.get(ws.bbRoom);
      const p = room && room.bb && room.bb.players.get(ws);
      if (!p) return;
      const bbClamp = (n) => Math.max(-BC_MAX_COORD, Math.min(BC_MAX_COORD, +n || 0));
      p.x = bbClamp(msg.x); p.y = bbClamp(msg.y); p.z = bbClamp(msg.z); p.yaw = +msg.yaw || 0;
      p.hasPos = true;
      broadcastBb(ws.bbRoom, { type: 'bb-pos', id: p.id, x: p.x, y: p.y, z: p.z, yaw: p.yaw }, ws);
      return;
    }

    if (msg.type === 'bb-challenge' && ws.bbRoom) {
      if (isWsMsgRateLimited(ws)) return;
      const room = rooms.get(ws.bbRoom);
      const bb = room && room.bb;
      const me = bb && bb.players.get(ws);
      // A player mid-NvN-match (matchId) or still queued on a plate (plateStation) is already
      // spoken for — without this, accepting a challenge while matchId is still set would leave
      // `dueling` and `matchId` both live at once, and bb-shoot's two branches (gated on matchId
      // vs. dueling separately) would silently apply damage through whichever one fires first,
      // invisible to the other — the exact kind of cross-system state corruption bb-shoot's own
      // matchId-first branch order was never designed to coexist with.
      if (!me) return;
      const targetId = String(msg.targetId || '');
      // Found by the Fight for Glory client-correctness audit: unlike a busy TARGET (nacked just
      // below), a busy SENDER got no feedback at all — the client only disables the Challenge
      // button while `dueling`, not while merely plate-queued (bbIsBusy also covers matchId/
      // plateStation), so a plate-queued player could click Challenge, see the optimistic "sent"
      // toast fire, and have it silently dropped here with no correction.
      if (bbIsBusy(me)) { send(ws, { type: 'bb-challenge-failed', targetId, reason: 'self-busy' }); return; }
      if (targetId === me.id) return; // can't challenge yourself
      const target = bbFindById(bb, targetId);
      // Found by the Block Battle client-correctness audit: a challenge to someone already busy
      // (mid-duel, mid-NvN-match, plate-queued) — or who's already left — used to be dropped here
      // with zero response, while the client shows an unconditional "Challenge sent to X" toast the
      // instant it sends, regardless of whether it actually reached anyone. The challenger had no
      // way to tell a real "waiting on their answer" apart from "this went nowhere." Explicit nack
      // back to the sender lets the client correct its own optimistic toast.
      if (!target) { send(ws, { type: 'bb-challenge-failed', targetId, reason: 'not-found' }); return; }
      if (bbIsBusy(target.p)) { send(ws, { type: 'bb-challenge-failed', targetId, targetName: target.p.name, reason: 'busy' }); return; }
      // Found by the same audit: the target's popup only ever shows the MOST RECENT incoming
      // challenge — a second one used to silently overwrite the first with no signal sent to
      // whoever sent that first one, leaving them waiting forever on a challenge no one could ever
      // now answer. Auto-decline whichever challenge this one is about to replace, same real
      // bb-challenge-declined the target clicking Decline would send.
      if (target.p.pendingChallengeFrom && target.p.pendingChallengeFrom !== me.id) {
        const stale = bbFindById(bb, target.p.pendingChallengeFrom);
        if (stale) send(stale.ws, { type: 'bb-challenge-declined', byId: target.p.id });
      }
      target.p.pendingChallengeFrom = me.id;
      send(target.ws, { type: 'bb-challenged', fromId: me.id, fromName: me.name });
      return;
    }

    if (msg.type === 'bb-challenge-response' && ws.bbRoom) {
      if (isWsMsgRateLimited(ws)) return;
      const room = rooms.get(ws.bbRoom);
      const bb = room && room.bb;
      const me = bb && bb.players.get(ws);
      if (!me || bbIsBusy(me)) return;
      const fromId = String(msg.fromId || '');
      // Guards against responding to a challenge that's already been superseded (see
      // pendingChallengeFrom above) — a stale client-side popup referencing an old fromId that a
      // newer incoming challenge has since auto-declined and replaced.
      if (fromId !== me.pendingChallengeFrom) return;
      me.pendingChallengeFrom = null;
      const from = bbFindById(bb, fromId);
      // The challenger may have left, already started a different duel, or (same reasoning as
      // bb-challenge above) joined an NvN match or plate queue in the time since they sent the
      // challenge — either way there's nothing safe to accept into anymore.
      if (!from || bbIsBusy(from.p)) {
        // Found by the Fight for Glory client-correctness audit: the accepter had zero feedback in
        // this case — the client already hides the challenge popup optimistically the instant
        // Accept is clicked, so with nothing sent back here they were just left in the lobby with
        // no duel and no explanation, unlike bb-challenge's own busy-target nack just above.
        // Declining needs no such nack: nobody's waiting on UI feedback for a decline the now-
        // gone/busy challenger isn't around to see anyway, so this only fires on an accept.
        if (msg.accept) {
          send(ws, { type: 'bb-challenge-failed', targetId: fromId, targetName: from ? from.p.name : undefined, reason: from ? 'busy' : 'not-found' });
        }
        return;
      }
      if (!msg.accept) { send(from.ws, { type: 'bb-challenge-declined', byId: me.id }); return; }
      // Both sides lock into a mutual duel — this pairing (opponentId matching in both
      // directions) is what bb-shoot below trusts as "these two, and only these two, can hurt
      // each other right now". Mirrors fg-join's own self-target-exploit fix: opponentId is only
      // ever set here, to the OTHER connection's id, never able to end up pointing at yourself.
      // Combat doesn't start yet, though — a short map vote between just these two comes first
      // (see finalizeBbDuelVote); dueling/opponentId are still set immediately so bbIsBusy locks
      // both of them out of a second challenge/plate-queue during that window.
      const duelId = crypto.randomUUID();
      me.dueling = true; me.opponentId = from.p.id; me.duelId = duelId;
      from.p.dueling = true; from.p.opponentId = me.id; from.p.duelId = duelId;
      const voteEndsAt = Date.now() + BB_MATCH_VOTE_MS;
      const duel = { aWs: ws, bWs: from.ws, roundsWonA: 0, roundsWonB: 0, phase: 'voting', mapVotes: new Map(), voteEndsAt, voteTimer: null };
      bb.duels.set(duelId, duel);
      duel.voteTimer = setTimeout(() => finalizeBbDuelVote(ws.bbRoom, duelId), BB_MATCH_VOTE_MS);
      send(ws, { type: 'bb-duel-map-vote', opponentId: from.p.id, opponentName: from.p.name, voteEndsAt, tally: {} });
      send(from.ws, { type: 'bb-duel-map-vote', opponentId: me.id, opponentName: me.name, voteEndsAt, tally: {} });
      return;
    }

    if (msg.type === 'bb-plate-enter' && ws.bbRoom) {
      // Not throttled at bb-pos's per-frame rate — this only fires on an actual plate-to-plate
      // transition (the client tracks that locally), so the ordinary chat-message-rate gate fits.
      if (isWsMsgRateLimited(ws)) return;
      const room = rooms.get(ws.bbRoom);
      const bb = room && room.bb;
      const me = bb && bb.players.get(ws);
      if (!me || me.dueling || me.matchId) return; // already fighting elsewhere — can't also queue
      const stationId = String(msg.stationId || '');
      const station = bb.stations[stationId];
      if (!station) return; // unknown station id — not reachable by the real client, no feedback needed
      const side = msg.side === 'a' || msg.side === 'b' ? msg.side : null;
      const slot = Math.floor(+msg.slot);
      if (!side || !Number.isInteger(slot) || slot < 0 || slot >= station.n) return; // malformed — same as above
      if (!me.hasPos) return; // no real position on file yet — see the entry's own hasPos comment at bb-join
      const platePos = bbPlatePosition(stationId, side, slot);
      const dx = me.x - platePos.x;
      const dz = me.z - platePos.z;
      if (dx * dx + dz * dz > BB_PLATE_ENTER_MAX_DIST * BB_PLATE_ENTER_MAX_DIST) return; // not actually near this plate — same "not reachable by a real client" no-feedback-needed case as above
      // Both of these ARE reachable by the real client (its plate detection is purely distance-
      // based and doesn't know a station is locked, and two players can physically step onto the
      // same slot in the same instant) — tell the requester explicitly so it can correct its own
      // optimistic bbCurrentPlate immediately, instead of silently believing it holds a slot it
      // doesn't until it happens to physically walk off that spot.
      if (station.matchId || station.queue[side][slot]) {
        send(ws, { type: 'bb-plate-rejected', stationId, side, slot });
        return;
      }
      bbClearPlate(bb, ws.bbRoom, ws); // step off any other plate first
      station.queue[side][slot] = ws;
      me.plateStation = stationId; me.plateSide = side; me.plateSlot = slot;
      broadcastBbStation(ws.bbRoom, stationId);
      bbTryStartMatch(bb, ws.bbRoom, stationId);
      return;
    }

    if (msg.type === 'bb-plate-leave' && ws.bbRoom) {
      const room = rooms.get(ws.bbRoom);
      const bb = room && room.bb;
      if (bb) bbClearPlate(bb, ws.bbRoom, ws);
      return;
    }

    if (msg.type === 'bb-shoot' && ws.bbRoom) {
      const room = rooms.get(ws.bbRoom);
      const bb = room && room.bb;
      const me = bb && bb.players.get(ws);
      if (!me) return;
      if (me.matchId) {
        // NvN match branch — same loose "trust reported position, server gates cooldown/range/
        // alive-state" model as the 1v1 branch below, generalized to pick an explicit target
        // (there's no longer a single implicit opponent once more than one enemy can be in range).
        const myMatch = bb.matches.get(me.matchId);
        if (!myMatch || myMatch.phase !== 'active' || me.eliminated) return; // still mid pre-match map vote, or already dead
        const now = Date.now();
        if (now - me.lastShotAt < (me.hacks && me.hacks.rapid ? 40 : BB_WEAPON.cooldownMs)) return;
        me.lastShotAt = now;
        const target = bbFindById(bb, String(msg.targetId || ''));
        if (!target || target.ws === ws) return;
        if (target.p.matchId !== me.matchId || target.p.matchSide === me.matchSide || target.p.eliminated) return;
        if (now - target.p.respawnedAt < BB_RESPAWN_GRACE_MS) return;
        const dx = me.x - target.p.x, dy = me.y - target.p.y, dz = me.z - target.p.z;
        if (!(me.hacks && me.hacks.infrange) && Math.sqrt(dx * dx + dy * dy + dz * dz) > BB_WEAPON.range) return;
        target.p.health = Math.max(0, target.p.health - bbShotDamage(me, target.p));
        if (target.p.health > 0) {
          send(target.ws, { type: 'bb-match-hit', health: target.p.health, byId: me.id });
          send(ws, { type: 'bb-match-hit-confirm', targetId: target.p.id, targetHealth: target.p.health });
          // The two messages above only ever reach the shooter and the target — everyone else in
          // the match (teammates on either side) never learns this happened, so their own roster
          // panel keeps showing this player at full health until they suddenly flip to eliminated.
          // This broadcast is redundant for the shooter/target (who already got a more specific
          // message above) but harmless — their client just won't find target.p.id in their own
          // teammates/enemies list (never includes yourself) and no-ops.
          broadcastToBbMatch(bb, me.matchId, { type: 'bb-match-roster-health', id: target.p.id, health: target.p.health });
          return;
        }
        target.p.eliminated = true;
        // Found by the Fight for Glory client-correctness audit: the lethal blow used to skip
        // straight to bb-match-eliminated/bb-match-player-eliminated, never sending the target its
        // own bb-match-hit (so their health bar froze at its last non-lethal value instead of
        // dropping to 0, with no final damage flash/sound) or the shooter their usual bb-match-hit-
        // confirm (so no hit marker/roster update on the kill itself) — both messages exist and
        // already do exactly the right thing for every non-lethal hit above, they just weren't
        // being sent on the hit that actually matters most. Sent in addition to, not instead of,
        // the elimination messages below, which still drive the eliminated/spectator state itself.
        send(target.ws, { type: 'bb-match-hit', health: 0, byId: me.id });
        send(ws, { type: 'bb-match-hit-confirm', targetId: target.p.id, targetHealth: 0 });
        send(target.ws, { type: 'bb-match-eliminated' });
        broadcastToBbMatch(bb, me.matchId, { type: 'bb-match-player-eliminated', matchId: me.matchId, id: target.p.id });
        bbCheckMatchEnd(bb, ws.bbRoom, me.matchId);
        return;
      }
      if (!me.dueling || !me.opponentId || !me.duelId) return;
      const duel = bb.duels.get(me.duelId);
      if (!duel || duel.phase !== 'active') return; // still mid pre-duel map vote
      const now = Date.now();
      if (now - me.lastShotAt < (me.hacks && me.hacks.rapid ? 40 : BB_WEAPON.cooldownMs)) return;
      // Consumed right after the cooldown check clears, not only on a landed hit — same fix (and
      // full explanation) as bc-punch/sw-strike/fg-shoot; a shot that misses used to cost
      // nothing, leaving the cooldown trivially bypassable by spamming at an out-of-range target.
      me.lastShotAt = now;
      const target = bbFindById(bb, me.opponentId);
      // Belt-and-suspenders self-target check matching sw-strike/fg-shoot exactly, even though
      // opponentId can't structurally point at yourself (see bb-challenge-response above).
      if (!target || target.ws === ws) return;
      if (!target.p.dueling || target.p.opponentId !== me.id) return; // opponent already left the duel
      if (now - target.p.respawnedAt < BB_RESPAWN_GRACE_MS) return;
      const dx = me.x - target.p.x, dy = me.y - target.p.y, dz = me.z - target.p.z;
      if (!(me.hacks && me.hacks.infrange) && Math.sqrt(dx * dx + dy * dy + dz * dz) > BB_WEAPON.range) return;
      target.p.health = Math.max(0, target.p.health - bbShotDamage(me, target.p));
      if (target.p.health > 0) {
        send(target.ws, { type: 'bb-hit', health: target.p.health, byId: me.id });
        // The shooter has no other way to learn their opponent's new health — unlike fg-shoot's
        // shared 2-slot model where both sides already track a scoreboard, an open peer-to-peer
        // lobby's client only knows what the server tells it, so a landed-but-not-lethal hit needs
        // its own explicit reply back to the shooter for the duel HUD's opponent health bar.
        send(ws, { type: 'bb-hit-confirm', opponentHealth: target.p.health });
        return;
      }
      // A knockdown wins the round, not the whole duel — first to BB_ROUNDS_TO_WIN round wins
      // takes the match (see the map-voting comment above for why: a duel now opens with its own
      // pre-fight map vote, so "5 rounds on the map you picked" is worth more than a single kill).
      const iAmA = duel.aWs === ws;
      if (iAmA) duel.roundsWonA += 1; else duel.roundsWonB += 1;
      const myRounds = iAmA ? duel.roundsWonA : duel.roundsWonB;
      const oppRounds = iAmA ? duel.roundsWonB : duel.roundsWonA;
      if (myRounds >= BB_ROUNDS_TO_WIN) {
        const finishedDuelId = me.duelId;
        me.dueling = false; me.opponentId = null; me.duelId = null;
        target.p.dueling = false; target.p.opponentId = null; target.p.duelId = null;
        // A win with admin hacks on doesn't touch either player's win streak (leaderboard stays fair).
        if (!bbHasHacks(me) && !bbHasHacks(target.p)) {
          db.bumpBbWinStreak(me.name, true);
          db.bumpBbWinStreak(target.p.name, false);
        }
        send(ws, { type: 'bb-duel-won', roundsWon: myRounds, roundsLost: oppRounds });
        send(target.ws, { type: 'bb-duel-lost', roundsWon: oppRounds, roundsLost: myRounds });
        bb.duels.delete(finishedDuelId);
        return;
      }
      me.health = BB_MAX_HEALTH; me.respawnedAt = now;
      target.p.health = BB_MAX_HEALTH; target.p.respawnedAt = now;
      send(ws, { type: 'bb-duel-round-end', won: true, roundsWon: myRounds, roundsLost: oppRounds });
      send(target.ws, { type: 'bb-duel-round-end', won: false, roundsWon: oppRounds, roundsLost: myRounds });
      return;
    }

    if (msg.type === 'tv-join') {
      if (isWsMsgRateLimited(ws)) return; // see bc-join's comment on this same guard
      const code = String(msg.code || '').toUpperCase().trim();
      const name = String(msg.name || 'Player').slice(0, 30).trim() || 'Player';
      if (!code) return;
      if (db.isBannedFromRoom(code, ws.accountId || null, name)) {
        send(ws, { type: 'tv-join-error', message: "You've been banned from this room" });
        return;
      }
      if (ws.tvRoom === code) return; // see bc-join's comment on this same guard
      if (ws.tvRoom) leaveTv(ws);
      const room = getOrCreateRoom(code);
      if (!room.tv) {
        room.tv = { players: new Map(), currentQuestion: null, usedQuestions: new Set(), answeredThisRound: new Map(), roundEndAt: null, timer: null };
      }
      const tv = room.tv;
      if (tv.players.size >= MAX_GAME_PLAYERS) {
        send(ws, { type: 'tv-full' });
        return;
      }
      const id = crypto.randomUUID();
      ws.tvRoom = code;
      ws.tvId = id;
      tv.players.set(ws, { id, name, score: 0 });
      const inRound = tv.currentQuestion !== null;
      send(ws, { type: 'tv-init', id, players: tvScores(tv) });
      if (inRound) {
        const q = TV_QUESTIONS[tv.currentQuestion];
        // alreadyAnswered lets a reconnecting client correctly disable choice buttons instead of
        // blindly re-enabling them for someone who answered this exact question before a brief
        // disconnect — the server-side duplicate-answer guard above is keyed by name for the
        // same reconnect case, so this just keeps the UI honest about it too.
        send(ws, { type: 'tv-question', question: q.q, choices: q.choices, category: q.category, endsAt: tv.roundEndAt, alreadyAnswered: tv.answeredThisRound.has(name) });
      }
      broadcastTv(code, { type: 'tv-player-joined', id, name }, ws);
      setRoomActivity(code, name, 'tv');
      return;
    }

    if (msg.type === 'tv-start' && ws.tvRoom) {
      const room = rooms.get(ws.tvRoom);
      const tv = room && room.tv;
      if (!tv || tv.currentQuestion !== null) return;
      if (tv.usedQuestions.size >= TV_QUESTIONS.length) tv.usedQuestions.clear();
      let idx;
      do { idx = Math.floor(Math.random() * TV_QUESTIONS.length); } while (tv.usedQuestions.has(idx));
      tv.usedQuestions.add(idx);
      tv.currentQuestion = idx;
      tv.answeredThisRound = new Map();
      tv.roundEndAt = Date.now() + TV_ROUND_MS;
      clearTimeout(tv.timer);
      tv.timer = setTimeout(() => endTvRound(ws.tvRoom), TV_ROUND_MS);
      const q = TV_QUESTIONS[idx];
      broadcastTv(ws.tvRoom, { type: 'tv-question', question: q.q, choices: q.choices, category: q.category, endsAt: tv.roundEndAt });
      return;
    }

    if (msg.type === 'tv-answer' && ws.tvRoom) {
      const room = rooms.get(ws.tvRoom);
      const tv = room && room.tv;
      if (!tv || tv.currentQuestion === null || !tv.roundEndAt) return;
      const me = tv.players.get(ws);
      // Keyed by name, not the per-connection id — tv-join mints a brand-new random id on every
      // join, including a reconnect mid-round (brief network blip, bouncing to another tab), so
      // keying this by id let a reconnected player answer (and score) the same question twice.
      if (!me || tv.answeredThisRound.has(me.name)) return;
      const q = TV_QUESTIONS[tv.currentQuestion];
      const choice = Math.floor(+msg.choice);
      const correct = choice === q.answerIndex;
      tv.answeredThisRound.set(me.name, correct);
      let points = 0;
      if (correct) {
        const rank = [...tv.answeredThisRound.values()].filter(Boolean).length;
        points = rank === 1 ? 3 : rank === 2 ? 2 : 1; // speed bonus for the first couple of correct answers
        me.score += points;
        db.bumpLeaderboard(ws.tvRoom, 'trivia', me.name, me.score, ws.scoreAccountId);
      }
      send(ws, { type: 'tv-answer-ack', correct, points, score: me.score });
      broadcastTv(ws.tvRoom, { type: 'tv-answer-count', answered: tv.answeredThisRound.size, total: tv.players.size }, ws);
      if (tv.answeredThisRound.size >= tv.players.size) endTvRound(ws.tvRoom);
      return;
    }

    if (msg.type === 'tv-leave') {
      leaveTv(ws);
      return;
    }

    if (msg.type === 'tv-leaderboard' && ws.tvRoom) {
      // Found by a minigame-authority audit: every leaderboard-fetch handler in this file (this
      // one and its five siblings — arcade/hm/ch/tt/dg) was missing the isWsMsgRateLimited gate
      // every other state-mutating handler already has — a signed-in-or-not client could hammer
      // unlimited synchronous db.getLeaderboard reads with no cost. Same flood-cost-only shape
      // (no IDOR — the query is already correctly scoped to the caller's own room) as the
      // get-group-dm-threads/get-group-dm-messages fix from an earlier dimension.
      if (isWsMsgRateLimited(ws)) return;
      send(ws, { type: 'tv-leaderboard-result', scores: db.getLeaderboard(ws.tvRoom, 'trivia', 10) });
      return;
    }

    if (msg.type === 'arcade-join') {
      if (isWsMsgRateLimited(ws)) return; // see bc-join's comment on this same guard
      const code = String(msg.code || '').toUpperCase().trim();
      const name = String(msg.name || 'Player').slice(0, 30).trim() || 'Player';
      const game = String(msg.game || '');
      if (!code || !ARCADE_LEADERBOARD_KEY[game]) return;
      if (db.isBannedFromRoom(code, ws.accountId || null, name)) {
        send(ws, { type: 'arcade-join-error', message: "You've been banned from this room" });
        return;
      }
      // Every other minigame *-join handler guards against a repeat join overwriting its room
      // field with no cleanup of the OLD room's activity entry first (see bc-join's own comment
      // on this same shape) — arcade-join was the one handler missing it (found by a systematic
      // sweep for this bug class). Without this, a second arcade-join for a different room/name
      // left the OLD room's setRoomActivity entry permanently orphaned: neither arcade-leave nor
      // WS-close cleanup can reach it once ws.arcadeRoom/ws.arcadeName point elsewhere. Clearing
      // unconditionally (rather than adding an early-return skip for an identical repeat join,
      // unlike bc-join etc.) keeps every existing response this handler already sends unchanged
      // for the real client, which only ever calls this once per page load anyway.
      if (ws.arcadeRoom && ws.arcadeName) clearRoomActivity(ws.arcadeRoom, ws.arcadeName);
      ws.arcadeRoom = code;
      ws.arcadeGame = game;
      ws.arcadeName = name;
      ws.arcadeJoinedAt = Date.now();
      setRoomActivity(code, name, ARCADE_ACTIVITY_CODE[game]);
      send(ws, { type: 'arcade-leaderboard', scores: db.getLeaderboard(code, ARCADE_LEADERBOARD_KEY[game], 10) });
      return;
    }

    if (msg.type === 'arcade-submit-score' && ws.arcadeRoom) {
      const nowArcade = Date.now();
      if (nowArcade - (ws.arcadeJoinedAt || 0) < ARCADE_SUBMIT_MIN_SESSION_MS) return;
      if (nowArcade - (ws.lastArcadeSubmitAt || 0) < ARCADE_SUBMIT_COOLDOWN_MS) return;
      ws.lastArcadeSubmitAt = nowArcade;
      const score = Math.max(0, Math.min(100000, Math.floor(+msg.score || 0)));
      db.bumpLeaderboard(ws.arcadeRoom, ARCADE_LEADERBOARD_KEY[ws.arcadeGame], ws.arcadeName, score, ws.scoreAccountId);
      send(ws, { type: 'arcade-leaderboard', scores: db.getLeaderboard(ws.arcadeRoom, ARCADE_LEADERBOARD_KEY[ws.arcadeGame], 10) });
      return;
    }

    if (msg.type === 'arcade-leaderboard' && ws.arcadeRoom) {
      // Same missing-flood-gate fix as tv-leaderboard above.
      if (isWsMsgRateLimited(ws)) return;
      send(ws, { type: 'arcade-leaderboard', scores: db.getLeaderboard(ws.arcadeRoom, ARCADE_LEADERBOARD_KEY[ws.arcadeGame], 10) });
      return;
    }

    if (msg.type === 'arcade-leave') {
      if (ws.arcadeRoom && ws.arcadeName) clearRoomActivity(ws.arcadeRoom, ws.arcadeName);
      ws.arcadeRoom = null;
      ws.arcadeGame = null;
      return;
    }

    // Global (not room-scoped) and read-only — see bumpBbWinStreak's own comment on why win streak
    // doesn't ride the generic arcade-* protocol above. No join/session-tracking needed since
    // nothing is ever submitted through this connection; it's purely a leaderboard fetch.
    if (msg.type === 'bb-winstreak-leaderboard') {
      if (isWsMsgRateLimited(ws)) return;
      send(ws, { type: 'bb-winstreak-leaderboard-result', scores: db.getBbWinStreakLeaderboard(10) });
      return;
    }

    if (msg.type === 'hm-join') {
      if (isWsMsgRateLimited(ws)) return; // see bc-join's comment on this same guard
      const code = String(msg.code || '').toUpperCase().trim();
      const name = String(msg.name || 'Player').slice(0, 30).trim() || 'Player';
      if (!code) return;
      if (db.isBannedFromRoom(code, ws.accountId || null, name)) {
        send(ws, { type: 'hm-join-error', message: "You've been banned from this room" });
        return;
      }
      if (ws.hmRoom === code) return; // see bc-join's comment on this same guard
      if (ws.hmRoom) leaveHm(ws);
      const room = getOrCreateRoom(code);
      if (!room.hm) {
        room.hm = { players: new Map(), word: null, guessedLetters: new Set(), wrongCount: 0, roundActive: false };
      }
      const hm = room.hm;
      if (hm.players.size >= MAX_GAME_PLAYERS) {
        send(ws, { type: 'hm-full' });
        return;
      }
      const id = crypto.randomUUID();
      ws.hmRoom = code;
      ws.hmId = id;
      hm.players.set(ws, { id, name, score: 0 });
      send(ws, {
        type: 'hm-init',
        id,
        players: hmScores(hm),
        roundActive: hm.roundActive,
        revealedWord: hmRevealedWord(hm),
        guessedLetters: [...hm.guessedLetters],
        wrongCount: hm.wrongCount,
        maxWrong: HM_MAX_WRONG,
      });
      broadcastHm(code, { type: 'hm-player-joined', id, name }, ws);
      setRoomActivity(code, name, 'hm');
      return;
    }

    if (msg.type === 'hm-start' && ws.hmRoom) {
      const room = rooms.get(ws.hmRoom);
      const hm = room && room.hm;
      if (!hm || hm.roundActive) return;
      hm.word = DG_ALL_WORDS[Math.floor(Math.random() * DG_ALL_WORDS.length)].toLowerCase();
      hm.guessedLetters = new Set();
      hm.wrongCount = 0;
      hm.roundActive = true;
      broadcastHm(ws.hmRoom, {
        type: 'hm-round-start',
        revealedWord: hmRevealedWord(hm),
        wrongCount: 0,
        maxWrong: HM_MAX_WRONG,
      });
      return;
    }

    if (msg.type === 'hm-guess-letter' && ws.hmRoom) {
      const room = rooms.get(ws.hmRoom);
      const hm = room && room.hm;
      if (!hm || !hm.roundActive) return;
      const me = hm.players.get(ws);
      if (!me) return;
      const letter = String(msg.letter || '').toLowerCase().slice(0, 1);
      if (!/^[a-z]$/.test(letter) || hm.guessedLetters.has(letter)) return;
      hm.guessedLetters.add(letter);
      const correct = hm.word.includes(letter);
      if (correct) {
        me.score += 1;
        db.bumpLeaderboard(ws.hmRoom, 'hangman', me.name, me.score, ws.scoreAccountId);
      } else {
        hm.wrongCount += 1;
      }
      const revealedWord = hmRevealedWord(hm);
      const won = !revealedWord.includes(null);
      const lost = hm.wrongCount >= HM_MAX_WRONG;
      broadcastHm(ws.hmRoom, {
        type: 'hm-letter-result',
        letter,
        correct,
        by: me.name,
        revealedWord,
        wrongCount: hm.wrongCount,
        scores: hmScores(hm),
      });
      if (won || lost) {
        hm.roundActive = false;
        broadcastHm(ws.hmRoom, { type: 'hm-round-end', won, word: hm.word, scores: hmScores(hm) });
      }
      return;
    }

    if (msg.type === 'hm-leaderboard' && ws.hmRoom) {
      // Same missing-flood-gate fix as tv-leaderboard above.
      if (isWsMsgRateLimited(ws)) return;
      send(ws, { type: 'hm-leaderboard-result', scores: db.getLeaderboard(ws.hmRoom, 'hangman', 10) });
      return;
    }

    if (msg.type === 'hm-leave') {
      leaveHm(ws);
      return;
    }

    if (msg.type === 'qd-join') {
      if (isWsMsgRateLimited(ws)) return;
      const code = String(msg.code || '').toUpperCase().trim();
      const name = String(msg.name || 'Player').slice(0, 30).trim() || 'Player';
      if (!code) return;
      if (db.isBannedFromRoom(code, ws.accountId || null, name)) { send(ws, { type: 'qd-join-error', message: "You've been banned from this room" }); return; }
      if (ws.qdRoom === code) return;
      if (ws.qdRoom) leaveQd(ws);
      const room = getOrCreateRoom(code);
      if (!room.qd) room.qd = { players: new Map(), state: 'idle', goAt: 0, goTimer: null, endTimer: null };
      if (room.qd.players.size >= MAX_GAME_PLAYERS) { send(ws, { type: 'qd-full' }); return; }
      const id = crypto.randomUUID();
      ws.qdRoom = code;
      room.qd.players.set(ws, { id, name, wins: 0, best: null, inRound: false, ms: null, early: false });
      send(ws, { type: 'qd-init', id, players: qdPlayers(room.qd), state: room.qd.state });
      broadcastQd(code, { type: 'qd-players', players: qdPlayers(room.qd) });
      setRoomActivity(code, name, 'qd');
      return;
    }

    if (msg.type === 'qd-start' && ws.qdRoom) {
      if (isWsMsgRateLimited(ws)) return;
      const code = ws.qdRoom;
      const qd = rooms.get(code) && rooms.get(code).qd;
      if (!qd || qd.state !== 'idle') return;
      qd.state = 'waiting';
      for (const p of qd.players.values()) { p.inRound = true; p.ms = null; p.early = false; }
      broadcastQd(code, { type: 'qd-ready', by: qd.players.get(ws).name });
      const delay = 1800 + crypto.randomInt(3200);
      qd.goTimer = setTimeout(() => {
        if (qd.state !== 'waiting') return;
        qd.state = 'go';
        qd.goAt = Date.now();
        broadcastQd(code, { type: 'qd-go' });
        qd.endTimer = setTimeout(() => endQdRound(code), QD_MAX_MS + 1000);
      }, delay);
      return;
    }

    if (msg.type === 'qd-tap' && ws.qdRoom) {
      const code = ws.qdRoom;
      const qd = rooms.get(code) && rooms.get(code).qd;
      const me = qd && qd.players.get(ws);
      if (!qd || !me || !me.inRound || me.early || me.ms != null || qd.state === 'idle') return;
      if (qd.state === 'waiting') {
        me.early = true;
        broadcastQd(code, { type: 'qd-tapped', id: me.id, early: true });
      } else {
        // The browser's own measurement, but never faster than humanly possible and never more
        // than the time that has really passed since GO went out.
        let ms = Math.round(Number(msg.ms));
        if (!Number.isFinite(ms)) return;
        ms = Math.max(QD_MIN_MS, Math.min(ms, Date.now() - qd.goAt + 50, QD_MAX_MS));
        me.ms = ms;
        if (me.best == null || ms < me.best) me.best = ms;
        db.bumpLeaderboard(code, 'quickdraw', me.name, Math.max(0, 1000 - ms), ws.scoreAccountId);
        broadcastQd(code, { type: 'qd-tapped', id: me.id, ms });
      }
      if (![...qd.players.values()].some((p) => p.inRound && p.ms == null && !p.early)) endQdRound(code);
      return;
    }

    if (msg.type === 'qd-leaderboard' && ws.qdRoom) {
      if (isWsMsgRateLimited(ws)) return;
      send(ws, { type: 'qd-leaderboard-result', scores: db.getLeaderboard(ws.qdRoom, 'quickdraw', 10) });
      return;
    }

    if (msg.type === 'qd-leave') { leaveQd(ws); return; }

    if (msg.type === 'dab-join') {
      if (isWsMsgRateLimited(ws)) return;
      const code = String(msg.code || '').toUpperCase().trim();
      const name = String(msg.name || 'Player').slice(0, 30).trim() || 'Player';
      if (!code) return;
      if (db.isBannedFromRoom(code, ws.accountId || null, name)) { send(ws, { type: 'dab-join-error', message: "You've been banned from this room" }); return; }
      if (ws.dabRoom === code) return;
      if (ws.dabRoom) leaveDab(ws);
      const room = getOrCreateRoom(code);
      if (!room.dab) room.dab = { clients: new Map(), seats: [], phase: 'lobby', size: 5, h: [], v: [], boxes: [], turn: null, turnEndsAt: 0, turnTimer: null, last: null, winners: [] };
      const g = room.dab;
      if (g.clients.size >= MAX_GAME_PLAYERS) { send(ws, { type: 'dab-full' }); return; }
      const me = { id: crypto.randomUUID(), name, score: 0, wins: 0, color: null, accountId: ws.scoreAccountId || null };
      ws.dabRoom = code;
      g.clients.set(ws, me);
      // Before a game starts (or after one ends) you get a seat; mid-game you watch until the next.
      if (g.phase !== 'playing' && g.seats.length < DAB_MAX_PLAYERS) g.seats.push(me);
      send(ws, { type: 'dab-init', id: me.id });
      broadcastDab(code, dabState(g));
      setRoomActivity(code, name, 'dab');
      return;
    }

    if (msg.type === 'dab-start' && ws.dabRoom) {
      if (isWsMsgRateLimited(ws)) return;
      const code = ws.dabRoom;
      const g = rooms.get(code) && rooms.get(code).dab;
      if (!g || g.phase === 'playing') return;
      const me = g.clients.get(ws);
      // A new game: everyone still here (up to 4, counting bots) gets a seat, in the order they arrived.
      const bots = g.seats.filter((p) => p.isBot);
      g.seats = [...g.clients.values()].filter((p) => g.seats.includes(p) && !p.left).slice(0, DAB_MAX_PLAYERS - bots.length);
      for (const p of g.clients.values()) if (!g.seats.includes(p) && g.seats.length + bots.length < DAB_MAX_PLAYERS) g.seats.push(p);
      g.seats.push(...bots);
      if (!g.seats.includes(me)) { send(ws, { type: 'dab-error', message: 'The game is full (4 players) — you can watch this one.' }); return; }
      if (g.seats.length < 2) { send(ws, { type: 'dab-error', message: 'You need at least 2 players — invite someone!' }); return; }
      const n = DAB_SIZES[msg.size] || 5;
      g.size = n;
      g.h = dabGrid(n + 1, n, null);
      g.v = dabGrid(n, n + 1, null);
      g.boxes = dabGrid(n, n, null);
      g.last = null;
      g.winners = [];
      g.phase = 'playing';
      g.seats.forEach((p, i) => { p.score = 0; p.left = false; p.color = DAB_COLORS[i]; });
      dabSetTurn(code, g, g.seats[crypto.randomInt(g.seats.length)].id);
      broadcastDab(code, dabState(g));
      dabMaybeBot(code, g);
      return;
    }

    if ((msg.type === 'dab-add-bot' || msg.type === 'dab-remove-bot') && ws.dabRoom) {
      if (isWsMsgRateLimited(ws)) return;
      const code = ws.dabRoom;
      const g = rooms.get(code) && rooms.get(code).dab;
      if (!g || g.phase === 'playing') return;
      if (msg.type === 'dab-remove-bot') g.seats = g.seats.filter((p) => !p.isBot);
      else {
        if (g.seats.length >= DAB_MAX_PLAYERS) { send(ws, { type: 'dab-error', message: 'The game is full (4 players).' }); return; }
        const n = g.seats.filter((p) => p.isBot).length + 1;
        g.seats.push({ id: crypto.randomUUID(), name: n === 1 ? '🤖 Valk Bot' : `🤖 Valk Bot ${n}`, isBot: true, score: 0, wins: 0, color: null, accountId: null });
      }
      broadcastDab(code, dabState(g));
      return;
    }

    if (msg.type === 'dab-move' && ws.dabRoom) {
      const code = ws.dabRoom;
      const g = rooms.get(code) && rooms.get(code).dab;
      const me = g && g.clients.get(ws);
      if (!g || !me || g.phase !== 'playing' || g.turn !== me.id) return;
      const kind = msg.kind === 'v' ? 'v' : msg.kind === 'h' ? 'h' : null;
      const r = Number(msg.r);
      const c = Number(msg.c);
      const grid = kind === 'h' ? g.h : kind === 'v' ? g.v : null;
      if (!grid || !Number.isInteger(r) || !Number.isInteger(c) || !grid[r] || grid[r][c] !== null) return;
      dabApplyMove(code, g, me, kind, r, c);
      broadcastDab(code, dabState(g));
      dabMaybeBot(code, g);
      return;
    }

    if (msg.type === 'dab-leaderboard' && ws.dabRoom) {
      if (isWsMsgRateLimited(ws)) return;
      send(ws, { type: 'dab-leaderboard-result', scores: db.getLeaderboard(ws.dabRoom, 'dots', 10) });
      return;
    }

    if (msg.type === 'dab-leave') { leaveDab(ws); return; }

    if (msg.type === 'bingo-join') {
      if (isWsMsgRateLimited(ws)) return;
      const code = String(msg.code || '').toUpperCase().trim();
      const name = String(msg.name || 'Player').slice(0, 30).trim() || 'Player';
      if (!code) return;
      if (db.isBannedFromRoom(code, ws.accountId || null, name)) { send(ws, { type: 'bingo-join-error', message: "You've been banned from this room" }); return; }
      if (ws.bingoRoom === code) return;
      if (ws.bingoRoom) leaveBingo(ws);
      const room = getOrCreateRoom(code);
      if (!room.bingo) room.bingo = { players: new Map(), phase: 'lobby', deck: [], called: [], callTimer: null, winner: null };
      const g = room.bingo;
      if (g.players.size >= MAX_GAME_PLAYERS) { send(ws, { type: 'bingo-full' }); return; }
      const me = { id: crypto.randomUUID(), name, wins: 0, card: bingoCard(), falseUntil: 0, accountId: ws.scoreAccountId || null };
      ws.bingoRoom = code;
      g.players.set(ws, me);
      send(ws, { type: 'bingo-init', id: me.id, card: me.card, phase: g.phase, called: g.called, winner: g.winner, players: bingoPlayers(g) });
      broadcastBingo(code, { type: 'bingo-players', players: bingoPlayers(g) });
      setRoomActivity(code, name, 'bingo');
      return;
    }

    if (msg.type === 'bingo-start' && ws.bingoRoom) {
      if (isWsMsgRateLimited(ws)) return;
      const code = ws.bingoRoom;
      const g = rooms.get(code) && rooms.get(code).bingo;
      if (!g || g.phase === 'playing') return;
      const deck = Array.from({ length: 75 }, (_, i) => i + 1);
      for (let i = deck.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [deck[i], deck[j]] = [deck[j], deck[i]]; }
      g.deck = deck;
      g.called = [];
      g.winner = null;
      g.phase = 'playing';
      for (const [client, p] of g.players) {
        p.card = bingoCard();
        p.falseUntil = 0;
        send(client, { type: 'bingo-new-card', card: p.card });
      }
      broadcastBingo(code, { type: 'bingo-started', by: g.players.get(ws).name, callMs: BINGO_CALL_MS });
      stopBingoCalling(g);
      g.callTimer = setInterval(() => bingoCallNext(code), BINGO_CALL_MS);
      setTimeout(() => bingoCallNext(code), 1200);
      return;
    }

    if (msg.type === 'bingo-claim' && ws.bingoRoom) {
      if (isWsMsgRateLimited(ws)) return;
      const code = ws.bingoRoom;
      const g = rooms.get(code) && rooms.get(code).bingo;
      const me = g && g.players.get(ws);
      if (!g || !me || g.phase !== 'playing') return;
      if (Date.now() < me.falseUntil) { send(ws, { type: 'bingo-wait', seconds: Math.ceil((me.falseUntil - Date.now()) / 1000) }); return; }
      const line = bingoLine(me.card, new Set(g.called));
      if (!line) {
        me.falseUntil = Date.now() + BINGO_FALSE_WAIT_MS;
        send(ws, { type: 'bingo-false', seconds: BINGO_FALSE_WAIT_MS / 1000 });
        return;
      }
      stopBingoCalling(g);
      g.phase = 'over';
      me.wins += 1;
      g.winner = { id: me.id, name: me.name, line, card: me.card };
      db.addLeaderboardPoint(code, 'bingo', me.name, me.accountId);
      announceGameResult(code, 'bingo', `🅱️ ${me.name} got BINGO! (${g.called.length} numbers called)`);
      broadcastBingo(code, { type: 'bingo-over', winner: g.winner, players: bingoPlayers(g) });
      return;
    }

    if (msg.type === 'bingo-leaderboard' && ws.bingoRoom) {
      if (isWsMsgRateLimited(ws)) return;
      send(ws, { type: 'bingo-leaderboard-result', scores: db.getLeaderboard(ws.bingoRoom, 'bingo', 10) });
      return;
    }

    if (msg.type === 'bingo-leave') { leaveBingo(ws); return; }

    if (msg.type === 'sl-join') {
      if (isWsMsgRateLimited(ws)) return;
      const code = String(msg.code || '').toUpperCase().trim();
      const name = String(msg.name || 'Player').slice(0, 30).trim() || 'Player';
      if (!code) return;
      if (db.isBannedFromRoom(code, ws.accountId || null, name)) { send(ws, { type: 'sl-join-error', message: "You've been banned from this room" }); return; }
      if (ws.slRoom === code) return;
      if (ws.slRoom) leaveSl(ws);
      const room = getOrCreateRoom(code);
      if (!room.sl) room.sl = { clients: new Map(), seats: [], phase: 'lobby', turn: null, turnEndsAt: 0, turnTimer: null, last: null, winner: null };
      const g = room.sl;
      if (g.clients.size >= MAX_GAME_PLAYERS) { send(ws, { type: 'sl-full' }); return; }
      const me = { id: crypto.randomUUID(), name, color: null, pos: 0, wins: 0, accountId: ws.scoreAccountId || null };
      ws.slRoom = code;
      g.clients.set(ws, me);
      if (g.phase !== 'playing' && g.seats.length < SL_MAX_PLAYERS) g.seats.push(me);
      send(ws, { type: 'sl-init', id: me.id, jumps: SL_JUMPS });
      broadcastSl(code, slState(g));
      setRoomActivity(code, name, 'sl');
      return;
    }

    if (msg.type === 'sl-start' && ws.slRoom) {
      if (isWsMsgRateLimited(ws)) return;
      const code = ws.slRoom;
      const g = rooms.get(code) && rooms.get(code).sl;
      if (!g || g.phase === 'playing') return;
      const me = g.clients.get(ws);
      const bots = g.seats.filter((p) => p.isBot);
      g.seats = [...g.clients.values()].filter((p) => g.seats.includes(p) && !p.left).slice(0, SL_MAX_PLAYERS - bots.length);
      for (const p of g.clients.values()) if (!g.seats.includes(p) && g.seats.length + bots.length < SL_MAX_PLAYERS) g.seats.push(p);
      g.seats.push(...bots);
      if (!g.seats.includes(me)) { send(ws, { type: 'sl-error', message: 'The game is full (4 players) — you can watch this one.' }); return; }
      if (g.seats.length < 2) { send(ws, { type: 'sl-error', message: 'You need at least 2 players — invite someone!' }); return; }
      g.seats.forEach((p, i) => { p.pos = 0; p.left = false; p.color = SL_COLORS[i]; });
      g.rollNo = 0;
      g.phase = 'playing';
      g.last = null;
      g.winner = null;
      slSetTurn(code, g, g.seats[crypto.randomInt(g.seats.length)].id);
      broadcastSl(code, slState(g));
      return;
    }

    if ((msg.type === 'sl-add-bot' || msg.type === 'sl-remove-bot') && ws.slRoom) {
      if (isWsMsgRateLimited(ws)) return;
      const code = ws.slRoom;
      const g = rooms.get(code) && rooms.get(code).sl;
      if (!g || g.phase === 'playing') return;
      if (msg.type === 'sl-remove-bot') g.seats = g.seats.filter((p) => !p.isBot);
      else {
        if (g.seats.length >= SL_MAX_PLAYERS) { send(ws, { type: 'sl-error', message: 'The game is full (4 players).' }); return; }
        const n = g.seats.filter((p) => p.isBot).length + 1;
        g.seats.push({ id: crypto.randomUUID(), name: n === 1 ? '🤖 Valk Bot' : `🤖 Valk Bot ${n}`, isBot: true, color: null, pos: 0, wins: 0, accountId: null });
      }
      broadcastSl(code, slState(g));
      return;
    }

    if (msg.type === 'sl-roll' && ws.slRoom) {
      const code = ws.slRoom;
      const g = rooms.get(code) && rooms.get(code).sl;
      const me = g && g.clients.get(ws);
      if (!g || !me || g.phase !== 'playing' || g.turn !== me.id) return;
      // a little gap between rolls so the board animation can keep up
      if (g.last && g.last.at && Date.now() - g.last.at < SL_ROLL_GAP_MS) return;
      slRoll(code, g, me);
      g.last.at = Date.now();
      broadcastSl(code, slState(g));
      return;
    }

    if (msg.type === 'sl-leaderboard' && ws.slRoom) {
      if (isWsMsgRateLimited(ws)) return;
      send(ws, { type: 'sl-leaderboard-result', scores: db.getLeaderboard(ws.slRoom, 'snakes', 10) });
      return;
    }

    if (msg.type === 'sl-leave') { leaveSl(ws); return; }

    if (msg.type === 'rv-join') {
      if (isWsMsgRateLimited(ws)) return;
      const code = String(msg.code || '').toUpperCase().trim();
      const name = String(msg.name || 'Player').slice(0, 30).trim() || 'Player';
      if (!code) return;
      if (db.isBannedFromRoom(code, ws.accountId || null, name)) { send(ws, { type: 'rv-join-error', message: "You've been banned from this room" }); return; }
      if (ws.rvRoom === code) return;
      if (ws.rvRoom) leaveRv(ws);
      const room = getOrCreateRoom(code);
      if (!room.rv) room.rv = { clients: new Map(), seats: [], phase: 'lobby', board: rvNewBoard(), turn: null, turnEndsAt: 0, turnTimer: null, last: null, passed: null, winner: null };
      const g = room.rv;
      if (g.clients.size >= MAX_GAME_PLAYERS) { send(ws, { type: 'rv-full' }); return; }
      const me = { id: crypto.randomUUID(), name, color: null, wins: 0, accountId: ws.scoreAccountId || null };
      ws.rvRoom = code;
      g.clients.set(ws, me);
      if (g.phase !== 'playing' && g.seats.length < 2) g.seats.push(me);
      send(ws, { type: 'rv-init', id: me.id });
      broadcastRv(code, rvState(g));
      setRoomActivity(code, name, 'rv');
      return;
    }

    if (msg.type === 'rv-start' && ws.rvRoom) {
      if (isWsMsgRateLimited(ws)) return;
      const code = ws.rvRoom;
      const g = rooms.get(code) && rooms.get(code).rv;
      if (!g || g.phase === 'playing') return;
      const me = g.clients.get(ws);
      const bots = g.seats.filter((p) => p.isBot);
      g.seats = [...g.clients.values()].filter((p) => g.seats.includes(p) && !p.left).slice(0, 2 - bots.length);
      for (const p of g.clients.values()) if (!g.seats.includes(p) && g.seats.length + bots.length < 2) g.seats.push(p);
      g.seats.push(...bots);
      if (!g.seats.includes(me)) { send(ws, { type: 'rv-error', message: 'Two people are already playing — you can watch.' }); return; }
      if (g.seats.length < 2) { send(ws, { type: 'rv-error', message: 'You need 2 players — invite someone!' }); return; }
      // swap colours each game so both get to go first
      const firstBlack = g.lastBlack && g.seats.find((p) => p.id !== g.lastBlack) ? g.seats.find((p) => p.id !== g.lastBlack) : g.seats[crypto.randomInt(2)];
      for (const p of g.seats) { p.color = p === firstBlack ? 'b' : 'w'; p.left = false; }
      g.lastBlack = firstBlack.id;
      g.board = rvNewBoard();
      g.last = null; g.passed = null; g.winner = null;
      g.phase = 'playing';
      rvSetTurn(code, g, 'b');
      broadcastRv(code, rvState(g));
      rvMaybeBot(code, g);
      return;
    }

    if ((msg.type === 'rv-add-bot' || msg.type === 'rv-remove-bot') && ws.rvRoom) {
      if (isWsMsgRateLimited(ws)) return;
      const code = ws.rvRoom;
      const g = rooms.get(code) && rooms.get(code).rv;
      if (!g || g.phase === 'playing') return;
      if (msg.type === 'rv-remove-bot') g.seats = g.seats.filter((p) => !p.isBot);
      else if (!g.seats.some((p) => p.isBot)) {
        if (g.seats.length >= 2) { send(ws, { type: 'rv-error', message: 'Two people are already playing — no room for the bot.' }); return; }
        g.seats.push({ id: crypto.randomUUID(), name: '🤖 Valk Bot', isBot: true, color: null, wins: 0, accountId: null });
      }
      broadcastRv(code, rvState(g));
      return;
    }

    if (msg.type === 'rv-move' && ws.rvRoom) {
      const code = ws.rvRoom;
      const g = rooms.get(code) && rooms.get(code).rv;
      const me = g && g.clients.get(ws);
      if (!g || !me || g.phase !== 'playing' || me.color !== g.turn) return;
      const r = Number(msg.r); const c = Number(msg.c);
      if (!Number.isInteger(r) || !Number.isInteger(c) || r < 0 || r > 7 || c < 0 || c > 7) return;
      if (!rvPlace(code, g, r, c)) { send(ws, { type: 'rv-error', message: "You can't go there — pick a glowing square." }); return; }
      broadcastRv(code, rvState(g));
      rvMaybeBot(code, g);
      return;
    }

    if (msg.type === 'rv-leaderboard' && ws.rvRoom) {
      if (isWsMsgRateLimited(ws)) return;
      send(ws, { type: 'rv-leaderboard-result', scores: db.getLeaderboard(ws.rvRoom, 'reversi', 10) });
      return;
    }

    if (msg.type === 'rv-leave') { leaveRv(ws); return; }

    if (msg.type === 'bs-join') {
      if (isWsMsgRateLimited(ws)) return;
      const code = String(msg.code || '').toUpperCase().trim();
      const name = String(msg.name || 'Player').slice(0, 30).trim() || 'Player';
      if (!code) return;
      if (db.isBannedFromRoom(code, ws.accountId || null, name)) { send(ws, { type: 'bs-join-error', message: "You've been banned from this room" }); return; }
      if (ws.bsRoom === code) return;
      if (ws.bsRoom) leaveBs(ws);
      const room = getOrCreateRoom(code);
      if (!room.bs) room.bs = { clients: new Map(), seats: [], phase: 'lobby', turn: null, turnEndsAt: 0, turnTimer: null, last: null, winner: null };
      const g = room.bs;
      if (g.clients.size >= MAX_GAME_PLAYERS) { send(ws, { type: 'bs-full' }); return; }
      const me = { id: crypto.randomUUID(), name, wins: 0, ready: false, ships: [], shotsAt: [], accountId: ws.scoreAccountId || null };
      ws.bsRoom = code;
      g.clients.set(ws, me);
      if ((g.phase === 'lobby' || g.phase === 'over') && g.seats.length < 2) g.seats.push(me);
      bsSendState(g);
      setRoomActivity(code, name, 'bs');
      return;
    }

    if (msg.type === 'bs-start' && ws.bsRoom) {
      if (isWsMsgRateLimited(ws)) return;
      const g = rooms.get(ws.bsRoom) && rooms.get(ws.bsRoom).bs;
      if (!g || (g.phase !== 'lobby' && g.phase !== 'over')) return;
      const me = g.clients.get(ws);
      const bots = g.seats.filter((p) => p.isBot);
      g.seats = [...g.clients.values()].filter((p) => g.seats.includes(p) && !p.left).slice(0, 2 - bots.length);
      for (const p of g.clients.values()) if (!g.seats.includes(p) && g.seats.length + bots.length < 2) g.seats.push(p);
      g.seats.push(...bots);
      if (!g.seats.includes(me)) { send(ws, { type: 'bs-error', message: 'Two people are already playing — you can watch.' }); return; }
      if (g.seats.length < 2) { send(ws, { type: 'bs-error', message: 'You need 2 players — invite someone!' }); return; }
      for (const p of g.seats) { p.ships = bsPlaceFleet(); p.shotsAt = []; p.ready = !!p.isBot; p.left = false; }
      g.phase = 'setup';
      g.last = null; g.winner = null; g.turn = null; g.wasBattle = false;
      bsSendState(g);
      return;
    }

    if ((msg.type === 'bs-add-bot' || msg.type === 'bs-remove-bot') && ws.bsRoom) {
      if (isWsMsgRateLimited(ws)) return;
      const g = rooms.get(ws.bsRoom) && rooms.get(ws.bsRoom).bs;
      if (!g || (g.phase !== 'lobby' && g.phase !== 'over')) return;
      if (msg.type === 'bs-remove-bot') g.seats = g.seats.filter((p) => !p.isBot);
      else if (!g.seats.some((p) => p.isBot)) {
        if (g.seats.length >= 2) { send(ws, { type: 'bs-error', message: 'Two people are already playing — no room for the bot.' }); return; }
        g.seats.push({ id: crypto.randomUUID(), name: '🤖 Valk Bot', isBot: true, wins: 0, ready: false, ships: [], shotsAt: [], accountId: null });
      }
      bsSendState(g);
      return;
    }

    if (msg.type === 'bs-shuffle' && ws.bsRoom) {
      if (isWsMsgRateLimited(ws)) return;
      const g = rooms.get(ws.bsRoom) && rooms.get(ws.bsRoom).bs;
      const me = g && g.clients.get(ws);
      if (!g || g.phase !== 'setup' || !g.seats.includes(me) || me.ready) return;
      me.ships = bsPlaceFleet();
      bsSendState(g);
      return;
    }

    if (msg.type === 'bs-ready' && ws.bsRoom) {
      const code = ws.bsRoom;
      const g = rooms.get(code) && rooms.get(code).bs;
      const me = g && g.clients.get(ws);
      if (!g || g.phase !== 'setup' || !g.seats.includes(me)) return;
      me.ready = true;
      if (g.seats.every((p) => p.ready)) {
        g.phase = 'battle';
        g.wasBattle = true;
        bsSetTurn(code, g, g.seats[crypto.randomInt(2)].id);
      }
      bsSendState(g);
      bsMaybeBot(code, g);
      return;
    }

    if (msg.type === 'bs-fire' && ws.bsRoom) {
      const code = ws.bsRoom;
      const g = rooms.get(code) && rooms.get(code).bs;
      const me = g && g.clients.get(ws);
      if (!g || !me || g.phase !== 'battle' || g.turn !== me.id) return;
      const r = Number(msg.r); const c = Number(msg.c);
      if (!Number.isInteger(r) || !Number.isInteger(c) || r < 0 || r >= BS_SIZE || c < 0 || c >= BS_SIZE) return;
      if (!bsFire(code, g, me, r, c)) return;
      bsSendState(g);
      bsMaybeBot(code, g);
      return;
    }

    if (msg.type === 'bs-leaderboard' && ws.bsRoom) {
      if (isWsMsgRateLimited(ws)) return;
      send(ws, { type: 'bs-leaderboard-result', scores: db.getLeaderboard(ws.bsRoom, 'battleship', 10) });
      return;
    }

    if (msg.type === 'bs-leave') { leaveBs(ws); return; }

    if (msg.type === 'ck-join') {
      if (isWsMsgRateLimited(ws)) return;
      const code = String(msg.code || '').toUpperCase().trim();
      const name = String(msg.name || 'Player').slice(0, 30).trim() || 'Player';
      if (!code) return;
      if (db.isBannedFromRoom(code, ws.accountId || null, name)) { send(ws, { type: 'ck-join-error', message: "You've been banned from this room" }); return; }
      if (ws.ckRoom === code) return;
      if (ws.ckRoom) leaveCk(ws);
      const room = getOrCreateRoom(code);
      if (!room.ck) room.ck = { clients: new Map(), seats: [], phase: 'lobby', board: ckNewBoard(), turn: null, mustFrom: null, turnEndsAt: 0, turnTimer: null, last: null, winner: null, quiet: 0 };
      const g = room.ck;
      if (g.clients.size >= MAX_GAME_PLAYERS) { send(ws, { type: 'ck-full' }); return; }
      const me = { id: crypto.randomUUID(), name, color: null, wins: 0, accountId: ws.scoreAccountId || null };
      ws.ckRoom = code;
      g.clients.set(ws, me);
      if (g.phase !== 'playing' && g.seats.length < 2) g.seats.push(me);
      send(ws, { type: 'ck-init', id: me.id });
      broadcastCk(code, ckState(g));
      setRoomActivity(code, name, 'ck');
      return;
    }

    if ((msg.type === 'ck-add-bot' || msg.type === 'ck-remove-bot') && ws.ckRoom) {
      if (isWsMsgRateLimited(ws)) return;
      const code = ws.ckRoom;
      const g = rooms.get(code) && rooms.get(code).ck;
      if (!g || g.phase === 'playing') return;
      if (msg.type === 'ck-remove-bot') g.seats = g.seats.filter((p) => !p.isBot);
      else if (!g.seats.some((p) => p.isBot)) {
        if (g.seats.length >= 2) { send(ws, { type: 'ck-error', message: 'Two people are already playing — no room for the bot.' }); return; }
        g.seats.push({ id: crypto.randomUUID(), name: '🤖 Valk Bot', isBot: true, color: null, wins: 0, accountId: null });
      }
      broadcastCk(code, ckState(g));
      return;
    }

    if (msg.type === 'ck-start' && ws.ckRoom) {
      if (isWsMsgRateLimited(ws)) return;
      const code = ws.ckRoom;
      const g = rooms.get(code) && rooms.get(code).ck;
      if (!g || g.phase === 'playing') return;
      const me = g.clients.get(ws);
      const bots = g.seats.filter((p) => p.isBot);
      g.seats = [...g.clients.values()].filter((p) => g.seats.includes(p) && !p.left).slice(0, 2 - bots.length);
      for (const p of g.clients.values()) if (!g.seats.includes(p) && g.seats.length + bots.length < 2) g.seats.push(p);
      g.seats.push(...bots);
      if (!g.seats.includes(me)) { send(ws, { type: 'ck-error', message: 'Two people are already playing — you can watch.' }); return; }
      if (g.seats.length < 2) { send(ws, { type: 'ck-error', message: 'You need 2 players — invite someone or play Valk Bot!' }); return; }
      // swap colours each game so both get to go first
      const red = g.lastRed && g.seats.find((p) => p.id !== g.lastRed) ? g.seats.find((p) => p.id !== g.lastRed) : g.seats[crypto.randomInt(2)];
      for (const p of g.seats) { p.color = p === red ? 'r' : 'b'; p.left = false; }
      g.lastRed = red.id;
      g.board = ckNewBoard();
      g.last = null; g.winner = null; g.mustFrom = null; g.quiet = 0;
      g.phase = 'playing';
      ckSetTurn(code, g, 'r');
      broadcastCk(code, ckState(g));
      ckMaybeBot(code, g);
      return;
    }

    if (msg.type === 'ck-move' && ws.ckRoom) {
      const code = ws.ckRoom;
      const g = rooms.get(code) && rooms.get(code).ck;
      const me = g && g.clients.get(ws);
      if (!g || !me || g.phase !== 'playing' || me.color !== g.turn) return;
      const from = [Math.floor(+(msg.from || [])[0]), Math.floor(+(msg.from || [])[1])];
      const to = [Math.floor(+(msg.to || [])[0]), Math.floor(+(msg.to || [])[1])];
      if (!ckIn(from[0], from[1]) || !ckIn(to[0], to[1])) return;
      if (!ckStep(code, g, me.color, { from, to })) { send(ws, { type: 'ck-error', message: "That move isn't allowed — remember, if you can jump, you must!" }); return; }
      broadcastCk(code, ckState(g));
      ckMaybeBot(code, g);
      return;
    }

    if (msg.type === 'ck-leaderboard' && ws.ckRoom) {
      if (isWsMsgRateLimited(ws)) return;
      send(ws, { type: 'ck-leaderboard-result', scores: db.getLeaderboard(ws.ckRoom, 'checkers', 10) });
      return;
    }

    if (msg.type === 'ck-leave') { leaveCk(ws); return; }

    if (msg.type === 'mc-join') {
      if (isWsMsgRateLimited(ws)) return;
      const code = String(msg.code || '').toUpperCase().trim();
      const name = String(msg.name || 'Player').slice(0, 30).trim() || 'Player';
      if (!code) return;
      if (db.isBannedFromRoom(code, ws.accountId || null, name)) { send(ws, { type: 'mc-join-error', message: "You've been banned from this room" }); return; }
      if (ws.mcRoom === code) return;
      if (ws.mcRoom) leaveMc(ws);
      const room = getOrCreateRoom(code);
      if (!room.mc) room.mc = { clients: new Map(), seats: [], phase: 'lobby', board: mcNewBoard(), turn: null, turnEndsAt: 0, turnTimer: null, last: null, winner: null, n: 0 };
      const g = room.mc;
      if (g.clients.size >= MAX_GAME_PLAYERS) { send(ws, { type: 'mc-full' }); return; }
      const me = { id: crypto.randomUUID(), name, side: null, wins: 0, accountId: ws.scoreAccountId || null };
      ws.mcRoom = code;
      g.clients.set(ws, me);
      if (g.phase !== 'playing' && g.seats.length < 2) g.seats.push(me);
      send(ws, { type: 'mc-init', id: me.id });
      broadcastMc(code, mcState(g));
      setRoomActivity(code, name, 'mc');
      return;
    }

    if ((msg.type === 'mc-add-bot' || msg.type === 'mc-remove-bot') && ws.mcRoom) {
      if (isWsMsgRateLimited(ws)) return;
      const code = ws.mcRoom;
      const g = rooms.get(code) && rooms.get(code).mc;
      if (!g || g.phase === 'playing') return;
      if (msg.type === 'mc-remove-bot') g.seats = g.seats.filter((p) => !p.isBot);
      else if (!g.seats.some((p) => p.isBot)) {
        if (g.seats.length >= 2) { send(ws, { type: 'mc-error', message: 'Two people are already playing — no room for the bot.' }); return; }
        g.seats.push({ id: crypto.randomUUID(), name: '🤖 Valk Bot', isBot: true, side: null, wins: 0, accountId: null });
      }
      broadcastMc(code, mcState(g));
      return;
    }

    if (msg.type === 'mc-start' && ws.mcRoom) {
      if (isWsMsgRateLimited(ws)) return;
      const code = ws.mcRoom;
      const g = rooms.get(code) && rooms.get(code).mc;
      if (!g || g.phase === 'playing') return;
      const me = g.clients.get(ws);
      const bots = g.seats.filter((p) => p.isBot);
      g.seats = [...g.clients.values()].filter((p) => g.seats.includes(p) && !p.left).slice(0, 2 - bots.length);
      for (const p of g.clients.values()) if (!g.seats.includes(p) && g.seats.length + bots.length < 2) g.seats.push(p);
      g.seats.push(...bots);
      if (!g.seats.includes(me)) { send(ws, { type: 'mc-error', message: 'Two people are already playing — you can watch.' }); return; }
      if (g.seats.length < 2) { send(ws, { type: 'mc-error', message: 'You need 2 players — invite someone or play Valk Bot!' }); return; }
      const first = g.lastFirst && g.seats.find((p) => p.id !== g.lastFirst) ? g.seats.find((p) => p.id !== g.lastFirst) : g.seats[crypto.randomInt(2)];
      for (const p of g.seats) { p.side = p === first ? 0 : 1; p.left = false; }
      g.lastFirst = first.id;
      g.board = mcNewBoard();
      g.last = null; g.winner = null; g.n = 0;
      g.phase = 'playing';
      mcSetTurn(code, g, 0);
      broadcastMc(code, mcState(g));
      mcMaybeBot(code, g);
      return;
    }

    if (msg.type === 'mc-move' && ws.mcRoom) {
      const code = ws.mcRoom;
      const g = rooms.get(code) && rooms.get(code).mc;
      const me = g && g.clients.get(ws);
      if (!g || !me || g.phase !== 'playing' || me.side !== g.turn) return;
      const pit = Math.floor(+msg.pit);
      if (!Number.isInteger(pit) || !mcPlay(code, g, me.side, pit)) return;
      broadcastMc(code, mcState(g));
      mcMaybeBot(code, g);
      return;
    }

    if (msg.type === 'mc-leaderboard' && ws.mcRoom) {
      if (isWsMsgRateLimited(ws)) return;
      send(ws, { type: 'mc-leaderboard-result', scores: db.getLeaderboard(ws.mcRoom, 'mancala', 10) });
      return;
    }

    if (msg.type === 'mc-leave') { leaveMc(ws); return; }

    if (msg.type === 'sb-join') {
      if (isWsMsgRateLimited(ws)) return;
      const code = String(msg.code || '').toUpperCase().trim();
      const name = String(msg.name || 'Player').slice(0, 30).trim() || 'Player';
      if (!code) return;
      if (db.isBannedFromRoom(code, ws.accountId || null, name)) { send(ws, { type: 'sb-join-error', message: "You've been banned from this room" }); return; }
      if (ws.sbRoom === code) return;
      if (ws.sbRoom) leaveSb(ws);
      const room = getOrCreateRoom(code);
      if (!room.sb) room.sb = { clients: new Map(), seats: [], phase: 'lobby', round: 0, roundEndsAt: 0, roundTimer: null, picks: new Map(), last: null, winner: null };
      const g = room.sb;
      if (g.clients.size >= MAX_GAME_PLAYERS) { send(ws, { type: 'sb-full' }); return; }
      const me = { id: crypto.randomUUID(), name, hits: 0, wins: 0, accountId: ws.scoreAccountId || null };
      ws.sbRoom = code;
      g.clients.set(ws, me);
      if (g.phase !== 'playing' && g.seats.length < 2) g.seats.push(me);
      send(ws, { type: 'sb-init', id: me.id });
      broadcastSb(code, sbState(g));
      setRoomActivity(code, name, 'sb');
      return;
    }

    if ((msg.type === 'sb-add-bot' || msg.type === 'sb-remove-bot') && ws.sbRoom) {
      if (isWsMsgRateLimited(ws)) return;
      const code = ws.sbRoom;
      const g = rooms.get(code) && rooms.get(code).sb;
      if (!g || g.phase === 'playing') return;
      if (msg.type === 'sb-remove-bot') g.seats = g.seats.filter((p) => !p.isBot);
      else if (!g.seats.some((p) => p.isBot)) {
        if (g.seats.length >= 2) { send(ws, { type: 'sb-error', message: 'Two people are already playing — no room for the bot.' }); return; }
        g.seats.push({ id: crypto.randomUUID(), name: '🤖 Valk Bot', isBot: true, hits: 0, wins: 0, accountId: null });
      }
      broadcastSb(code, sbState(g));
      return;
    }

    if (msg.type === 'sb-start' && ws.sbRoom) {
      if (isWsMsgRateLimited(ws)) return;
      const code = ws.sbRoom;
      const g = rooms.get(code) && rooms.get(code).sb;
      if (!g || g.phase === 'playing') return;
      const me = g.clients.get(ws);
      const bots = g.seats.filter((p) => p.isBot);
      g.seats = [...g.clients.values()].filter((p) => g.seats.includes(p) && !p.left).slice(0, 2 - bots.length);
      for (const p of g.clients.values()) if (!g.seats.includes(p) && g.seats.length + bots.length < 2) g.seats.push(p);
      g.seats.push(...bots);
      if (!g.seats.includes(me)) { send(ws, { type: 'sb-error', message: 'Two people are already playing — you can watch.' }); return; }
      if (g.seats.length < 2) { send(ws, { type: 'sb-error', message: 'You need 2 players — invite someone or play Valk Bot!' }); return; }
      for (const p of g.seats) { p.hits = 0; p.left = false; p.history = []; }
      g.round = 0; g.last = null; g.winner = null;
      g.phase = 'playing';
      sbStartRound(code, g);
      broadcastSb(code, sbState(g));
      return;
    }

    if (msg.type === 'sb-pick' && ws.sbRoom) {
      const code = ws.sbRoom;
      const g = rooms.get(code) && rooms.get(code).sb;
      const me = g && g.clients.get(ws);
      if (!g || !me || g.phase !== 'playing' || !g.seats.includes(me) || g.picks.has(me.id)) return;
      if (msg.round !== undefined && msg.round !== g.round) return;
      const t = Math.floor(+msg.throw); const st = Math.floor(+msg.stand);
      if (![0, 1, 2].includes(t) || ![0, 1, 2].includes(st)) return;
      g.picks.set(me.id, { throw: t, stand: st });
      if (!sbMaybeResolve(code, g)) broadcastSb(code, sbState(g));
      return;
    }

    if (msg.type === 'sb-leaderboard' && ws.sbRoom) {
      if (isWsMsgRateLimited(ws)) return;
      send(ws, { type: 'sb-leaderboard-result', scores: db.getLeaderboard(ws.sbRoom, 'snowball', 10) });
      return;
    }

    if (msg.type === 'sb-leave') { leaveSb(ws); return; }


    // 📅 Valk Daily: results go on a per-room board for today (more right answers first, then
    // faster). score = right * 10000 + (9999 − seconds).
    if ((msg.type === 'daily-submit' || msg.type === 'daily-board') && typeof msg.code === 'string') {
      if (isWsMsgRateLimited(ws)) return;
      const code = String(msg.code || '').toUpperCase().trim().slice(0, 12);
      const date = dailyToday();
      if (!code) return;
      if (msg.type === 'daily-submit') {
        const name = String(msg.name || 'Player').slice(0, 30).trim() || 'Player';
        if (db.isBannedFromRoom(code, ws.accountId || null, name)) return;
        if (msg.date !== date) { send(ws, { type: 'daily-error', message: 'That was a different day’s Daily.' }); return; }
        const right = Math.floor(+msg.right);
        const secs = Math.floor(+msg.secs);
        if (!(right >= 0 && right <= 3) || !(secs >= 1 && secs <= 9999)) return;
        const acct = typeof msg.accountToken === 'string' && msg.accountToken ? db.getSessionAccount(msg.accountToken) : null;
        db.bumpLeaderboard(code, `daily-${date}`, name, right * 10000 + (9999 - secs), acct ? acct.id : (ws.accountId || null));
      }
      const rows = db.getLeaderboard(code, `daily-${date}`, 10).map((r) => ({ name: r.name, right: Math.floor(r.score / 10000), secs: 9999 - (r.score % 10000) }));
      send(ws, { type: 'daily-board', date, rows });
      return;
    }

    if (msg.type === 'wh-join') {
      if (isWsMsgRateLimited(ws)) return;
      const code = String(msg.code || '').toUpperCase().trim();
      const name = String(msg.name || 'Player').slice(0, 30).trim() || 'Player';
      if (!code) return;
      if (db.isBannedFromRoom(code, ws.accountId || null, name)) { send(ws, { type: 'wh-join-error', message: "You've been banned from this room" }); return; }
      if (ws.whRoom === code) return;
      if (ws.whRoom) leaveWh(ws);
      const room = getOrCreateRoom(code);
      if (!room.wh) room.wh = { players: new Map(), phase: 'lobby', grid: null, allWords: new Set(), endsAt: 0, endTimer: null, goTimer: null };
      const g = room.wh;
      if (g.players.size >= MAX_GAME_PLAYERS) { send(ws, { type: 'wh-full' }); return; }
      const me = { id: crypto.randomUUID(), name, words: new Set(), inRound: false };
      ws.whRoom = code;
      g.players.set(ws, me);
      send(ws, { type: 'wh-init', id: me.id, phase: g.phase, grid: g.phase === 'playing' ? g.grid : null, endsAt: g.endsAt, ready: WH_WORDS.size > 0 });
      broadcastWh(code, { type: 'wh-players', players: whPlayers(g) });
      setRoomActivity(code, name, 'wh');
      return;
    }

    if (msg.type === 'wh-start' && ws.whRoom) {
      if (isWsMsgRateLimited(ws)) return;
      const code = ws.whRoom;
      const g = rooms.get(code) && rooms.get(code).wh;
      if (!g || g.phase === 'playing' || g.phase === 'countdown' || !WH_WORDS.size) return;
      const { grid, words } = whNewGrid();
      g.grid = grid; g.allWords = words; g.phase = 'countdown';
      for (const p of g.players.values()) { p.words = new Set(); p.inRound = true; }
      broadcastWh(code, { type: 'wh-countdown', by: g.players.get(ws).name, ms: WH_COUNTDOWN_MS });
      g.goTimer = setTimeout(() => {
        if (g.phase !== 'countdown') return;
        g.phase = 'playing';
        g.endsAt = Date.now() + WH_ROUND_MS;
        broadcastWh(code, { type: 'wh-go', grid: g.grid, endsAt: g.endsAt, total: g.allWords.size });
        g.endTimer = setTimeout(() => whEnd(code), WH_ROUND_MS + 300);
      }, WH_COUNTDOWN_MS);
      return;
    }

    if (msg.type === 'wh-word' && ws.whRoom) {
      const code = ws.whRoom;
      const g = rooms.get(code) && rooms.get(code).wh;
      const me = g && g.players.get(ws);
      if (!g || !me || g.phase !== 'playing') return;
      if (!me.inRound) { me.inRound = true; } // joined mid-round: still welcome
      const word = String(msg.word || '').toLowerCase().replace(/[^a-z]/g, '').slice(0, 16);
      let result;
      if (word.length < 3) result = 'short';
      else if (!whPathOk(g.grid, word, msg.path)) result = 'path';
      else if (me.words.has(word)) result = 'again';
      else if (!WH_WORDS.has(word)) result = 'unknown';
      else { me.words.add(word); result = 'ok'; }
      send(ws, { type: 'wh-word-result', word, result, pts: result === 'ok' ? whScore(word) : 0 });
      if (result === 'ok') broadcastWh(code, { type: 'wh-players', players: whPlayers(g) });
      return;
    }

    if (msg.type === 'wh-leaderboard' && ws.whRoom) {
      if (isWsMsgRateLimited(ws)) return;
      send(ws, { type: 'wh-leaderboard-result', scores: db.getLeaderboard(ws.whRoom, 'wordhunt', 10) });
      return;
    }

    if (msg.type === 'wh-leave') { leaveWh(ws); return; }

    if (msg.type === 'tr-join') {
      if (isWsMsgRateLimited(ws)) return;
      const code = String(msg.code || '').toUpperCase().trim();
      const name = String(msg.name || 'Player').slice(0, 30).trim() || 'Player';
      if (!code) return;
      if (db.isBannedFromRoom(code, ws.accountId || null, name)) {
        send(ws, { type: 'tr-join-error', message: "You've been banned from this room" });
        return;
      }
      if (ws.trRoom === code) return;
      if (ws.trRoom) leaveTr(ws);
      const room = getOrCreateRoom(code);
      if (!room.tr) room.tr = { players: new Map(), state: 'idle', text: '', startAt: 0, finishers: 0, endTimer: null };
      const tr = room.tr;
      if (tr.players.size >= MAX_GAME_PLAYERS) {
        send(ws, { type: 'tr-full' });
        return;
      }
      const id = crypto.randomUUID();
      ws.trRoom = code;
      ws.trId = id;
      tr.players.set(ws, { id, name, chars: 0, wpm: 0, place: null, racing: false });
      send(ws, { type: 'tr-init', id, players: trPlayers(tr), state: tr.state, text: tr.state === 'idle' ? null : tr.text, startAt: tr.startAt, now: Date.now() });
      broadcastTr(code, { type: 'tr-player-joined', id, name }, ws);
      setRoomActivity(code, name, 'tr');
      return;
    }

    if (msg.type === 'tr-start' && ws.trRoom) {
      if (isWsMsgRateLimited(ws)) return;
      const room = rooms.get(ws.trRoom);
      const tr = room && room.tr;
      if (!tr || tr.state !== 'idle') return;
      let text = TR_PASSAGES[crypto.randomInt(TR_PASSAGES.length)];
      if (text === tr.text && TR_PASSAGES.length > 1) text = TR_PASSAGES[(TR_PASSAGES.indexOf(text) + 1) % TR_PASSAGES.length];
      tr.text = text;
      tr.state = 'racing';
      tr.startAt = Date.now() + TR_COUNTDOWN_MS;
      tr.finishers = 0;
      for (const p of tr.players.values()) { p.chars = 0; p.wpm = 0; p.place = null; p.racing = true; }
      const code = ws.trRoom;
      clearTimeout(tr.endTimer);
      tr.endTimer = setTimeout(() => endTrRace(code), TR_COUNTDOWN_MS + TR_RACE_MAX_MS);
      broadcastTr(code, { type: 'tr-race-start', text, startAt: tr.startAt, now: Date.now(), players: trPlayers(tr), by: tr.players.get(ws).name });
      return;
    }

    if (msg.type === 'tr-progress' && ws.trRoom) {
      const room = rooms.get(ws.trRoom);
      const tr = room && room.tr;
      const me = tr && tr.players.get(ws);
      if (!tr || tr.state !== 'racing' || !me || !me.racing || me.place) return;
      const now = Date.now();
      if (now < tr.startAt) return;
      let chars = Math.floor(Number(msg.chars));
      // Throttle progress spam — but never drop the update that finishes the race (it can easily
      // land right after the previous one).
      if (now - (ws.trLastProgress || 0) < 80 && chars < tr.text.length) return;
      ws.trLastProgress = now;
      const elapsed = now - tr.startAt;
      if (!Number.isFinite(chars) || chars < me.chars) return;
      chars = Math.min(chars, tr.text.length, Math.floor((elapsed / 1000) * TR_MAX_CPS) + 3);
      me.chars = chars;
      me.wpm = trWpm(chars, elapsed);
      if (chars >= tr.text.length) {
        tr.finishers += 1;
        me.place = tr.finishers;
        me.wpm = trWpm(tr.text.length, elapsed);
        db.bumpLeaderboard(ws.trRoom, 'typerace', me.name, me.wpm, ws.scoreAccountId);
        broadcastTr(ws.trRoom, { type: 'tr-finished', id: me.id, name: me.name, place: me.place, wpm: me.wpm, ms: elapsed });
        if (![...tr.players.values()].some((p) => p.racing && !p.place)) endTrRace(ws.trRoom);
      } else {
        broadcastTr(ws.trRoom, { type: 'tr-progress', id: me.id, chars: me.chars, wpm: me.wpm });
      }
      return;
    }

    if (msg.type === 'tr-leaderboard' && ws.trRoom) {
      if (isWsMsgRateLimited(ws)) return;
      send(ws, { type: 'tr-leaderboard-result', scores: db.getLeaderboard(ws.trRoom, 'typerace', 10) });
      return;
    }

    if (msg.type === 'tr-leave') {
      leaveTr(ws);
      return;
    }

    if (msg.type === 'wg-join') {
      if (isWsMsgRateLimited(ws)) return; // see bc-join's comment on this same guard
      const code = String(msg.code || '').toUpperCase().trim();
      const name = String(msg.name || 'Player').slice(0, 30).trim() || 'Player';
      if (!code) return;
      if (db.isBannedFromRoom(code, ws.accountId || null, name)) {
        send(ws, { type: 'wg-join-error', message: "You've been banned from this room" });
        return;
      }
      if (ws.wgRoom === code) return; // see bc-join's comment on this same guard
      if (ws.wgRoom) leaveWg(ws);
      const room = getOrCreateRoom(code);
      if (!room.wg) room.wg = { players: new Map(), word: null, roundActive: false };
      const wg = room.wg;
      if (wg.players.size >= MAX_GAME_PLAYERS) {
        send(ws, { type: 'wg-full' });
        return;
      }
      const id = crypto.randomUUID();
      ws.wgRoom = code;
      ws.wgId = id;
      wg.players.set(ws, { id, name, guessCount: 0, done: false, solved: false });
      send(ws, {
        type: 'wg-init',
        id,
        players: wgProgress(wg),
        roundActive: wg.roundActive,
        maxGuesses: WG_MAX_GUESSES,
      });
      broadcastWg(code, { type: 'wg-player-joined', id, name, guessCount: 0, done: false, solved: false }, ws);
      setRoomActivity(code, name, 'wg');
      return;
    }

    if (msg.type === 'wg-start' && ws.wgRoom) {
      const room = rooms.get(ws.wgRoom);
      const wg = room && room.wg;
      if (!wg || wg.roundActive) return;
      wg.word = WG_WORDS[Math.floor(Math.random() * WG_WORDS.length)];
      wg.roundActive = true;
      for (const p of wg.players.values()) {
        p.guessCount = 0;
        p.done = false;
        p.solved = false;
      }
      broadcastWg(ws.wgRoom, { type: 'wg-round-start', maxGuesses: WG_MAX_GUESSES });
      return;
    }

    if (msg.type === 'wg-guess' && ws.wgRoom) {
      const room = rooms.get(ws.wgRoom);
      const wg = room && room.wg;
      if (!wg || !wg.roundActive) return;
      const me = wg.players.get(ws);
      if (!me || me.done) return;
      const guess = String(msg.guess || '').toLowerCase().trim();
      if (!/^[a-z]{5}$/.test(guess)) return;
      if (!WG_WORDS_SET.has(guess)) {
        send(ws, { type: 'wg-invalid-word', guess });
        return;
      }
      const feedback = computeWgFeedback(guess, wg.word);
      me.guessCount += 1;
      me.solved = guess === wg.word;
      me.done = me.solved || me.guessCount >= WG_MAX_GUESSES;
      if (me.solved) {
        const score = WG_SCORE_BY_GUESSES[me.guessCount];
        db.bumpLeaderboard(ws.wgRoom, 'wordguess', me.name, score, ws.scoreAccountId);
      }
      send(ws, {
        type: 'wg-guess-result',
        guess,
        feedback,
        guessCount: me.guessCount,
        solved: me.solved,
        done: me.done,
        guessesLeft: WG_MAX_GUESSES - me.guessCount,
        word: me.done ? wg.word : undefined,
      });
      broadcastWg(ws.wgRoom, {
        type: 'wg-player-progress',
        id: me.id,
        name: me.name,
        guessCount: me.guessCount,
        done: me.done,
        solved: me.solved,
      });
      if (me.done) {
        broadcastWg(ws.wgRoom, { type: 'wg-player-finished', id: me.id, name: me.name, solved: me.solved, guessCount: me.guessCount });
      }
      if ([...wg.players.values()].every((p) => p.done)) {
        wg.roundActive = false;
        broadcastWg(ws.wgRoom, { type: 'wg-round-end', word: wg.word });
      }
      return;
    }

    if (msg.type === 'wg-leaderboard' && ws.wgRoom) {
      // Same missing-flood-gate fix as tv-leaderboard/hm-leaderboard above.
      if (isWsMsgRateLimited(ws)) return;
      send(ws, { type: 'wg-leaderboard-result', scores: db.getLeaderboard(ws.wgRoom, 'wordguess', 10) });
      return;
    }

    if (msg.type === 'wg-leave') {
      leaveWg(ws);
      return;
    }

    if (msg.type === 'ch-join') {
      if (isWsMsgRateLimited(ws)) return; // see bc-join's comment on this same guard
      const code = String(msg.code || '').toUpperCase().trim();
      const name = String(msg.name || 'Player').slice(0, 30).trim() || 'Player';
      if (!code) return;
      if (db.isBannedFromRoom(code, ws.accountId || null, name)) {
        send(ws, { type: 'ch-join-error', message: "You've been banned from this room" });
        return;
      }
      // Same fix as fg-join's — see its comment for the full exploit this closes. Here a repeat
      // join corrupted the game rather than granting a guaranteed win: whiteId/blackId are IDs,
      // not connections, and a second ch-join generates a fresh id and overwrites this ws's single
      // Map entry with it — so the FIRST id (still sitting in whiteId or blackId) permanently
      // points to an entry that no longer exists, soft-locking that color forever (ch-move checks
      // ch.players.get(ws), which only ever reflects the *latest* entry) and, once both colors are
      // "claimed" this way, locking out any real second player too.
      if (ws.chRoom === code) return;
      if (ws.chRoom) leaveCh(ws);
      const room = getOrCreateRoom(code);
      if (!room.ch) {
        room.ch = { players: new Map(), board: chessInitialBoard(), turn: 'white', winner: null, whiteId: null, blackId: null };
      }
      const ch = room.ch;
      if (ch.players.size >= MAX_GAME_PLAYERS) {
        send(ws, { type: 'ch-full' });
        return;
      }
      const id = crypto.randomUUID();
      ws.chRoom = code;
      ws.chId = id;
      let color = null;
      if (!ch.whiteId) { color = 'white'; ch.whiteId = id; }
      else if (!ch.blackId) { color = 'black'; ch.blackId = id; }
      ch.players.set(ws, { id, name, color, wins: 0 });
      send(ws, { type: 'ch-init', id, state: chPublicState(ch) });
      broadcastCh(code, { type: 'ch-player-joined', id, name, color }, ws);
      setRoomActivity(code, name, 'ch');
      return;
    }

    if (msg.type === 'ch-claim-seat' && ws.chRoom) {
      const room = rooms.get(ws.chRoom);
      const ch = room && room.ch;
      const me = ch && ch.players.get(ws);
      if (!ch || !me || me.color) return;
      if (!ch.whiteId) { ch.whiteId = me.id; me.color = 'white'; }
      else if (!ch.blackId) { ch.blackId = me.id; me.color = 'black'; }
      else return;
      broadcastCh(ws.chRoom, { type: 'ch-state', state: chPublicState(ch) });
      return;
    }

    if (msg.type === 'ch-move' && ws.chRoom) {
      // Found by a minigame-authority audit: an illegal move returns early without flipping
      // ch.turn, so a seated player could resubmit ch-move unboundedly during their own turn —
      // unlike almost every other state-mutating handler in this file, this one had no flood gate.
      // Each attempt runs chessIsLegalMove (a board clone + a full check-safety scan of all 64
      // squares), non-trivial synchronous work on the single-threaded event loop shared by every
      // room on the server, not just the attacker's own game.
      if (isWsMsgRateLimited(ws)) return;
      const room = rooms.get(ws.chRoom);
      const ch = room && room.ch;
      if (!ch || ch.winner) return;
      const me = ch.players.get(ws);
      if (!me || !me.color || me.color !== ch.turn) return;
      const from = { row: Math.floor(+msg.from?.row), col: Math.floor(+msg.from?.col) };
      const to = { row: Math.floor(+msg.to?.row), col: Math.floor(+msg.to?.col) };
      if (!chessInBounds(from.row, from.col) || !chessInBounds(to.row, to.col)) return;
      if (!chessIsLegalMove(ch.board, from, to, me.color)) return;
      chApplyMove(ws.chRoom, ch, me.color, from, to, ws);
      broadcastCh(ws.chRoom, { type: 'ch-state', state: chPublicState(ch), lastMove: { from, to } });
      chMaybeBot(ws.chRoom, ch);
      return;
    }

    if (msg.type === 'ch-rematch' && ws.chRoom) {
      const room = rooms.get(ws.chRoom);
      const ch = room && room.ch;
      if (!ch || !ch.winner) return;
      ch.board = chessInitialBoard();
      ch.winner = null;
      ch.turn = 'white';
      const oldWhite = ch.whiteId, oldBlack = ch.blackId; // swap seats so the loser doesn't always play the same color
      ch.whiteId = oldBlack;
      ch.blackId = oldWhite;
      for (const p of ch.players.values()) {
        if (p.id === ch.whiteId) p.color = 'white';
        else if (p.id === ch.blackId) p.color = 'black';
      }
      if (ch.bot) ch.bot.color = ch.bot.id === ch.whiteId ? 'white' : 'black';
      broadcastCh(ws.chRoom, { type: 'ch-state', state: chPublicState(ch) });
      chMaybeBot(ws.chRoom, ch);
      return;
    }

    if ((msg.type === 'ch-add-bot' || msg.type === 'ch-remove-bot') && ws.chRoom) {
      if (isWsMsgRateLimited(ws)) return;
      const room = rooms.get(ws.chRoom);
      const ch = room && room.ch;
      const me = ch && ch.players.get(ws);
      if (!ch || !me || !me.color) return;
      const fresh = ch.board.every((p, i) => {
        const init = chessInitialBoard()[i];
        return (!p && !init) || (p && init && p.type === init.type && p.color === init.color);
      });
      if (msg.type === 'ch-remove-bot') {
        if (!ch.bot || (!fresh && !ch.winner)) return;
        if (ch.whiteId === ch.bot.id) ch.whiteId = null;
        if (ch.blackId === ch.bot.id) ch.blackId = null;
        ch.bot = null;
      } else {
        if (ch.bot || (ch.whiteId && ch.blackId)) return;
        const id = crypto.randomUUID();
        const color = !ch.whiteId ? 'white' : 'black';
        if (color === 'white') ch.whiteId = id; else ch.blackId = id;
        ch.bot = { id, name: '🤖 Valk Bot', color, wins: 0 };
      }
      broadcastCh(ws.chRoom, { type: 'ch-state', state: chPublicState(ch) });
      chMaybeBot(ws.chRoom, ch);
      return;
    }

    if (msg.type === 'ch-leaderboard' && ws.chRoom) {
      // Same missing-flood-gate fix as tv-leaderboard above.
      if (isWsMsgRateLimited(ws)) return;
      send(ws, { type: 'ch-leaderboard-result', scores: db.getLeaderboard(ws.chRoom, 'chess', 10) });
      return;
    }

    if (msg.type === 'ch-leave') {
      leaveCh(ws);
      return;
    }

    if (msg.type === 'tt-join') {
      if (isWsMsgRateLimited(ws)) return; // see bc-join's comment on this same guard
      const code = String(msg.code || '').toUpperCase().trim();
      const name = String(msg.name || 'Player').slice(0, 30).trim() || 'Player';
      if (!code) return;
      if (db.isBannedFromRoom(code, ws.accountId || null, name)) {
        send(ws, { type: 'tt-join-error', message: "You've been banned from this room" });
        return;
      }
      // Same fix as ch-join's just above (and fg-join's, which this whole class was originally
      // found in) — a repeat join here permanently soft-locks whichever symbol it "claims" a
      // second time, since xId/oId are stable ids but this ws's single Map entry only ever holds
      // the latest one.
      if (ws.ttRoom === code) return;
      if (ws.ttRoom) leaveTt(ws);
      const room = getOrCreateRoom(code);
      if (!room.tt) {
        room.tt = { players: new Map(), mode: 'tictactoe', board: new Array(9).fill(null), turn: 'X', winner: null, winCells: null, xId: null, oId: null };
      }
      const tt = room.tt;
      if (tt.players.size >= MAX_GAME_PLAYERS) {
        send(ws, { type: 'tt-full' });
        return;
      }
      const id = crypto.randomUUID();
      ws.ttRoom = code;
      ws.ttId = id;
      let symbol = null;
      if (!tt.xId) { symbol = 'X'; tt.xId = id; }
      else if (!tt.oId) { symbol = 'O'; tt.oId = id; }
      tt.players.set(ws, { id, name, symbol, wins: 0 });
      send(ws, { type: 'tt-init', id, state: ttPublicState(tt) });
      broadcastTt(code, { type: 'tt-player-joined', id, name, symbol }, ws);
      setRoomActivity(code, name, 'tt');
      return;
    }

    if (msg.type === 'tt-set-mode' && ws.ttRoom) {
      const room = rooms.get(ws.ttRoom);
      const tt = room && room.tt;
      const meTt = tt && tt.players.get(ws);
      // A spectator (3rd+ joiner, no seat) could otherwise reset the board on a loop and stop
      // the two seated players from ever getting a mode choice that sticks.
      if (!tt || !meTt || !meTt.symbol || !TT_MODES[msg.mode] || tt.board.some((c) => c)) return; // only before the first move
      tt.mode = msg.mode;
      const cfg = TT_MODES[tt.mode];
      tt.board = new Array(cfg.width * cfg.height).fill(null);
      tt.winner = null;
      tt.winCells = null;
      tt.turn = 'X';
      broadcastTt(ws.ttRoom, { type: 'tt-state', state: ttPublicState(tt) });
      ttMaybeBot(ws.ttRoom, tt);
      return;
    }

    if ((msg.type === 'tt-add-bot' || msg.type === 'tt-remove-bot') && ws.ttRoom) {
      if (isWsMsgRateLimited(ws)) return;
      const room = rooms.get(ws.ttRoom);
      const tt = room && room.tt;
      const me = tt && tt.players.get(ws);
      if (!tt || !me || !me.symbol) return; // only a seated player can bring in / send away the bot
      const midGame = tt.board.some((c) => c) && !tt.winner;
      if (msg.type === 'tt-remove-bot') {
        if (!tt.bot || midGame) return;
        if (tt.xId === tt.bot.id) tt.xId = null;
        if (tt.oId === tt.bot.id) tt.oId = null;
        tt.bot = null;
      } else {
        if (tt.bot || (tt.xId && tt.oId)) return;
        const id = crypto.randomUUID();
        const symbol = !tt.xId ? 'X' : 'O';
        if (symbol === 'X') tt.xId = id; else tt.oId = id;
        tt.bot = { id, name: '🤖 Valk Bot', symbol, wins: 0 };
      }
      broadcastTt(ws.ttRoom, { type: 'tt-state', state: ttPublicState(tt) });
      ttMaybeBot(ws.ttRoom, tt);
      return;
    }

    if (msg.type === 'tt-claim-seat' && ws.ttRoom) {
      const room = rooms.get(ws.ttRoom);
      const tt = room && room.tt;
      const me = tt && tt.players.get(ws);
      if (!tt || !me || me.symbol) return;
      if (!tt.xId) { tt.xId = me.id; me.symbol = 'X'; }
      else if (!tt.oId) { tt.oId = me.id; me.symbol = 'O'; }
      else return;
      broadcastTt(ws.ttRoom, { type: 'tt-state', state: ttPublicState(tt) });
      return;
    }

    if (msg.type === 'tt-move' && ws.ttRoom) {
      // Same missing-flood-gate class as ch-move above — milder here (board math is trivial), but
      // added for consistency with every other state-mutating handler in this file.
      if (isWsMsgRateLimited(ws)) return;
      const room = rooms.get(ws.ttRoom);
      const tt = room && room.tt;
      if (!tt || tt.winner) return;
      const me = tt.players.get(ws);
      if (!me || !me.symbol || me.symbol !== tt.turn) return;
      const done = ttApplyMove(ws.ttRoom, tt, me.symbol, msg.row, msg.col);
      if (!done) return;
      broadcastTt(ws.ttRoom, { type: 'tt-state', state: ttPublicState(tt), lastMove: { row: done.row, col: done.col, symbol: me.symbol } });
      ttMaybeBot(ws.ttRoom, tt);
      return;
    }

    if (msg.type === 'tt-rematch' && ws.ttRoom) {
      const room = rooms.get(ws.ttRoom);
      const tt = room && room.tt;
      if (!tt || !tt.winner) return;
      const cfg = TT_MODES[tt.mode];
      tt.board = new Array(cfg.width * cfg.height).fill(null);
      tt.winner = null;
      tt.winCells = null;
      tt.turn = 'X';
      const oldX = tt.xId, oldO = tt.oId; // swap seats so the loser doesn't always go second
      tt.xId = oldO;
      tt.oId = oldX;
      for (const p of tt.players.values()) {
        if (p.id === tt.xId) p.symbol = 'X';
        else if (p.id === tt.oId) p.symbol = 'O';
      }
      if (tt.bot) tt.bot.symbol = tt.bot.id === tt.xId ? 'X' : 'O';
      broadcastTt(ws.ttRoom, { type: 'tt-state', state: ttPublicState(tt) });
      ttMaybeBot(ws.ttRoom, tt);
      return;
    }

    if (msg.type === 'tt-leaderboard' && ws.ttRoom) {
      // Same missing-flood-gate fix as tv-leaderboard above.
      if (isWsMsgRateLimited(ws)) return;
      const room = rooms.get(ws.ttRoom);
      const tt = room && room.tt;
      const mode = tt ? tt.mode : 'tictactoe';
      send(ws, { type: 'tt-leaderboard-result', scores: db.getLeaderboard(ws.ttRoom, `tictactoe-${mode}`, 10) });
      return;
    }

    if (msg.type === 'tt-leave') {
      leaveTt(ws);
      return;
    }

    if (msg.type === 'dg-join') {
      if (isWsMsgRateLimited(ws)) return; // see bc-join's comment on this same guard
      const code = String(msg.code || '').toUpperCase().trim();
      const name = String(msg.name || 'Player').slice(0, 30).trim() || 'Player';
      if (!code) return;
      if (db.isBannedFromRoom(code, ws.accountId || null, name)) {
        send(ws, { type: 'dg-join-error', message: "You've been banned from this room" });
        return;
      }
      if (ws.dgRoom === code) return; // see bc-join's comment on this same guard
      if (ws.dgRoom) leaveDg(ws);
      const room = getOrCreateRoom(code);
      if (!room.dg) {
        room.dg = {
          players: new Map(),
          drawerId: null,
          drawerIndex: -1,
          word: null,
          category: 'Random',
          roundEndAt: null,
          strokes: [],
          guessedThisRound: new Set(),
          timer: null,
        };
      }
      const dg = room.dg;
      if (dg.players.size >= MAX_GAME_PLAYERS) {
        send(ws, { type: 'dg-full' });
        return;
      }
      const id = crypto.randomUUID();
      ws.dgRoom = code;
      ws.dgId = id;
      const isSpectator = !!msg.spectate;
      dg.players.set(ws, { id, name, score: 0, isSpectator });
      send(ws, {
        type: 'dg-init',
        id,
        players: dgScores(dg),
        drawerId: dg.drawerId,
        endsAt: dg.roundEndAt,
        strokes: dg.strokes,
        categories: DG_CATEGORY_NAMES,
        category: dg.category,
        // guessedThisRound is keyed by name (stable across a reconnect), while `id` above is a
        // fresh per-connection value every dg-join generates — without this, a client reconnecting
        // mid-round (e.g. a brief network blip) has no way to know it already guessed correctly
        // this round, the same class of gap trivia's alreadyAnswered already closes for tv-question.
        alreadyGuessed: dg.guessedThisRound.has(name),
      });
      broadcastDg(code, { type: 'dg-player-joined', id, name, isSpectator }, ws);
      setRoomActivity(code, name, 'dg');
      return;
    }

    if (msg.type === 'dg-set-spectator' && ws.dgRoom) {
      // No natural bounding the way dg-start/dg-set-category have (can't restart/re-category an
      // active round) — this can be toggled at will, any time, with a room-wide broadcast every
      // call.
      if (isWsMsgRateLimited(ws)) return;
      const room = rooms.get(ws.dgRoom);
      const dg = room && room.dg;
      const me = dg && dg.players.get(ws);
      if (!me) return;
      me.isSpectator = !!msg.spectate;
      // Switching to spectate mid-round shouldn't let you dodge a round you're already
      // drawing, or leave the guess-count denominator wrong for everyone still playing.
      if (me.isSpectator && dg.roundEndAt && dg.drawerId === me.id) endDgRound(ws.dgRoom);
      broadcastDg(ws.dgRoom, { type: 'dg-spectator-changed', id: me.id, isSpectator: me.isSpectator });
      return;
    }

    if (msg.type === 'dg-set-category' && ws.dgRoom) {
      // Only bounded to "no active round" — freely spammable the whole time a room sits between
      // rounds (which could be indefinitely, e.g. everyone just chatting), each call broadcasting
      // to the room.
      if (isWsMsgRateLimited(ws)) return;
      const room = rooms.get(ws.dgRoom);
      const dg = room && room.dg;
      if (!dg || dg.roundEndAt) return;
      const category = String(msg.category || 'Random');
      dg.category = category === 'Random' || DG_CATEGORIES[category] ? category : 'Random';
      broadcastDg(ws.dgRoom, { type: 'dg-category-changed', category: dg.category });
      return;
    }

    if (msg.type === 'dg-start' && ws.dgRoom) {
      const room = rooms.get(ws.dgRoom);
      const dg = room && room.dg;
      if (!dg || dg.roundEndAt) return;
      const playerIds = [...dg.players.entries()].filter(([, p]) => !p.isSpectator).map(([w]) => w);
      if (playerIds.length < 2) {
        send(ws, { type: 'dg-error', message: 'Need at least 2 non-spectator players to start' });
        return;
      }
      dg.drawerIndex = (dg.drawerIndex + 1) % playerIds.length;
      const drawerWs = playerIds[dg.drawerIndex];
      const drawerInfo = dg.players.get(drawerWs);
      dg.word = dgPickWord(dg.category);
      dg.drawerId = drawerInfo.id;
      dg.strokes = [];
      dg.guessedThisRound = new Set();
      dg.roundEndAt = Date.now() + DG_ROUND_MS;
      clearTimeout(dg.timer);
      dg.timer = setTimeout(() => endDgRound(ws.dgRoom), DG_ROUND_MS);
      broadcastDg(ws.dgRoom, {
        type: 'dg-round-start',
        drawerId: dg.drawerId,
        drawerName: drawerInfo.name,
        endsAt: dg.roundEndAt,
        wordLength: dg.word.length,
        category: dg.category,
      });
      send(drawerWs, { type: 'dg-word', word: dg.word });
      return;
    }

    if (msg.type === 'dg-stroke' && ws.dgRoom) {
      const room = rooms.get(ws.dgRoom);
      const dg = room && room.dg;
      if (!dg || !dg.roundEndAt) return;
      const me = dg.players.get(ws);
      if (!me || me.id !== dg.drawerId) return;
      if (isStrokeRateLimited(ws)) return;
      const points = sanitizeStrokePoints(msg.points);
      if (!points.length) return;
      const stroke = {
        points,
        color: String(msg.color || '#000000').slice(0, 20),
        size: Math.max(1, Math.min(40, +msg.size || 4)),
      };
      dg.strokes.push(stroke);
      if (dg.strokes.length > 3000) dg.strokes.shift();
      broadcastDg(ws.dgRoom, { type: 'dg-stroke', stroke }, ws);
      return;
    }

    if (msg.type === 'dg-clear' && ws.dgRoom) {
      // Drawer-only, but unbounded during their own turn — same shape as wb-clear's existing gate.
      if (isWsMsgRateLimited(ws)) return;
      const room = rooms.get(ws.dgRoom);
      const dg = room && room.dg;
      if (!dg) return;
      const me = dg.players.get(ws);
      if (!me || me.id !== dg.drawerId) return;
      dg.strokes = [];
      broadcastDg(ws.dgRoom, { type: 'dg-cleared' });
      return;
    }

    if (msg.type === 'dg-guess' && ws.dgRoom) {
      const room = rooms.get(ws.dgRoom);
      const dg = room && room.dg;
      if (!dg || !dg.roundEndAt) return;
      const me = dg.players.get(ws);
      if (!me || me.id === dg.drawerId || me.isSpectator) return;
      // Same flood gate every other chat-creation path in this app shares — unlike its sibling
      // dg-stroke (rate-limited just above), guesses/post-guess chat had no throttle at all.
      if (isWsMsgRateLimited(ws)) return;
      const text = String(msg.text || '').slice(0, 100).trim();
      if (!text) return;
      // Mute only silences the free-text chat broadcast below (same as real room chat), not the
      // guessing mechanic itself — a muted player can still submit a correct guess and score.
      const dgMuted = !!(room.muted && room.muted.has(me.name));
      if (dg.guessedThisRound.has(me.name)) {
        // A player who's already guessed correctly can still chat, but not by typing the literal
        // answer again — this used to broadcast their text unfiltered, letting the secret word
        // leak straight into the guess-chat feed for everyone still trying to guess it.
        if (text.toLowerCase() === String(dg.word || '').toLowerCase()) return;
        if (!dgMuted) broadcastDg(ws.dgRoom, { type: 'dg-guess-chat', name: me.name, text });
        return;
      }
      if (text.toLowerCase() === String(dg.word || '').toLowerCase()) {
        dg.guessedThisRound.add(me.name);
        const points = dg.guessedThisRound.size === 1 ? 3 : 1;
        me.score += points;
        db.bumpLeaderboard(ws.dgRoom, 'pictionary', me.name, me.score, ws.scoreAccountId);
        broadcastDg(ws.dgRoom, { type: 'dg-correct', id: me.id, name: me.name, points, score: me.score });
        const guessableCount = [...dg.players.values()].filter((p) => !p.isSpectator).length - 1;
        if (guessableCount > 0 && dg.guessedThisRound.size >= guessableCount) endDgRound(ws.dgRoom);
      } else if (!dgMuted) {
        broadcastDg(ws.dgRoom, { type: 'dg-guess-chat', name: me.name, text });
      }
      return;
    }

    if (msg.type === 'dg-leave') {
      leaveDg(ws);
      return;
    }

    if (msg.type === 'dg-leaderboard' && ws.dgRoom) {
      // Same missing-flood-gate fix as tv-leaderboard above.
      if (isWsMsgRateLimited(ws)) return;
      send(ws, { type: 'dg-leaderboard-result', scores: db.getLeaderboard(ws.dgRoom, 'pictionary', 10) });
      return;
    }

    if (msg.type === 'wb-join') {
      if (isWsMsgRateLimited(ws)) return; // see bc-join's comment on this same guard
      const code = String(msg.code || '').toUpperCase().trim();
      const name = String(msg.name || 'Player').slice(0, 30).trim() || 'Player';
      if (!code) return;
      if (db.isBannedFromRoom(code, ws.accountId || null, name)) {
        send(ws, { type: 'wb-join-error', message: "You've been banned from this room" });
        return;
      }
      if (ws.wbRoom === code) return; // see bc-join's comment on this same guard
      if (ws.wbRoom) leaveWb(ws);
      const room = getOrCreateRoom(code);
      if (!room.wb) room.wb = { strokes: db.getWhiteboardStrokes(code), players: new Map() };
      if (room.wb.players.size >= MAX_GAME_PLAYERS) {
        send(ws, { type: 'wb-full' });
        return;
      }
      const id = crypto.randomUUID();
      ws.wbRoom = code;
      ws.wbId = id;
      room.wb.players.set(ws, { id, name });
      send(ws, { type: 'wb-init', id, strokes: room.wb.strokes, count: room.wb.players.size });
      broadcastWb(code, { type: 'wb-player-joined', id, name }, ws);
      setRoomActivity(code, name, 'wb');
      return;
    }

    if (msg.type === 'wb-stroke' && ws.wbRoom) {
      const room = rooms.get(ws.wbRoom);
      if (!room || !room.wb) return;
      if (isStrokeRateLimited(ws)) return;
      const points = sanitizeStrokePoints(msg.points);
      if (!points.length) return;
      const stroke = {
        id: crypto.randomUUID(),
        points,
        color: String(msg.color || '#000000').slice(0, 20),
        size: Math.max(1, Math.min(40, +msg.size || 4)),
      };
      room.wb.strokes.push(stroke);
      if (room.wb.strokes.length > 3000) room.wb.strokes.shift();
      db.insertStroke(ws.wbRoom, stroke);
      broadcastWb(ws.wbRoom, { type: 'wb-stroke', stroke }, ws);
      return;
    }

    if (msg.type === 'wb-clear' && ws.wbRoom) {
      const room = rooms.get(ws.wbRoom);
      if (!room || !room.wb) return;
      // Unlike wb-stroke just above (rate-limited via isStrokeRateLimited, a generous per-stroke
      // gate for legitimate drawing), this one had no gate at all — despite being the more
      // impactful action: any participant (no drawer/host check either, unlike dg-clear's
      // drawer-only gate) could wipe the whole room's whiteboard, a real DB write plus a broadcast
      // to everyone, as fast as the network allows. The standard content-creation gate fits its
      // "destructive room-wide action" weight better than the high-frequency stroke one.
      if (isWsMsgRateLimited(ws)) return;
      room.wb.strokes = [];
      db.clearStrokes(ws.wbRoom);
      broadcastWb(ws.wbRoom, { type: 'wb-cleared' });
      return;
    }

    if (msg.type === 'wb-leave') {
      leaveWb(ws);
      return;
    }

    // "X wants to play <game> — Join" in the chat room. From the chat (/play) or a game page.
    if (msg.type === 'game-invite') {
      const now = Date.now();
      if (now - (ws.lastGameInviteAt || 0) < 30 * 1000) { send(ws, { type: 'error', message: 'You just sent an invite — give people a moment!' }); return; }
      const code = String(msg.code || ws.room || '').toUpperCase().trim().slice(0, 10);
      const game = INVITE_GAMES[msg.game] ? msg.game : null;
      const name = (ws.profile && ws.profile.name) || String(msg.name || '').slice(0, 30).trim();
      const room = code && rooms.get(code);
      if (!game || !name || !room) return;
      if (db.isBannedFromRoom(code, ws.accountId || ws.scoreAccountId || null, name)) return;
      const dbRoom = db.getRoom(code);
      if (dbRoom && dbRoom.pin_required && ws.room !== code) return; // game pages of PIN rooms: only from the chat itself
      // Also per person per room — game pages open a fresh socket per invite.
      if (!room.inviteCooldown) room.inviteCooldown = new Map();
      if (now - (room.inviteCooldown.get(name) || 0) < 30 * 1000) { send(ws, { type: 'error', message: 'You just sent an invite — give people a moment!' }); return; }
      if (room.inviteCooldown.size > 200) room.inviteCooldown.clear();
      room.inviteCooldown.set(name, now);
      ws.lastGameInviteAt = now;
      broadcastRoom(code, { type: 'game-invite', from: name, game, label: INVITE_GAMES[game][1], page: INVITE_GAMES[game][0], at: now });
      send(ws, { type: 'game-invite-sent', game });
      return;
    }

    if (!ws.profile) {
      send(ws, { type: 'error', message: 'Not joined' });
      return;
    }

    if (msg.type === 'friend-dm') {
      if (!ws.accountId) {
        send(ws, { type: 'error', message: 'Sign in to send private DMs' });
        return;
      }
      const toUsername = String(msg.toUsername || '').trim();
      const text = String(msg.text || '').slice(0, 500).trim();
      if (!toUsername || !text) {
        send(ws, { type: 'error', message: 'Missing recipient or message' });
        return;
      }
      const targetAccount = db.getAccountByUsername(toUsername);
      if (!targetAccount) {
        send(ws, { type: 'error', message: 'No account with that username' });
        return;
      }
      const friendship = db.getFriendshipBetween(ws.accountId, targetAccount.id);
      if (!friendship || friendship.status !== 'accepted') {
        send(ws, { type: 'error', message: 'You can only send private DMs to friends' });
        return;
      }
      // Same flood gate every other message-creation path shares (see 'message'/'send-dm'/
      // 'send-group-dm'/'scorpture-live-chat') — this one fires a real push notification per
      // call, so an unthrottled loop is both spam and a push-bombing vector against a friend.
      if (isWsMsgRateLimited(ws)) {
        send(ws, { type: 'error', message: 'You are sending messages too fast — slow down a bit.' });
        return;
      }
      const fromAccount = db.getAccountById(ws.accountId);
      if (!fromAccount) return;
      sendFriendDm(ws, fromAccount, targetAccount, text);
      return;
    }

    // Saved 1-on-1 chat history with a friend (also marks it read).
    if (msg.type === 'get-friend-dm-history' || msg.type === 'friend-dm-read') {
      if (!ws.accountId) return;
      const other = db.getAccountByUsername(String(msg.withUsername || '').trim());
      if (!other || other.id === ws.accountId) return;
      if (db.isBlockedBetween(ws.accountId, other.id)) {
        send(ws, { type: 'error', message: "You can't message this user" });
        return;
      }
      db.markDirectMessagesRead(ws.accountId, other.id);
      // Tell the other person's open tabs that their messages have been seen.
      const me = db.getAccountById(ws.accountId);
      const seen = JSON.stringify({ type: 'friend-dm-seen', byUsername: me ? me.username : '', at: Date.now() });
      for (const c of accountConnections.get(other.id) || []) if (c.readyState === c.OPEN) c.send(seen);
      if (msg.type === 'get-friend-dm-history') {
        const friendship = db.getFriendshipBetween(ws.accountId, other.id);
        send(ws, {
          type: 'friend-dm-history',
          withUsername: other.username,
          isFriend: !!(friendship && friendship.status === 'accepted'),
          messages: db.getDirectMessages(ws.accountId, other.id, 100),
          otherReadAt: db.getDirectMessageReadAt(other.id, ws.accountId),
        });
      }
      return;
    }

    // "X is typing…" in a friend DM. Dropped silently when too frequent; friends only.
    if (msg.type === 'friend-dm-typing') {
      if (!ws.accountId) return;
      const now = Date.now();
      if (now - (ws.lastDmTypingAt || 0) < 1000) return;
      ws.lastDmTypingAt = now;
      const other = db.getAccountByUsername(String(msg.toUsername || '').trim());
      if (!other) return;
      const friendship = db.getFriendshipBetween(ws.accountId, other.id);
      if (!friendship || friendship.status !== 'accepted') return;
      const me = db.getAccountById(ws.accountId);
      const payload = JSON.stringify({ type: 'friend-dm-typing', fromUsername: me ? me.username : '' });
      for (const c of accountConnections.get(other.id) || []) if (c.readyState === c.OPEN) c.send(payload);
      return;
    }

    if (msg.type === 'group-dm-typing' || msg.type === 'group-dm-read') {
      if (!ws.accountId) return;
      const groupId = String(msg.groupId || '');
      if (!db.isGroupDmMember(groupId, ws.accountId)) return;
      const now = Date.now();
      const key = msg.type === 'group-dm-typing' ? 'lastGroupTypingAt' : 'lastGroupReadAt';
      if (now - (ws[key] || 0) < 1000) return;
      ws[key] = now;
      const me = db.getAccountById(ws.accountId);
      const username = me ? me.username : '';
      let payload;
      if (msg.type === 'group-dm-typing') {
        payload = JSON.stringify({ type: 'group-dm-typing', groupId, username, name: ws.profile ? ws.profile.name : username });
      } else {
        payload = JSON.stringify({ type: 'group-dm-seen', groupId, username, at: db.markGroupDmRead(groupId, ws.accountId) });
      }
      for (const accountId of db.getGroupDmMemberIds(groupId)) {
        if (accountId === ws.accountId || db.isBlockedBetween(ws.accountId, accountId)) continue;
        for (const c of accountConnections.get(accountId) || []) if (c.readyState === c.OPEN) c.send(payload);
      }
      return;
    }

    if (msg.type === 'create-group-dm') {
      if (!ws.accountId) {
        send(ws, { type: 'error', message: 'Sign in to start a group DM' });
        return;
      }
      // Same flood gate as every other message/content-creation path in this app — this is a DB
      // write plus a live WS fanout (and a toast on every other member's open tab) to everyone
      // added, and had no throttle of its own even though its sibling send-group-dm already does.
      if (isWsMsgRateLimited(ws)) {
        send(ws, { type: 'error', message: 'You are creating group DMs too fast — slow down a bit.' });
        return;
      }
      const memberUsernames = Array.isArray(msg.memberUsernames) ? msg.memberUsernames.slice(0, 20) : [];
      const name = msg.name ? String(msg.name).slice(0, 60).trim() : null;
      const memberIds = new Set([ws.accountId]);
      for (const raw of memberUsernames) {
        const username = String(raw || '').trim();
        if (!username) continue;
        const account = db.getAccountByUsername(username);
        if (!account) {
          send(ws, { type: 'error', message: `No account with username "${username}"` });
          return;
        }
        const friendship = db.getFriendshipBetween(ws.accountId, account.id);
        if (!friendship || friendship.status !== 'accepted') {
          send(ws, { type: 'error', message: `You can only add friends to a group DM (${username} isn't one)` });
          return;
        }
        memberIds.add(account.id);
      }
      if (memberIds.size < 3) {
        send(ws, { type: 'error', message: 'Pick at least 2 friends to start a group DM' });
        return;
      }
      const groupId = crypto.randomUUID();
      db.createGroupDm(groupId, name, ws.accountId, [...memberIds]);
      const threads = db.getGroupDmsForAccount(ws.accountId);
      const thread = threads.find((t) => t.id === groupId);
      for (const accountId of memberIds) {
        if (accountId === ws.accountId) continue;
        const liveConnections = accountConnections.get(accountId);
        if (!liveConnections) continue;
        const theirThreads = db.getGroupDmsForAccount(accountId);
        const theirThread = theirThreads.find((t) => t.id === groupId);
        for (const c of liveConnections) {
          if (c.readyState === c.OPEN) send(c, { type: 'group-dm-created', thread: theirThread });
        }
      }
      send(ws, { type: 'group-dm-created', thread });
      return;
    }

    if (msg.type === 'get-group-dm-threads') {
      // Found by a friends/DM authorization audit: every other group-DM handler (create/send/leave)
      // already gates on isWsMsgRateLimited; these two read-only handlers were left out, letting a
      // signed-in client hammer unlimited DB reads (member-list + last-message subqueries per
      // thread) with no cost. Scoping to the caller's own membership was already correct — this is
      // purely a flood-cost gap, not an IDOR.
      if (isWsMsgRateLimited(ws)) return;
      if (!ws.accountId) {
        send(ws, { type: 'error', message: 'Sign in to view group DMs' });
        return;
      }
      send(ws, { type: 'group-dm-threads', threads: db.getGroupDmsForAccount(ws.accountId) });
      return;
    }

    if (msg.type === 'get-group-dm-messages') {
      if (isWsMsgRateLimited(ws)) return;
      if (!ws.accountId) {
        send(ws, { type: 'error', message: 'Sign in to view group DMs' });
        return;
      }
      const groupId = String(msg.groupId || '');
      if (!db.isGroupDmMember(groupId, ws.accountId)) {
        send(ws, { type: 'error', message: 'Not a member of that group DM' });
        return;
      }
      // Same block filter as live delivery in sendGroupDm — without it, reopening/reloading the
      // thread would show every message a blocked member ever sent even though none of them were
      // delivered live, which is worse than doing nothing (the block would look broken, not just
      // incomplete). getBlockedAccountIds fetches both-directions-blocked-with-me once instead of
      // an isBlockedBetween query per message (up to 200, the default history limit).
      const blockedIds = db.getBlockedAccountIds(ws.accountId);
      const messages = db.getGroupDmMessages(groupId).filter((m) => !blockedIds.has(m.fromAccountId));
      const readAt = db.markGroupDmRead(groupId, ws.accountId);
      const me = db.getAccountById(ws.accountId);
      send(ws, { type: 'group-dm-messages', groupId, messages, reads: db.getGroupDmReads(groupId) });
      const seen = JSON.stringify({ type: 'group-dm-seen', groupId, username: me ? me.username : '', at: readAt });
      for (const accountId of db.getGroupDmMemberIds(groupId)) {
        if (accountId === ws.accountId || db.isBlockedBetween(ws.accountId, accountId)) continue;
        for (const c of accountConnections.get(accountId) || []) if (c.readyState === c.OPEN) c.send(seen);
      }
      return;
    }

    if (msg.type === 'send-group-dm') {
      if (!ws.accountId) {
        send(ws, { type: 'error', message: 'Sign in to send group DMs' });
        return;
      }
      const groupId = String(msg.groupId || '');
      const text = String(msg.text || '').slice(0, 500).trim();
      if (!text) {
        send(ws, { type: 'error', message: 'Empty message' });
        return;
      }
      if (!db.isGroupDmMember(groupId, ws.accountId)) {
        send(ws, { type: 'error', message: 'Not a member of that group DM' });
        return;
      }
      // Same flood gate as regular chat/DM messages (see the 'dm' handler) — this was missing
      // here, and group DMs fan out a push notification to every other member on every send, so
      // an unthrottled sender could spam real push notifications to everyone in the group.
      if (isWsMsgRateLimited(ws)) {
        send(ws, { type: 'error', message: 'You are sending messages too fast — slow down a bit.' });
        return;
      }
      const now = Date.now();
      const entry = { id: crypto.randomUUID(), groupId, fromAccountId: ws.accountId, fromName: ws.profile.name, text, at: now };
      db.insertGroupDmMessage(entry);
      sendGroupDm(groupId, ws.accountId, ws.profile.name, text, ws);
      send(ws, { type: 'group-dm-sent', message: entry });
      return;
    }

    if (msg.type === 'leave-group-dm') {
      // Added when this got real client UI a few commits ago — until then the handler was
      // unreachable so a missing gate didn't matter. A repeat/garbage groupId still costs a
      // db.isGroupDmMember read on every call even though it's rejected, and unlike bc-claim
      // (whose repeated-attempt case is a genuinely free no-op) that's not zero-cost.
      if (isWsMsgRateLimited(ws)) return;
      if (!ws.accountId) {
        send(ws, { type: 'error', message: 'Sign in required' });
        return;
      }
      const groupId = String(msg.groupId || '');
      if (!db.isGroupDmMember(groupId, ws.accountId)) {
        send(ws, { type: 'error', message: 'Not a member of that group DM' });
        return;
      }
      db.removeGroupDmMember(groupId, ws.accountId);
      // Found by a functional-correctness audit: only the socket that issued the leave got
      // 'group-dm-left'. A second open tab/device on the same account (thread left open there
      // too) never heard about it — its overlay stayed open showing a thread it's no longer a
      // member of, and the next send-group-dm from that tab would silently fail server-side with
      // no explanation shown. Fan this out to every live connection of the leaving account, same
      // as the remaining-members loop below does for them.
      const ownConnections = accountConnections.get(ws.accountId);
      if (ownConnections) {
        for (const c of ownConnections) {
          if (c.readyState === c.OPEN) send(c, { type: 'group-dm-left', groupId });
        }
      } else {
        send(ws, { type: 'group-dm-left', groupId });
      }
      // The remaining members previously got no live signal at all when someone left — their
      // rendered member list for this thread stayed stale (still showing the departed user)
      // until they next reopened the thread. Message delivery itself was unaffected (member set
      // is re-queried at send time), this only fixes the display.
      const leftPayload = JSON.stringify({ type: 'group-dm-member-left', groupId, username: ws.profile.name });
      for (const accountId of db.getGroupDmMemberIds(groupId)) {
        const liveConnections = accountConnections.get(accountId);
        if (!liveConnections) continue;
        for (const c of liveConnections) {
          if (c.readyState === c.OPEN) c.send(leftPayload);
        }
      }
      return;
    }

    if (msg.type === 'create-room') {
      const nowCreate = Date.now();
      ws.roomCreateTimestamps = (ws.roomCreateTimestamps || []).filter((t) => nowCreate - t < ROOM_CREATE_WINDOW_MS);
      if (ws.roomCreateTimestamps.length >= ROOM_CREATE_MAX) {
        send(ws, { type: 'error', message: 'Too many rooms created too quickly — slow down a bit.' });
        return;
      }
      ws.roomCreateTimestamps.push(nowCreate);
      // Without this, a connection already in another room that sends create-room instead of
      // leave-room first overwrites ws.room with no cleanup of the OLD room at all — same "second
      // join, no leave" bug class bc-join/gw-join/etc. all guard against, just never applied here.
      // The old room's room.clients entry and (worse) its room.voice entry, if this connection had
      // an open voice call, both stay resident and reachable forever: a real disconnect later only
      // ever cleans up whatever room ws.room *currently* points to, permanently orphaning the old
      // one as a live, silently-still-participating voice-signaling target nobody else can see.
      if (ws.room) leaveRoom(ws);
      const code = generateRoomCode();
      db.upsertRoom(code);
      db.setRoomHostIfUnset(code, ws.profile.name, ws.accountId || null);
      rooms.set(code, { history: [], clients: new Set([ws]) });
      ws.room = code;
      ws.roomActiveAt = Date.now();
      send(ws, { type: 'joined-room', code, messages: [], users: roomUsers(code), name: null, reactions: [], pins: [], activity: [], isHost: true, announcement: null, wallpaperUrl: null, pinRequired: false, slowMode: 0, emojis: [], events: [], wordFilter: { useDefault: false, words: [] }, disappearAfter: 0 });
      return;
    }

    if (msg.type === 'join-room') {
      if (isWsMsgRateLimited(ws)) return; // see bc-join's comment on this same guard
      let code = String(msg.code || '').toUpperCase().trim();
      // Invite link (?invite=token), or a returning invitee whose saved "PIN" is the token.
      let viaInvite = null;
      let inviteWho = null;
      const inviteToken = typeof msg.invite === 'string' && msg.invite ? msg.invite
        : (typeof msg.pin === 'string' && INVITE_TOKEN_RE.test(msg.pin) ? msg.pin : null);
      if (inviteToken) {
        const inv = INVITE_TOKEN_RE.test(inviteToken) ? db.getRoomInvite(inviteToken) : null;
        inviteWho = ws.accountId ? `acct:${ws.accountId}` : `name:${ws.profile.name}`;
        const already = inv && db.hasRedeemedInvite(inv.token, inviteWho);
        if (inviteIsLive(inv) && (already || !inv.max_uses || inv.uses < inv.max_uses)) {
          viaInvite = inv;
          code = inv.room_code;
        } else if (msg.invite) {
          send(ws, { type: 'join-error', message: 'This invite link has expired or has been used up. Ask for a new one.' });
          return;
        }
      }
      // One fetch, reused below — this used to call db.getRoom(code) three separate times for
      // the same code within one handler (existence check, this assignment, and again just to
      // read host_name near the end). Each is a cheap PK point-lookup so the cost was never high,
      // but there's no reason not to reuse a value already in hand.
      const dbRoom = db.getRoom(code);
      if (!rooms.has(code) && !dbRoom) {
        send(ws, { type: 'join-error', message: 'Room not found' });
        return;
      }
      if (db.isBannedFromRoom(code, ws.accountId || null, ws.profile.name)) {
        send(ws, { type: 'join-error', message: "You've been banned from this room" });
        return;
      }
      // A lightweight join gate, not real security (no accounts here to hash a PIN against) —
      // just enough to keep a room from being joined by anyone who guesses/finds the 5-char code.
      if (dbRoom && dbRoom.pin_required && !viaInvite) {
        const suppliedPin = String(msg.pin || '').trim();
        if (!roomPinOk(dbRoom, suppliedPin)) {
          send(ws, { type: 'join-error', message: suppliedPin ? 'Incorrect PIN' : 'This room requires a PIN', pinRequired: true });
          return;
        }
      }
      // Same fix as create-room's just above — a connection switching rooms via join-room without
      // ever sending leave-room first left the OLD room's client/voice entries permanently
      // orphaned. Skipped when it's the same room (a real client re-requesting full state, e.g.
      // after navigating to a minigame and back — that's an intentional, harmless no-op re-join).
      // Room size limit follows the host's plan (FREE_PERKS.roomCapacity for a free host). Someone
      // already in the room under this name is a reconnect, not a new seat, so never blocked.
      const liveRoom = rooms.get(code);
      if (liveRoom && ws.room !== code) {
        const cap = perksFor(dbRoom && dbRoom.host_account_id).roomCapacity;
        const alreadyHere = [...liveRoom.clients].some((c) => c.profile && c.profile.name === ws.profile.name);
        if (!alreadyHere && liveRoom.clients.size >= cap) {
          send(ws, { type: 'join-error', message: `This room is full (${cap} people max). The host can raise the limit with Valk Premium.`, roomFull: true });
          return;
        }
      }
      if (viaInvite) db.redeemRoomInvite(viaInvite.token, inviteWho);
      if (ws.room && ws.room !== code) leaveRoom(ws);
      const room = getOrCreateRoom(code);
      // Room-scoped features (kick/mute-by-name, DMs, read receipts, push-suppression-by-name)
      // all assume one connection per display name per room. A same-named connection already
      // present is almost always this same tab's *previous* socket (e.g. it just navigated to
      // a minigame and back) rather than a genuine second person — the browser's close frame
      // for the old socket and the new socket's join-room can arrive in either order, so by the
      // time we get here the old one may still self-report readyState OPEN even though it's on
      // its way out. So the newest connection always wins: evict whichever old same-named
      // socket is here (closing it too, in case it's a real still-live second tab, so that tab
      // visibly disconnects rather than silently losing room updates) and let this join proceed.
      // Your own other tabs (same account, or same browser) stay in the room alongside this one.
      // A *different* person's connection under this name is replaced by this one (newest wins).
      let tookOverSeat = false;
      for (const c of [...room.clients]) {
        if (c !== ws && c.profile && c.profile.name === ws.profile.name) {
          tookOverSeat = true;
          if (sameOwner(c, ws)) continue;
          leaveRoom(c, false);
          try { c.close(4000, 'Reconnected from another tab'); } catch {}
        }
      }
      room.clients.add(ws);
      ws.room = code;
      ws.roomActiveAt = Date.now();
      // Rooms created before this feature existed have no host_name yet — the first person
      // to (re)join effectively becomes the host rather than leaving the room host-less forever.
      // hostName/hostAccountId track whichever values are now actually true in the DB, since
      // setRoomHostIfUnset below can change them out from under the stale `dbRoom` object fetched
      // above — this avoids a third db.getRoom(code) purely to re-read the fields it itself just
      // wrote.
      let hostName = dbRoom ? dbRoom.host_name : null;
      let hostAccountId = dbRoom ? dbRoom.host_account_id : null;
      if (dbRoom && !dbRoom.host_name) {
        db.setRoomHostIfUnset(code, ws.profile.name, ws.accountId || null);
        hostName = ws.profile.name;
        hostAccountId = ws.accountId || null;
      }
      // Re-apply a persistent (account-based) mute even if they rejoined under a new display
      // name — otherwise a signed-in target could dodge a mute just by picking a new name.
      if (ws.accountId && db.isPersistentlyMuted(code, ws.accountId)) {
        if (!room.muted) room.muted = new Set();
        room.muted.add(ws.profile.name);
      }
      send(ws, {
        type: 'joined-room',
        code,
        pet: petSummary(db.getRoomPet(code)),
        snow: !!(dbRoom && dbRoom.snow),
        messages: attachReplyCounts(markOwnForViewer(attachPollVotes(room.history, ws.profile.name), ws)),
        users: roomUsers(code),
        name: dbRoom ? dbRoom.name : null,
        reactions: db.getReactionsForRoom(code, HISTORY_LIMIT),
        pins: db.getPins(code),
        // read_receipts was being faithfully written on every 'read' message (correct identity,
        // correct room-scoping, rate-limited) but never read back — found by a read-receipt-
        // integrity audit. A client joining/reconnecting saw no "seen by" info until each other
        // member's next natural read event re-fired it. Mirrors how reactions/pins are already
        // hydrated on join, just for this one field that was missed.
        readReceipts: db.getReadReceipts(code),
        activity: roomActivityList(room),
        isHost: isRoomHost({ host_name: hostName, host_account_id: hostAccountId }, ws),
        isCohost: !!(ws.accountId && db.isRoomCohost(code, ws.accountId)),
        cohosts: db.getRoomCohosts(code).map((c) => c.name),
        welcome: dbRoom ? dbRoom.welcome_text || null : null,
        hostsOnly: !!(dbRoom && dbRoom.hosts_only),
        listed: !!(dbRoom && dbRoom.listed),
        accent: dbRoom && ROOM_ACCENTS.includes(dbRoom.accent) ? dbRoom.accent : null,
        icon: dbRoom ? dbRoom.icon || null : null,
        topic: dbRoom ? dbRoom.topic || null : null,
        notifyPref: (() => {
          const p = ws.accountId ? roomNotifyPrefs.get(`acct:${ws.accountId}|${code}`) : null;
          return p && (!p.until || p.until > Date.now()) ? p : null;
        })(),
        announcement: dbRoom ? dbRoom.announcement : null,
        wallpaperUrl: dbRoom ? dbRoom.wallpaper_url : null,
        slowMode: dbRoom ? dbRoom.slow_mode || 0 : 0,
        emojis: db.getRoomEmojis(code),
        events: db.getUpcomingRoomEvents(code),
        disappearAfter: dbRoom ? dbRoom.disappear_after || 0 : 0,
        wordFilter: dbRoom && isRoomHost({ host_name: hostName, host_account_id: hostAccountId }, ws)
          ? { useDefault: !!dbRoom.filter_default, words: (() => { try { return JSON.parse(dbRoom.filter_words || '[]'); } catch { return []; } })() }
          : { useDefault: !!(dbRoom && dbRoom.filter_default) },
        // Found by the room-settings/menu-panel correctness audit: the host-only PIN form gave no
        // indication whether a PIN was currently even set — always the same blank field/placeholder
        // regardless of actual state, only discoverable by trying to (re)join blind. Never sends
        // the PIN itself, just whether one is required, same boolean roomPinOk already checks.
        invitePass: viaInvite ? viaInvite.token : null,
        pinRequired: !!(dbRoom && dbRoom.pin_required),
        voiceCallActive: !!(room.voice && room.voice.size > 0),
      });
      // (Not when this just replaced their own other tab/device: they never left, so no "joined".)
      if (!tookOverSeat) broadcastRoom(code, { type: 'system', text: `${ws.profile.name} joined the room`, at: Date.now(), presence: true }, ws);
      broadcastRoom(code, { type: 'presence', users: roomUsers(code) });
      announceBirthday(code, ws);
      return;
    }

    if (msg.type === 'set-avatar') {
      // Every other "attach media" path in this app (post-image, post-media, scorpture uploads/
      // banner/avatar) requires a real /uploads/ URL — this one didn't, letting a raw WS client
      // (bypassing the real UI, which only ever sends back its own /upload result — see app.js's
      // set-avatar send site) set any external URL as their avatar. It's rendered as a real <img
      // src> for every room member who sees that user (makeAvatar in app.js), so an arbitrary URL
      // here is a tracking-pixel vector: everyone who loads the room fetches attacker.com and
      // leaks their IP, independent of whether they ever open a message from that user.
      // Same flood gate every other content-mutating path in this app shares — this and its two
      // siblings below (set-status, set-name) had none, despite each doing a DB write plus a
      // room-wide broadcast on every single call.
      if (isWsMsgRateLimited(ws)) return;
      const rawAvatarUrl = typeof msg.avatarUrl === 'string' ? msg.avatarUrl.slice(0, 500) : null;
      const avatarUrl = rawAvatarUrl && rawAvatarUrl.startsWith('/uploads/') ? rawAvatarUrl : null;
      claimUpload(avatarUrl);
      // Found by a file-upload storage audit: replacing an avatar never deleted the file it
      // superseded, same unbounded-disk-fill shape fixed at the Scorpture banner/avatar/thumbnail
      // routes above (re-set an avatar near the 300MB cap indefinitely, no cleanup). profiles is
      // keyed by display name, not an authenticated account, so ws.profile.avatarUrl (this
      // connection's own live view, captured before it's overwritten below) is the only "old value"
      // available here — same last-write-wins model this route's profile row already accepts for
      // name/status.
      const oldAvatarUrl = ws.profile.avatarUrl;
      ws.profile.avatarUrl = avatarUrl;
      db.upsertProfile(ws.profile.name, { avatarUrl });
      if (avatarUrl !== oldAvatarUrl) deleteUploadFile(oldAvatarUrl);
      const payload = { type: 'profile-updated', name: ws.profile.name, avatarUrl, status: ws.profile.status };
      send(ws, payload);
      if (ws.room) broadcastRoom(ws.room, payload, ws);
      return;
    }

    if (msg.type === 'set-status') {
      if (isWsMsgRateLimited(ws)) return;
      const status = String(msg.status || '').slice(0, 60).trim() || null;
      ws.profile.status = status;
      db.upsertProfile(ws.profile.name, { status });
      const payload = { type: 'profile-updated', name: ws.profile.name, avatarUrl: ws.profile.avatarUrl, status };
      send(ws, payload);
      if (ws.room) broadcastRoom(ws.room, payload, ws);
      return;
    }

    // Renaming your own display name — works identically whether you're a guest or signed in,
    // since both use ws.profile.name as their in-room identity (an account's login username,
    // changed separately via POST /account/username, is a different thing entirely). ws.profile
    // is mutated in place rather than replaced so every closure that already captured it (room
    // membership matching, kick/mute target lookups) keeps working with no other changes needed.
    if (msg.type === 'set-name') {
      const newName = String(msg.name || '').slice(0, 30).trim();
      if (!newName) {
        send(ws, { type: 'error', message: 'Name cannot be empty' });
        return;
      }
      if (newName === ws.profile.name) {
        send(ws, { type: 'name-updated', name: newName });
        return;
      }
      // Placed after the no-op "same name" short-circuit above (nothing to throttle there — no
      // write, no broadcast) but before the duplicate-name scan and the actual rename, so a
      // rate-limited request doesn't pay for either.
      if (isWsMsgRateLimited(ws)) return;
      if (ws.room) {
        const room = rooms.get(ws.room);
        if (room) {
          for (const c of room.clients) {
            if (c !== ws && c.profile && c.profile.name === newName && !sameOwner(c, ws)) {
              send(ws, { type: 'error', message: 'Someone else in this room already has that name' });
              return;
            }
          }
        }
      }
      const oldName = ws.profile.name;
      ws.profile.name = newName;
      db.upsertProfile(newName, { avatarUrl: ws.profile.avatarUrl, status: ws.profile.status });
      // Found by a room-host/moderation-powers audit: for a signed-in host, renameRoomHostIfMatches'
      // accountId branch updates every room that account hosts (not just ws.room), so this call must
      // run even when the renaming connection isn't currently sitting in any room at all — nesting
      // it inside `if (ws.room)` (as it used to be) silently skipped updating host_name for every
      // OTHER room that account hosts, leaving those rooms pointing at a stale display name (locking
      // the real host out of a room they created just by renaming while elsewhere, and leaving that
      // room's host slot squattable by name in the meantime). A guest (no accountId) has no identity
      // to key off outside ws.room anyway, so passing `ws.room || null` is a safe no-op for them when
      // they have no current room.
      db.renameRoomHostIfMatches(ws.room || null, oldName, newName, ws.accountId || null);
      if (ws.room) {
        const room = rooms.get(ws.room);
        if (ws.accountId) db.renamePersistentMuteName(ws.room, ws.accountId, newName);
        if (room && room.muted && room.muted.has(oldName)) {
          room.muted.delete(oldName);
          room.muted.add(newName);
        }
      }
      send(ws, { type: 'name-updated', oldName, name: newName });
      if (ws.room) {
        broadcastRoom(ws.room, { type: 'system', text: `${oldName} is now known as ${newName}`, at: Date.now() }, ws);
        broadcastRoom(ws.room, { type: 'presence', users: roomUsers(ws.room) });
      }
      return;
    }

    if (msg.type === 'rename-room' && ws.room) {
      // Host-only, but the flood cost lands on every room on the server (synchronous DB write
      // blocks the shared event loop), not just the attacker's own — same reasoning as
      // resolveModerationTarget's identical guard just above.
      if (isWsMsgRateLimited(ws)) return;
      const dbRoom = db.getRoom(ws.room);
      if (!isRoomHost(dbRoom, ws)) return;
      const name = String(msg.name || '').slice(0, 50).trim() || null;
      db.upsertRoom(ws.room, name);
      broadcastRoom(ws.room, { type: 'room-renamed', name });
      return;
    }

    if (msg.type === 'set-room-pin' && ws.room) {
      if (isWsMsgRateLimited(ws)) return; // see rename-room's comment on this same guard
      const dbRoom = db.getRoom(ws.room);
      if (!isRoomHost(dbRoom, ws)) return;
      const pin = String(msg.pin || '').slice(0, 12).trim() || null;
      db.setRoomPin(ws.room, pin);
      send(ws, { type: 'room-pin-updated', pinRequired: !!pin });
      return;
    }

    if (msg.type === 'set-wallpaper' && ws.room) {
      if (isWsMsgRateLimited(ws)) return; // see rename-room's comment on this same guard
      const dbRoom = db.getRoom(ws.room);
      if (!isRoomHost(dbRoom, ws)) return;
      // Same tracker-link gap set-avatar had (fixed earlier this session): the real UI only ever
      // sends back its own /upload result, but nothing server-side enforced that — a raw WS client
      // could set any external URL, loaded as a real background-image for every room member.
      const rawUrl = typeof msg.url === 'string' ? msg.url.slice(0, 500) : null;
      const url = rawUrl && rawUrl.startsWith('/uploads/') ? rawUrl : null;
      // GIF and video wallpapers are a Power Creator/Studio perk — checked against the host's own
      // account, since only the host can set one.
      if (url && /\.(gif|mp4|webm|mov|ogv)$/i.test(url) && !perksFor(ws.accountId, ws.guestPass).animatedWallpaper) {
        send(ws, { type: 'premium-required', message: 'Animated and video wallpapers come with Power Creator and Studio.' });
        return;
      }
      claimUpload(url);
      db.setWallpaper(ws.room, url);
      broadcastRoom(ws.room, { type: 'wallpaper-updated', url });
      return;
    }

    // Profile card for someone in the current room (tap their name/avatar).
    if (msg.type === 'get-profile-card' && ws.room) {
      const now = Date.now();
      if (now - (ws.lastProfileCardAt || 0) < 300) return;
      ws.lastProfileCardAt = now;
      const name = String(msg.name || '').slice(0, 60);
      const room = rooms.get(ws.room);
      if (!name || !room) return;
      let accountId = null;
      let online = false;
      for (const c of room.clients) {
        if (c.profile && c.profile.name === name) { online = true; if (c.accountId) accountId = c.accountId; }
      }
      if (!accountId && room.recentAccountsByName) accountId = room.recentAccountsByName.get(name) || null;
      if (!accountId) accountId = db.getAccountIdForNameInRoom(ws.room, name);
      const profile = db.getProfile(name);
      const dbRoom = db.getRoom(ws.room);
      let account = null;
      if (accountId) {
        const a = db.getAccountById(accountId);
        if (a) {
          let friendStatus = 'none';
          if (ws.accountId === a.id) friendStatus = 'self';
          else if (ws.accountId) {
            if (db.isBlockedBetween(ws.accountId, a.id)) friendStatus = 'blocked';
            else {
              const f = db.getFriendshipBetween(ws.accountId, a.id);
              if (f && f.status === 'accepted') friendStatus = 'friends';
              else if (f && f.status === 'pending') friendStatus = f.requester_id === ws.accountId ? 'pending-out' : 'pending-in';
            }
          }
          account = { username: a.username, joinedAt: a.created_at, flair: db.accountFlair(a.id), badges: db.getAccountBadges(a.id), friendStatus, bio: friendStatus === 'blocked' ? null : a.bio || null, streak: db.getChatStreak(a.id), robux: (db.getRobux(a.id) || {}).balance || 0, birthday: friendStatus === 'blocked' ? null : a.birthday || null, birthdayToday: !!a.birthday && a.birthday === todayMMDD() };
        }
      }
      send(ws, {
        type: 'profile-card',
        name,
        avatarUrl: profile ? profile.avatar_url || profile.avatarUrl || null : null,
        status: profile ? profile.status || null : null,
        online,
        isHost: !!dbRoom && (dbRoom.host_account_id ? !!accountId && dbRoom.host_account_id === accountId : dbRoom.host_name === name),
        isCohost: !!(accountId && db.isRoomCohost(ws.room, accountId)),
        account,
        gameRanks: roomGameRanks(ws.room, name),
      });
      return;
    }

    // ---- Room events: anyone in the room can schedule one; the host or its creator can cancel it.
    if (msg.type === 'create-event' && ws.room) {
      if (isWsMsgRateLimited(ws)) {
        send(ws, { type: 'error', message: 'You are doing that too fast — slow down a bit.' });
        return;
      }
      const evRoom = rooms.get(ws.room);
      if (evRoom && evRoom.muted && evRoom.muted.has(ws.profile.name)) {
        send(ws, { type: 'error', message: 'You have been muted in this room' });
        return;
      }
      const title = String(msg.title || '').slice(0, 80).trim();
      const description = String(msg.description || '').slice(0, 500).trim();
      const startsAt = Math.floor(Number(msg.startsAt));
      const now = Date.now();
      if (!title) {
        send(ws, { type: 'error', message: 'Give the event a name' });
        return;
      }
      if (!Number.isFinite(startsAt) || startsAt < now - 60 * 1000 || startsAt > now + EVENT_MAX_AHEAD_MS) {
        send(ws, { type: 'error', message: 'Pick a start time in the future (up to a year ahead)' });
        return;
      }
      if (db.countUpcomingRoomEvents(ws.room) >= ROOM_EVENTS_MAX) {
        send(ws, { type: 'error', message: `This room already has ${ROOM_EVENTS_MAX} upcoming events` });
        return;
      }
      const id = crypto.randomUUID();
      db.insertRoomEvent({
        id, roomCode: ws.room, title, description, startsAt,
        createdByName: ws.profile.name, createdByAccount: ws.accountId || null, createdAt: now,
        // Created less than 15 minutes ahead: skip the "starts in 15 min" reminder.
        reminderStage: startsAt - now <= 15 * 60 * 1000 ? 1 : 0,
      });
      db.setRoomEventRsvp(id, ws.profile.name, ws.accountId, true);
      broadcastRoom(ws.room, { type: 'events-updated', events: db.getUpcomingRoomEvents(ws.room), created: { title, by: ws.profile.name } });
      return;
    }

    if (msg.type === 'rsvp-event' && ws.room) {
      if (isWsMsgRateLimited(ws)) return;
      const ev = db.getRoomEvent(String(msg.id || ''));
      if (!ev || ev.room_code !== ws.room) return;
      db.setRoomEventRsvp(ev.id, ws.profile.name, ws.accountId, !!msg.going);
      broadcastRoom(ws.room, { type: 'events-updated', events: db.getUpcomingRoomEvents(ws.room) });
      return;
    }

    if (msg.type === 'delete-event' && ws.room) {
      if (isWsMsgRateLimited(ws)) return;
      const ev = db.getRoomEvent(String(msg.id || ''));
      if (!ev || ev.room_code !== ws.room) return;
      const isCreator = ev.created_by_account ? ev.created_by_account === ws.accountId : ev.created_by_name === ws.profile.name;
      if (!isCreator && !isRoomMod(db.getRoom(ws.room), ws)) return;
      db.deleteRoomEvent(ev.id);
      broadcastRoom(ws.room, { type: 'events-updated', events: db.getUpcomingRoomEvents(ws.room), cancelled: { title: ev.title, by: ws.profile.name } });
      return;
    }

    // Custom room emojis: the host uploads a small image through /upload, then names it here.
    if (msg.type === 'add-room-emoji' && ws.room) {
      if (isWsMsgRateLimited(ws)) return;
      const dbRoom = db.getRoom(ws.room);
      if (!isRoomHost(dbRoom, ws)) return;
      const name = String(msg.name || '').trim().toLowerCase().replace(/^:|:$/g, '');
      const url = typeof msg.url === 'string' ? msg.url : '';
      if (!ROOM_EMOJI_NAME_RE.test(name)) {
        send(ws, { type: 'error', message: 'Emoji names are 2-20 letters, numbers or _ (like party_cat)' });
        return;
      }
      if (!/^\/uploads\/[^/]+\.(png|gif|webp|jpe?g)$/i.test(url)) {
        send(ws, { type: 'error', message: 'Emojis must be a PNG, GIF, WEBP or JPG image' });
        return;
      }
      let size = Infinity;
      try { size = fs.statSync(path.join(__dirname, 'public', url)).size; } catch {}
      if (size > ROOM_EMOJI_MAX_BYTES) {
        send(ws, { type: 'error', message: 'That image is too big for an emoji (max 512 KB)' });
        return;
      }
      const existing = db.getRoomEmojis(ws.room);
      if (existing.length >= ROOM_EMOJI_MAX && !existing.some((e) => e.name === name)) {
        send(ws, { type: 'error', message: `This room already has the max of ${ROOM_EMOJI_MAX} emojis` });
        return;
      }
      claimUpload(url);
      db.addRoomEmoji(ws.room, name, url, ws.profile.name);
      broadcastRoom(ws.room, { type: 'room-emojis-updated', emojis: db.getRoomEmojis(ws.room), added: name });
      return;
    }

    if (msg.type === 'remove-room-emoji' && ws.room) {
      if (isWsMsgRateLimited(ws)) return;
      const dbRoom = db.getRoom(ws.room);
      if (!isRoomHost(dbRoom, ws)) return;
      db.removeRoomEmoji(ws.room, String(msg.name || ''));
      broadcastRoom(ws.room, { type: 'room-emojis-updated', emojis: db.getRoomEmojis(ws.room) });
      return;
    }

    // /remind: personal reminders, delivered even if the tab was closed (push).
    if ((msg.type === 'set-reminder' || msg.type === 'list-reminders' || msg.type === 'clear-reminders') && ws.profile) {
      if (isWsMsgRateLimited(ws)) {
        send(ws, { type: 'error', message: 'Slow down a bit.' });
        return;
      }
      if (!ws.accountId && !ws.room) {
        send(ws, { type: 'error', message: 'Join a room or sign in to use reminders' });
        return;
      }
      const owner = [ws.accountId || null, ws.profile.name, ws.room || null];
      if (msg.type === 'set-reminder') {
        const text = String(msg.text || '').slice(0, 200).trim();
        const inMs = Math.floor(Number(msg.inMs));
        if (!text || !Number.isFinite(inMs) || inMs < 10 * 1000 || inMs > REMINDER_MAX_MS) {
          send(ws, { type: 'error', message: 'Reminders can be from 10 seconds to 30 days away' });
          return;
        }
        if (db.listReminders(...owner).length >= REMINDERS_MAX) {
          send(ws, { type: 'error', message: `You already have ${REMINDERS_MAX} reminders — /reminders clear to remove them` });
          return;
        }
        const r = { id: crypto.randomUUID(), accountId: owner[0], name: owner[1], roomCode: owner[2], text, dueAt: Date.now() + inMs, createdAt: Date.now() };
        db.insertReminder(r);
        send(ws, { type: 'reminder-set', text, dueAt: r.dueAt });
      } else if (msg.type === 'list-reminders') {
        send(ws, { type: 'reminders-list', reminders: db.listReminders(...owner) });
      } else {
        send(ws, { type: 'reminders-cleared', count: db.clearReminders(...owner) });
      }
      return;
    }

    // Invite links (host only).
    if ((msg.type === 'create-invite' || msg.type === 'list-invites' || msg.type === 'delete-invite') && ws.room) {
      if (isWsMsgRateLimited(ws)) return;
      const dbRoom = db.getRoom(ws.room);
      if (!isRoomHost(dbRoom, ws)) return;
      if (msg.type === 'create-invite') {
        const live = db.listRoomInvites(ws.room).filter((i) => !i.expiresAt || i.expiresAt > Date.now());
        if (live.length >= INVITES_MAX) {
          send(ws, { type: 'error', message: `This room already has ${INVITES_MAX} active invite links — delete one first` });
          return;
        }
        const expiresIn = INVITE_EXPIRY_OPTIONS.includes(+msg.expiresIn) ? +msg.expiresIn : 24 * 60 * 60;
        const maxUses = INVITE_USE_OPTIONS.includes(+msg.maxUses) ? +msg.maxUses : 0;
        db.createRoomInvite({
          token: crypto.randomBytes(12).toString('hex'), roomCode: ws.room, createdBy: ws.profile.name,
          createdAt: Date.now(), expiresAt: expiresIn ? Date.now() + expiresIn * 1000 : null, maxUses,
        });
      } else if (msg.type === 'delete-invite') {
        const inv = db.getRoomInvite(String(msg.token || ''));
        if (inv && inv.room_code === ws.room) db.deleteRoomInvite(inv.token);
      }
      send(ws, { type: 'invites-list', invites: db.listRoomInvites(ws.room), created: msg.type === 'create-invite' });
      return;
    }

    if (msg.type === 'set-disappearing' && ws.room) {
      if (isWsMsgRateLimited(ws)) return;
      const dbRoom = db.getRoom(ws.room);
      if (!isRoomHost(dbRoom, ws)) return;
      const seconds = DISAPPEAR_OPTIONS.includes(+msg.seconds) ? +msg.seconds : 0;
      db.setDisappearAfter(ws.room, seconds);
      broadcastRoom(ws.room, { type: 'disappearing-updated', seconds, by: ws.profile.name });
      if (seconds) expireMessagesInRoom(ws.room, seconds);
      return;
    }

    if (msg.type === 'set-word-filter' && ws.room) {
      if (isWsMsgRateLimited(ws)) return;
      const dbRoom = db.getRoom(ws.room);
      if (!isRoomHost(dbRoom, ws)) return;
      const raw = Array.isArray(msg.words) ? msg.words : String(msg.words || '').split(/[,\n]/);
      const words = [...new Set(raw.map((w) => String(w || '').trim().toLowerCase().slice(0, 30)).filter(Boolean))].slice(0, 200);
      db.setWordFilter(ws.room, !!msg.useDefault, words);
      broadcastRoom(ws.room, { type: 'word-filter-updated', useDefault: !!msg.useDefault, count: words.length, by: ws.profile.name });
      send(ws, { type: 'word-filter-settings', useDefault: !!msg.useDefault, words });
      db.addModLog(ws.room, ws.profile.name, 'word-filter');
      return;
    }

    if (msg.type === 'set-slow-mode' && ws.room) {
      if (isWsMsgRateLimited(ws)) return;
      const dbRoom = db.getRoom(ws.room);
      if (!isRoomMod(dbRoom, ws)) return;
      const seconds = SLOW_MODE_OPTIONS.includes(+msg.seconds) ? +msg.seconds : 0;
      db.setSlowMode(ws.room, seconds);
      db.addModLog(ws.room, ws.profile.name, 'slow-mode', null, seconds ? `${seconds}s` : 'off');
      const room = rooms.get(ws.room);
      if (room) room.slowLast = new Map();
      broadcastRoom(ws.room, { type: 'slow-mode-updated', seconds, by: ws.profile.name });
      return;
    }

    if ((msg.type === 'schedule-message' || msg.type === 'list-scheduled' || msg.type === 'cancel-scheduled') && ws.room) {
      if (isWsMsgRateLimited(ws)) return;
      const acct = ws.accountId || null;
      if (msg.type === 'schedule-message') {
        const text = String(msg.text || '').slice(0, 2000).trim();
        const sendAt = Math.round(Number(msg.sendAt));
        const now = Date.now();
        if (!text) return;
        if (!Number.isFinite(sendAt) || sendAt < now + 30 * 1000 || sendAt > now + SCHEDULE_MAX_AHEAD_MS) {
          send(ws, { type: 'error', message: 'Pick a time between 1 minute and 30 days from now' });
          return;
        }
        if (db.listScheduledMessages(ws.room, acct, ws.profile.name).length >= SCHEDULE_MAX_PENDING) {
          send(ws, { type: 'error', message: `You can have up to ${SCHEDULE_MAX_PENDING} scheduled messages in a room` });
          return;
        }
        db.addScheduledMessage({ id: crypto.randomUUID(), roomCode: ws.room, name: ws.profile.name, accountId: acct, text, sendAt, createdAt: now });
      } else if (msg.type === 'cancel-scheduled') {
        db.deleteScheduledMessage(String(msg.id || ''), ws.room, acct, ws.profile.name);
      }
      send(ws, { type: 'scheduled-list', items: db.listScheduledMessages(ws.room, acct, ws.profile.name), action: msg.type });
      return;
    }

    // Voice/private calls ask for a relay credential right before connecting. Needs a joined
    // room (not just any socket), same per-account/IP limit as Scorpture's HTTP route.
    if (msg.type === 'get-turn' && ws.room) {
      const key = ws.accountId || `ip:${ws._ip || 'unknown'}`;
      if (isTurnCredentialRateLimited(key)) { send(ws, { type: 'turn-credential', iceServer: null }); return; }
      mintTurnCredential().then((cred) => {
        send(ws, { type: 'turn-credential', iceServer: cred ? { urls: cred.urls, username: cred.username, credential: cred.credential } : null });
      });
      return;
    }

    if (msg.type === 'set-room-notify' && ws.room) {
      if (isWsMsgRateLimited(ws)) return;
      const mode = ['all', 'mentions', 'off'].includes(msg.mode) ? msg.mode : 'all';
      let until = Math.round(Number(msg.until) || 0);
      if (until && (until < Date.now() || until > Date.now() + 366 * 24 * 60 * 60 * 1000)) until = 0;
      const ep = typeof msg.endpoint === 'string' && msg.endpoint.startsWith('https://') && msg.endpoint.length < 1000 ? msg.endpoint : null;
      const keys = [ws.accountId ? `acct:${ws.accountId}` : null, ep ? `ep:${ep}` : null].filter(Boolean);
      for (const key of keys) {
        if (mode === 'all') roomNotifyPrefs.delete(`${key}|${ws.room}`);
        else roomNotifyPrefs.set(`${key}|${ws.room}`, { mode, until });
        db.saveRoomNotifyPref(key, ws.room, mode, until);
      }
      send(ws, { type: 'room-notify-updated', mode, until });
      return;
    }

    // Unread counts for the room picker's "recent rooms" chips. PIN rooms are skipped (no leaking
    // activity to someone who only knows the code).
    if (msg.type === 'recent-unread' && ws.profile) {
      if (isWsMsgRateLimited(ws)) return;
      const codes = Array.isArray(msg.codes) ? msg.codes.slice(0, 20).map((c) => String(c).toUpperCase().slice(0, 10)) : [];
      const counts = {};
      const online = {};
      for (const c of codes) {
        const r = db.getRoom(c);
        if (!r || r.pin_required) continue;
        const n = db.countUnreadSince(c, ws.profile.name);
        if (n) counts[c] = n;
        const live = rooms.get(c);
        if (live && live.clients.size) online[c] = live.clients.size;
      }
      send(ws, { type: 'recent-unread', counts, online });
      return;
    }

    if (msg.type === 'set-birthday') {
      if (!ws.accountId || isWsMsgRateLimited(ws)) return;
      let mmdd = null;
      const month = Math.floor(+msg.month), day = Math.floor(+msg.day);
      if (month >= 1 && month <= 12 && day >= 1 && day <= new Date(2024, month, 0).getDate()) mmdd = `${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      db.setAccountBirthday(ws.accountId, mmdd);
      send(ws, { type: 'birthday-updated', birthday: mmdd });
      return;
    }

    if (msg.type === 'set-bio') {
      if (!ws.accountId || isWsMsgRateLimited(ws)) return;
      const bio = String(msg.bio || '').replace(/\s+\n/g, '\n').slice(0, 300).trim() || null;
      db.setAccountBio(ws.accountId, bio);
      send(ws, { type: 'bio-updated', bio });
      return;
    }

    // 📝 Room notes: anyone in the room can read; anyone who could post can edit (so muted people
    // and, in hosts-only rooms, non-hosts can't). Saves carry the version they started from.
    if (msg.type === 'get-notes' && ws.room) {
      if (isWsMsgRateLimited(ws)) return;
      const dbRoom = db.getRoom(ws.room);
      const room = rooms.get(ws.room);
      const canEdit = !(room && room.muted && room.muted.has(ws.profile.name)) && !(dbRoom && dbRoom.hosts_only && !isRoomMod(dbRoom, ws));
      send(ws, { type: 'notes', ...db.getRoomNotes(ws.room), canEdit });
      return;
    }
    if (msg.type === 'save-notes' && ws.room) {
      if (isWsMsgRateLimited(ws)) return;
      const dbRoom = db.getRoom(ws.room);
      const room = rooms.get(ws.room);
      if (room && room.muted && room.muted.has(ws.profile.name)) { send(ws, { type: 'error', message: 'You have been muted in this room' }); return; }
      if (dbRoom && dbRoom.hosts_only && !isRoomMod(dbRoom, ws)) { send(ws, { type: 'error', message: 'Only the host and co-hosts can edit notes in this room' }); return; }
      const text = applyWordFilter(dbRoom, String(msg.text || '').slice(0, ROOM_NOTES_MAX));
      const result = db.saveRoomNotes(ws.room, text, ws.profile.name, Number(msg.baseVersion) || 0, msg.force === true);
      if (!result.ok) { send(ws, { type: 'notes-conflict', ...result.notes }); return; }
      send(ws, { type: 'notes-saved', ...result.notes });
      broadcastRoom(ws.room, { type: 'notes-updated', version: result.notes.version, updatedBy: ws.profile.name, at: result.notes.updatedAt });
      // a short note in the chat, at most once every 2 minutes per room
      if (room && (!room.notesAnnouncedAt || Date.now() - room.notesAnnouncedAt > 2 * 60 * 1000)) {
        room.notesAnnouncedAt = Date.now();
        broadcastRoom(ws.room, { type: 'system', text: `📝 ${ws.profile.name} updated the room notes (☰ menu → Room notes)`, at: Date.now() });
      }
      return;
    }

    if (msg.type === 'get-room-stats' && ws.room) {
      if (isWsMsgRateLimited(ws)) return;
      send(ws, { type: 'room-stats', code: ws.room, ...db.getRoomStats(ws.room) });
      return;
    }

    // Mentions inbox: @you / @everyone in the last 30 days. Only rooms you've actually been in —
    // your account's recent rooms (so PIN rooms you got into count) plus the one you're in now.
    if (msg.type === 'get-mentions' && ws.profile) {
      if (isWsMsgRateLimited(ws)) return;
      const codes = new Set(ws.room ? [ws.room] : []);
      if (ws.accountId) for (const r of db.getAccountRecentRooms(ws.accountId, 30)) codes.add(r.code);
      const allowed = [...codes].filter((c) => !db.isBannedFromRoom(c, ws.accountId, ws.profile.name));
      const rows = db.findMentions(allowed, ws.profile.name, Date.now() - 30 * 24 * 60 * 60 * 1000)
        .filter((m) => m.isReplyToMe || textMentions(m.text, ws.profile.name))
        .slice(0, 40)
        .map((m) => ({ ...m, text: String(m.text).slice(0, 300) }));
      send(ws, { type: 'mentions', mentions: rows });
      return;
    }

    // Room icon: one emoji (a few code points for flags/skin tones/ZWJ sequences), no letters.
    if (msg.type === 'get-recent-visitors' && ws.room) {
      if (isWsMsgRateLimited(ws)) return;
      const room = rooms.get(ws.room);
      const here = new Set(room ? [...room.clients].map((c) => c.profile && c.profile.name) : []);
      const visitors = db.getRecentRoomVisitors(ws.room, Date.now() - 7 * 24 * 60 * 60 * 1000)
        .filter((v) => !here.has(v.name)).slice(0, 20);
      send(ws, { type: 'recent-visitors', visitors });
      return;
    }

    if (msg.type === 'set-room-topic' && ws.room) {
      if (isWsMsgRateLimited(ws)) return;
      const dbRoom = db.getRoom(ws.room);
      if (!isRoomHost(dbRoom, ws)) return;
      const topic = applyWordFilter(dbRoom, String(msg.topic || '').replace(/\s+/g, ' ').trim().slice(0, 120)) || null;
      if (topic && dbRoom.listed && !isCleanPublicName(topic)) {
        send(ws, { type: 'error', message: 'This room is in Public rooms, so its description has to be family-friendly' });
        return;
      }
      db.setRoomTopic(ws.room, topic);
      broadcastRoom(ws.room, { type: 'room-topic-updated', topic, by: ws.profile.name });
      return;
    }

    if (msg.type === 'set-room-icon' && ws.room) {
      if (isWsMsgRateLimited(ws)) return;
      const dbRoom = db.getRoom(ws.room);
      if (!isRoomHost(dbRoom, ws)) return;
      const raw = String(msg.icon || '').trim();
      const icon = raw && [...raw].length <= 8 && /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(raw) && !/[\p{L}\p{N}<>]/u.test(raw.replace(/[\u{1F1E6}-\u{1F1FF}]/gu, '')) ? raw : null;
      if (raw && !icon) { send(ws, { type: 'error', message: 'Pick a single emoji for the room icon' }); return; }
      db.setRoomIcon(ws.room, icon);
      broadcastRoom(ws.room, { type: 'room-icon-updated', icon });
      return;
    }

    if (msg.type === 'set-accent' && ws.room) {
      if (isWsMsgRateLimited(ws)) return;
      const dbRoom = db.getRoom(ws.room);
      if (!isRoomHost(dbRoom, ws)) return;
      const accent = ROOM_ACCENTS.includes(msg.accent) ? msg.accent : null;
      db.setRoomAccent(ws.room, accent);
      broadcastRoom(ws.room, { type: 'accent-updated', accent, by: ws.profile.name });
      return;
    }

    if (msg.type === 'get-mod-log' && ws.room) {
      if (isWsMsgRateLimited(ws)) return;
      if (!isRoomMod(db.getRoom(ws.room), ws)) return;
      send(ws, { type: 'mod-log', entries: db.getModLog(ws.room) });
      return;
    }

    if (msg.type === 'get-my-stickers' || msg.type === 'add-my-sticker' || msg.type === 'remove-my-sticker') {
      if (!ws.accountId) { send(ws, { type: 'my-stickers', stickers: [], signedOut: true }); return; }
      if (isWsMsgRateLimited(ws)) return;
      if (msg.type !== 'get-my-stickers') {
        const url = String(msg.url || '');
        if (!/^\/uploads\/[A-Za-z0-9._-]+\.(webp|png|jpg|gif)$/.test(url)) return;
        if (msg.type === 'add-my-sticker') {
          if (!fs.existsSync(path.join(__dirname, 'public', url))) return;
          if (db.getAccountStickers(ws.accountId).length >= MAX_MY_STICKERS) {
            send(ws, { type: 'error', message: `You can keep up to ${MAX_MY_STICKERS} stickers — remove one first (right-click / long-press it)` });
            return;
          }
          claimUpload(url);
          db.addAccountSticker(ws.accountId, url);
        } else {
          db.removeAccountSticker(ws.accountId, url);
        }
      }
      send(ws, { type: 'my-stickers', stickers: db.getAccountStickers(ws.accountId) });
      return;
    }

    // 🏆 Room champions: top 3 of every game's leaderboard in this room.
    if (msg.type === 'get-room-champions' && ws.room) {
      if (isWsMsgRateLimited(ws)) return;
      const byGame = {};
      for (const r of db.getRoomLeaderboardAll(ws.room)) {
        (byGame[r.game] = byGame[r.game] || []);
        if (byGame[r.game].length < 3) byGame[r.game].push({ name: r.name, score: r.score });
      }
      send(ws, { type: 'room-champions', games: byGame });
      return;
    }

    // 🌍 Public room list: the host can list a named, PIN-free room so anyone can find it.
    if (msg.type === 'set-listed' && ws.room) {
      if (isWsMsgRateLimited(ws)) return;
      const dbRoom = db.getRoom(ws.room);
      if (!isRoomHost(dbRoom, ws)) return;
      const on = !!msg.on;
      if (on) {
        const problem = !dbRoom.name ? 'Give the room a name first (Room settings → rename).'
          : dbRoom.pin_required ? 'Rooms with a PIN can\'t be listed publicly.'
            : !isCleanPublicName(dbRoom.name) ? 'That room name can\'t be listed publicly.' : null;
        if (problem) { send(ws, { type: 'listed-updated', on: false, error: problem }); return; }
      }
      db.setRoomListed(ws.room, on);
      db.addModLog(ws.room, ws.profile.name, 'public-list', null, on ? 'on' : 'off');
      broadcastRoom(ws.room, { type: 'listed-updated', on, by: ws.profile.name });
      return;
    }

    if (msg.type === 'get-public-rooms') {
      if (isWsMsgRateLimited(ws)) return;
      const list = db.getListedRooms()
        .filter((r) => isCleanPublicName(r.name))
        .map((r) => {
          const live = rooms.get(r.code);
          return { code: r.code, name: r.name, icon: r.icon || null, topic: r.topic && isCleanPublicName(r.topic) ? r.topic : null, online: live ? live.clients.size : 0, lastActiveAt: r.lastActiveAt };
        })
        .sort((a, b) => b.online - a.online || b.lastActiveAt - a.lastActiveAt)
        .slice(0, 30);
      send(ws, { type: 'public-rooms', rooms: list });
      return;
    }

    if (msg.type === 'set-hosts-only' && ws.room) {
      if (isWsMsgRateLimited(ws)) return;
      const dbRoom = db.getRoom(ws.room);
      if (!isRoomHost(dbRoom, ws)) return;
      const on = !!msg.on;
      db.setHostsOnly(ws.room, on);
      db.addModLog(ws.room, ws.profile.name, 'announcement-only', null, on ? 'on' : 'off');
      broadcastRoom(ws.room, { type: 'hosts-only-updated', on, by: ws.profile.name });
      return;
    }

    // Auto-away: the client says when you've gone idle / come back; shown as 🌙 in the online list.
    if (msg.type === 'set-away' && ws.room) {
      const away = !!msg.away;
      if (!!ws.profile.away === away) return;
      const now = Date.now();
      if (ws.lastAwayChange && now - ws.lastAwayChange < 2000) return;
      ws.lastAwayChange = now;
      ws.profile.away = away;
      broadcastRoom(ws.room, { type: 'presence', users: roomUsers(ws.room) });
      return;
    }

    if ((msg.type === 'add-cohost' || msg.type === 'remove-cohost') && ws.room) {
      if (isWsMsgRateLimited(ws)) return;
      const dbRoom = db.getRoom(ws.room);
      if (!isRoomHost(dbRoom, ws)) return;
      const room = rooms.get(ws.room);
      if (msg.type === 'add-cohost') {
        const targetName = String(msg.name || '').trim();
        const target = room && [...room.clients].find((c) => c.profile && c.profile.name === targetName);
        if (!target || target === ws) return;
        if (!target.accountId) {
          send(ws, { type: 'error', message: `${targetName} needs to be signed in to an account to be a co-host` });
          return;
        }
        if (dbRoom.host_account_id && target.accountId === dbRoom.host_account_id) return;
        if (!db.isRoomCohost(ws.room, target.accountId) && db.countRoomCohosts(ws.room) >= MAX_COHOSTS) {
          send(ws, { type: 'error', message: `A room can have up to ${MAX_COHOSTS} co-hosts` });
          return;
        }
        db.addRoomCohost(ws.room, target.accountId, targetName, ws.profile.name);
        db.addModLog(ws.room, ws.profile.name, 'add-cohost', targetName);
        broadcastRoom(ws.room, { type: 'system', text: `${ws.profile.name} made ${targetName} a co-host`, at: Date.now() });
      } else {
        const targetName = String(msg.name || '').trim();
        const row = db.getRoomCohosts(ws.room).find((c) => c.name === targetName);
        const live = room && [...room.clients].find((c) => c.profile && c.profile.name === targetName && c.accountId);
        const acct = (live && live.accountId) || (row && row.accountId);
        if (!acct || !db.isRoomCohost(ws.room, acct)) return;
        db.removeRoomCohost(ws.room, acct);
        db.addModLog(ws.room, ws.profile.name, 'remove-cohost', targetName);
        broadcastRoom(ws.room, { type: 'system', text: `${targetName} is no longer a co-host`, at: Date.now() });
      }
      sendCohostsUpdate(ws.room);
      return;
    }

    if (msg.type === 'set-welcome' && ws.room) {
      if (isWsMsgRateLimited(ws)) return;
      const dbRoom = db.getRoom(ws.room);
      if (!isRoomHost(dbRoom, ws)) return;
      const text = String(msg.text || '').slice(0, 1000).trim() || null;
      db.setRoomWelcome(ws.room, text);
      broadcastRoom(ws.room, { type: 'welcome-updated', text });
      return;
    }

    if (msg.type === 'get-edit-history' && ws.room) {
      if (isWsMsgRateLimited(ws)) return;
      const messageId = String(msg.messageId || '');
      const target = messageId && db.getMessage(messageId);
      if (!target || target.room_code !== ws.room || target.deleted) return;
      // Only the author and the room's host/co-hosts — someone who edits out something they
      // posted by mistake (an address, a phone number) shouldn't have it readable by everyone.
      if (!ownsMessage(target, ws) && !isRoomMod(db.getRoom(ws.room), ws)) {
        send(ws, { type: 'error', message: 'Only the person who wrote it and the room hosts can see edit history' });
        return;
      }
      send(ws, { type: 'edit-history', messageId, current: target.text, versions: db.getMessageEdits(messageId) });
      return;
    }

    if (msg.type === 'set-announcement' && ws.room) {
      if (isWsMsgRateLimited(ws)) return; // see rename-room's comment on this same guard
      const dbRoom = db.getRoom(ws.room);
      if (!isRoomMod(dbRoom, ws)) return;
      const text = String(msg.text || '').slice(0, 200).trim() || null;
      db.setAnnouncement(ws.room, text);
      db.addModLog(ws.room, ws.profile.name, 'announcement', null, text || '(cleared)');
      broadcastRoom(ws.room, { type: 'announcement-updated', text });
      return;
    }

    // ---- Moderation: whoever created the room (host_name, set once at creation) can kick/mute.
    // Weak by design, same trust model as everything else here (no accounts to actually verify
    // identity) — this stops accidental/casual disruption, not a determined impersonator. ----
    if (msg.type === 'kick-user' && ws.room) {
      const modTarget = resolveModerationTarget(ws, msg);
      if (!modTarget) return;
      const { room, targetName } = modTarget;
      let targetAccountId = (room.recentAccountsByName && room.recentAccountsByName.get(targetName)) || null;
      for (const client of [...room.clients]) {
        if (client.profile && client.profile.name === targetName) {
          if (client.accountId) targetAccountId = client.accountId;
          send(client, { type: 'kicked', by: ws.profile.name });
          leaveRoom(client);
        }
      }
      db.addModLog(ws.room, ws.profile.name, 'kick', targetName);
      evictAccountFromRoomSessions(targetAccountId, ws.room);
      return;
    }

    if (msg.type === 'mute-user' && ws.room) {
      const modTarget = resolveModerationTarget(ws, msg);
      if (!modTarget) return;
      const { room, targetName } = modTarget;
      if (!room.muted) room.muted = new Set();
      room.muted.add(targetName);
      // If the target is signed in, also persist the mute by account_id — otherwise it's only
      // in-memory for this display name and evaporates the moment they rejoin under a new one.
      // Falls back to recentAccountsByName (populated on disconnect) if the target already left
      // by the time this runs — e.g. kick-then-ban, or the target closing the tab during the
      // client's confirm() prompt — so those common flows still produce a real account-linked,
      // rejoin-proof mute instead of a silently bypassable name-only one.
      const targetClient = [...room.clients].find((c) => c.profile && c.profile.name === targetName);
      const targetAccountId = (targetClient && targetClient.accountId)
        || (room.recentAccountsByName && room.recentAccountsByName.get(targetName))
        || null;
      if (targetAccountId) {
        db.addPersistentMute(ws.room, targetAccountId, targetName, ws.profile.name);
      }
      db.addModLog(ws.room, ws.profile.name, 'mute', targetName);
      broadcastRoom(ws.room, { type: 'user-muted', name: targetName });
      // Without this, the host's own mute button never flipped to "unmute" until some unrelated
      // event (someone else joining/leaving) happened to trigger the next presence refresh —
      // roomUsers()'s new `muted` field is otherwise correct but stale until then.
      broadcastRoom(ws.room, { type: 'presence', users: roomUsers(ws.room) });
      return;
    }

    if (msg.type === 'unmute-user' && ws.room) {
      if (isWsMsgRateLimited(ws)) return; // see rename-room's comment on this same guard
      const dbRoom = db.getRoom(ws.room);
      if (!isRoomMod(dbRoom, ws)) return;
      const targetName = String(msg.name || '').trim();
      const room = rooms.get(ws.room);
      if (room && room.muted) room.muted.delete(targetName);
      const targetClient = room && [...room.clients].find((c) => c.profile && c.profile.name === targetName);
      const targetAccountId = targetClient && targetClient.accountId
        ? targetClient.accountId
        : (db.getPersistentMuteByName(ws.room, targetName) || {}).target_account_id;
      if (targetAccountId) db.removePersistentMute(ws.room, targetAccountId);
      db.addModLog(ws.room, ws.profile.name, 'unmute', targetName);
      broadcastRoom(ws.room, { type: 'user-unmuted', name: targetName });
      broadcastRoom(ws.room, { type: 'presence', users: roomUsers(ws.room) });
      return;
    }

    // Anyone in a room can report a specific message or just a user, independent of host
    // status — the host-only kick/mute above only helps if the host happens to be watching;
    // this reaches an admin even when they're not. Logged, never auto-acted-on (same "a human
    // reviews it" shape as the self-healing error/patch pipeline) — see /admin/reports.
    if (msg.type === 'report' && ws.room) {
      const now = Date.now();
      ws.reportTimestamps = (ws.reportTimestamps || []).filter((t) => now - t < REPORT_WINDOW_MS);
      if (ws.reportTimestamps.length >= REPORT_MAX) return;
      ws.reportTimestamps.push(now);
      const targetName = String(msg.targetName || '').trim().slice(0, 30);
      if (!targetName || targetName === ws.profile.name) return;
      const messageId = msg.messageId ? String(msg.messageId).slice(0, 100) : null;
      let messageEntry = messageId ? db.getMessage(messageId) : null;
      // A client could supply any messageId, from any room — only trust it as this report's
      // quoted text if it actually belongs to the room being reported from.
      if (messageEntry && messageEntry.room_code !== ws.room) messageEntry = null;
      db.insertReport({
        id: crypto.randomUUID(),
        roomCode: ws.room,
        reporterName: ws.profile.name,
        reporterAccountId: ws.accountId || null,
        targetName,
        messageId,
        messageText: messageEntry ? messageEntry.text : null,
        reason: String(msg.reason || '').slice(0, 300).trim() || null,
      });
      pushAdminOnNewReport(ws.room, ws.profile.name, targetName);
      send(ws, { type: 'report-received' });
      return;
    }

    // Bans persist (room_bans, see db.js) unlike kick above, which only disconnects once —
    // see the room_bans table comment for the account-vs-name enforcement split.
    if (msg.type === 'ban-user' && ws.room) {
      const modTarget = resolveModerationTarget(ws, msg);
      if (!modTarget) return;
      const { room, targetName } = modTarget;
      const targetClient = [...room.clients].find((c) => c.profile && c.profile.name === targetName);
      // Same recentAccountsByName fallback as mute-user above, for the same reason: the target
      // is very often already disconnected by the time a ban is issued (kick-then-ban, or they
      // left mid-confirm()-prompt), and without this a signed-in target could trivially evade a
      // ban by rejoining under a new display name.
      const targetAccountId = (targetClient && targetClient.accountId)
        || (room.recentAccountsByName && room.recentAccountsByName.get(targetName))
        || null;
      db.banFromRoom(crypto.randomUUID(), ws.room, targetAccountId, targetName, ws.profile.name);
      if (targetClient) {
        send(targetClient, { type: 'kicked', by: ws.profile.name });
        leaveRoom(targetClient);
      }
      evictAccountFromRoomSessions(targetAccountId, ws.room);
      db.addModLog(ws.room, ws.profile.name, 'ban', targetName);
      broadcastRoom(ws.room, { type: 'user-banned', name: targetName });
      return;
    }

    if (msg.type === 'unban-user' && ws.room) {
      if (isWsMsgRateLimited(ws)) return; // see rename-room's comment on this same guard
      const dbRoom = db.getRoom(ws.room);
      if (!isRoomMod(dbRoom, ws)) return;
      const banId = String(msg.banId || '');
      if (!banId) return;
      const unbanned = db.getRoomBans(ws.room).find((b) => b.id === banId);
      db.unbanFromRoom(banId, ws.room);
      db.addModLog(ws.room, ws.profile.name, 'unban', unbanned ? (unbanned.targetName || unbanned.target_name || null) : null);
      send(ws, { type: 'bans-result', bans: db.getRoomBans(ws.room) });
      return;
    }

    if (msg.type === 'get-bans' && ws.room) {
      const dbRoom = db.getRoom(ws.room);
      if (!isRoomMod(dbRoom, ws)) return;
      send(ws, { type: 'bans-result', bans: db.getRoomBans(ws.room) });
      return;
    }

    if (msg.type === 'get-best-of' && ws.room) {
      if (isWsMsgRateLimited(ws)) return;
      send(ws, { type: 'best-of', code: ws.room, messages: db.getRoomBestOf(ws.room) });
      return;
    }

    if (msg.type === 'get-links' && ws.room) {
      if (isWsMsgRateLimited(ws)) return;
      send(ws, { type: 'links-result', links: db.getRoomLinks(ws.room) });
      return;
    }

    if (msg.type === 'get-media' && ws.room) {
      send(ws, { type: 'media-result', media: db.getRoomMedia(ws.room) });
      return;
    }

    if (msg.type === 'get-thread' && ws.room) {
      const messageId = String(msg.messageId || '');
      const root = db.getMessage(messageId);
      if (!root || root.room_code !== ws.room) return;
      send(ws, {
        type: 'thread-result',
        root: db.rowToHistoryEntry(root),
        replies: db.getThreadReplies(ws.room, messageId),
      });
      return;
    }

    if (msg.type === 'vote-poll' && ws.room) {
      // Same flood gate as its sibling content-mutating paths — re-voting rapidly on the same
      // poll (changing your own vote back and forth) broadcasts the full vote tally to the whole
      // room on every call, with no throttle before this.
      if (isWsMsgRateLimited(ws)) return;
      const messageId = String(msg.messageId || '');
      const target = db.getMessage(messageId);
      if (!target || target.room_code !== ws.room || target.media_type !== 'poll' || target.deleted) return;
      let poll;
      try { poll = JSON.parse(target.text); } catch { return; }
      const options = poll.options;
      const optionIndex = Math.floor(+msg.optionIndex);
      // Number.isInteger rejects NaN explicitly — without it, a non-numeric optionIndex (e.g. an
      // object/array/string) makes both bounds comparisons below false (NaN comparisons always
      // are), so the check never trips and NaN gets bound straight into the DB, where better-
      // sqlite3 silently stores it as SQL NULL instead of throwing — a corrupted-looking vote
      // broadcast to the whole room for an option that was never actually selected.
      if (!Array.isArray(options) || !Number.isInteger(optionIndex) || optionIndex < 0 || optionIndex >= options.length) return;
      const room = rooms.get(ws.room);
      if (!room) return;
      if (!pollIsOpen(poll)) {
        send(ws, { type: 'error', message: 'This poll has ended' });
        return;
      }
      if (poll.multi) db.togglePollMultiVote(messageId, ws.profile.name, optionIndex);
      else db.setPollVote(messageId, ws.profile.name, optionIndex);
      // Found by the poll-creation-UI audit: this used to be a single broadcastRoom call carrying
      // the raw per-voter name/optionIndex list to every room member — see attachPollVotes' own
      // comment above for why that leaked every voter's identity to everyone despite the UI only
      // ever showing aggregate results. Sent per-connection instead so each recipient gets the
      // same safe aggregate counts plus ONLY their own vote, never anyone else's.
      for (const client of room.clients) {
        if (client.readyState !== client.OPEN) continue;
        send(client, { type: 'poll-voted', messageId, ...pollStateFor(messageId, poll, client.profile.name) });
      }
      return;
    }

    // ☑️ Tick/untick a checklist item, or add a new one. Anyone in the room can.
    if ((msg.type === 'checklist-toggle' || msg.type === 'checklist-add') && ws.room) {
      if (isWsMsgRateLimited(ws)) return;
      const messageId = String(msg.messageId || '');
      const target = db.getMessage(messageId);
      if (!target || target.room_code !== ws.room || target.kind !== 'checklist' || target.deleted) return;
      const dbRoom = db.getRoom(ws.room);
      const liveRoom = rooms.get(ws.room);
      if (liveRoom && liveRoom.muted && liveRoom.muted.has(ws.profile.name)) return;
      if (dbRoom && dbRoom.hosts_only && !isRoomMod(dbRoom, ws)) { send(ws, { type: 'error', message: 'Only hosts can change things in this room' }); return; }
      let meta;
      try { meta = JSON.parse(target.meta); } catch { return; }
      if (!meta || !Array.isArray(meta.items)) return;
      if (msg.type === 'checklist-toggle') {
        const i = Math.floor(+msg.index);
        if (!Number.isInteger(i) || i < 0 || i >= meta.items.length) return;
        meta.items[i].d = meta.items[i].d ? null : ws.profile.name;
      } else {
        const t = applyWordFilter(dbRoom, String(msg.text || '').trim().slice(0, CHECKLIST_ITEM_MAX));
        if (!t) return;
        if (meta.items.length >= CHECKLIST_MAX_ITEMS) { send(ws, { type: 'error', message: `A checklist can have up to ${CHECKLIST_MAX_ITEMS} items` }); return; }
        meta.items.push({ t, d: null, by: ws.profile.name });
      }
      db.setMessageMeta(messageId, meta);
      const room = rooms.get(ws.room);
      const entry = room && room.history.find((m) => m.id === messageId);
      if (entry) entry.meta = meta;
      broadcastRoom(ws.room, { type: 'checklist-updated', messageId, meta, by: ws.profile.name });
      return;
    }

    if ((msg.type === 'watch-join' || msg.type === 'watch-control' || msg.type === 'watch-leave') && ws.room) {
      const messageId = String(msg.messageId || '');
      const room = rooms.get(ws.room);
      if (!room) return;
      if (msg.type === 'watch-leave') {
        if (ws.watching === messageId) { ws.watching = null; broadcastWatch(ws.room, messageId); }
        return;
      }
      // Player events can come in bursts (seek = pause + play), so a looser gate than chat.
      const nowW = Date.now();
      ws.watchHits = (ws.watchHits || []).filter((t) => nowW - t < 5000);
      if (ws.watchHits.length >= 20) return;
      ws.watchHits.push(nowW);
      const target = db.getMessage(messageId);
      if (!target || target.room_code !== ws.room || target.kind !== 'watch' || target.deleted) return;
      room.watches = room.watches || new Map();
      if (!room.watches.has(messageId)) room.watches.set(messageId, { playing: false, pos: 0, at: nowW });
      const w = room.watches.get(messageId);
      if (msg.type === 'watch-join') {
        const prev = ws.watching;
        ws.watching = messageId;
        if (prev && prev !== messageId) broadcastWatch(ws.room, prev);
        broadcastWatch(ws.room, messageId, { joined: ws.profile.name });
        return;
      }
      if (ws.watching !== messageId) return;
      const action = String(msg.action || '');
      const pos = Number(msg.pos);
      if (!['play', 'pause', 'seek'].includes(action) || !Number.isFinite(pos) || pos < 0 || pos > 24 * 3600) return;
      w.pos = pos;
      w.at = nowW;
      if (action === 'play') w.playing = true;
      if (action === 'pause') w.playing = false;
      broadcastWatch(ws.room, messageId, { by: ws.profile.name, action });
      return;
    }

    if ((msg.type === 'ttal-vote' || msg.type === 'ttal-reveal') && ws.room) {
      if (isWsMsgRateLimited(ws)) return;
      const messageId = String(msg.messageId || '');
      const target = db.getMessage(messageId);
      if (!target || target.room_code !== ws.room || (target.kind !== 'ttal' && target.kind !== 'myquiz') || target.deleted) return;
      let meta;
      try { meta = JSON.parse(target.meta); } catch { return; }
      const choices = meta && (target.kind === 'ttal' ? meta.statements : meta.options);
      if (!meta || !Array.isArray(choices) || meta.revealed) return;
      if (msg.type === 'ttal-vote') {
        if (ownsMessage(target, ws)) { send(ws, { type: 'error', message: 'You know the answer already! 😉' }); return; }
        const i = Math.floor(+msg.index);
        if (!Number.isInteger(i) || i < 0 || i >= choices.length) return;
        meta.votes = meta.votes || {};
        meta.votes[ws.profile.name] = i;
      } else {
        if (!ownsMessage(target, ws) && !isRoomMod(db.getRoom(ws.room), ws)) return;
        const secretIndex = Number(db.getMessageSecret(messageId));
        if (!Number.isInteger(secretIndex)) return;
        meta.revealed = true;
        if (target.kind === 'myquiz') meta.answer = secretIndex; else meta.lie = secretIndex;
      }
      db.setMessageMeta(messageId, meta);
      const liveRoom = rooms.get(ws.room);
      const entry = liveRoom && liveRoom.history.find((m) => m.id === messageId);
      if (entry) entry.meta = meta;
      broadcastRoom(ws.room, { type: 'ttal-updated', messageId, meta, by: ws.profile.name });
      return;
    }

    if (msg.type === 'gift-open' && ws.room) {
      if (isWsMsgRateLimited(ws)) return;
      const messageId = String(msg.messageId || '');
      const target = db.getMessage(messageId);
      if (!target || target.room_code !== ws.room || target.kind !== 'gift' || target.deleted) return;
      let meta;
      try { meta = JSON.parse(target.meta); } catch { return; }
      if (!meta || meta.opened) return;
      const me = String(ws.profile.name || '');
      if (meta.to ? meta.to.toLowerCase() !== me.toLowerCase() : ownsMessage(target, ws)) {
        send(ws, { type: 'error', message: meta.to ? `That present is for ${meta.to}! 🎁` : 'You can’t open your own present 😄' });
        return;
      }
      const i = Number(db.getMessageSecret(messageId));
      const item = GIFT_ITEMS[Number.isInteger(i) ? i : 0] || GIFT_ITEMS[0];
      meta.opened = true; meta.openedBy = me; meta.emoji = item[0]; meta.item = item[1];
      db.setMessageMeta(messageId, meta);
      const liveRoom = rooms.get(ws.room);
      const entry = liveRoom && liveRoom.history.find((m) => m.id === messageId);
      if (entry) entry.meta = meta;
      broadcastRoom(ws.room, { type: 'gift-updated', messageId, meta });
      return;
    }

    if (msg.type === 'story-add' && ws.room) {
      if (isWsMsgRateLimited(ws)) return;
      const messageId = String(msg.messageId || '');
      const target = db.getMessage(messageId);
      if (!target || target.room_code !== ws.room || target.kind !== 'story' || target.deleted) return;
      const liveRoom = rooms.get(ws.room);
      if (liveRoom && liveRoom.muted && liveRoom.muted.has(ws.profile.name)) return;
      const dbRoom = db.getRoom(ws.room);
      if (dbRoom && dbRoom.hosts_only && !isRoomMod(dbRoom, ws)) { send(ws, { type: 'error', message: 'Only hosts can change things in this room' }); return; }
      let meta;
      try { meta = JSON.parse(target.meta); } catch { return; }
      if (!meta || !Array.isArray(meta.lines)) return;
      if (meta.lines.length >= STORY_MAX_LINES) { send(ws, { type: 'error', message: 'This story is finished — start a new one with /story' }); return; }
      if (meta.lines[meta.lines.length - 1].by === ws.profile.name) { send(ws, { type: 'error', message: 'Let someone else add the next line first!' }); return; }
      const t = applyWordFilter(dbRoom, String(msg.text || '').replace(/\s+/g, ' ').trim().slice(0, STORY_LINE_MAX));
      if (!t) return;
      meta.lines.push({ t, by: ws.profile.name });
      db.setMessageMeta(messageId, meta);
      const entry = liveRoom && liveRoom.history.find((m) => m.id === messageId);
      if (entry) entry.meta = meta;
      broadcastRoom(ws.room, { type: 'story-updated', messageId, meta, by: ws.profile.name });
      return;
    }

    // End a poll early — whoever posted it, or the host/co-hosts.
    if (msg.type === 'close-poll' && ws.room) {
      if (isWsMsgRateLimited(ws)) return;
      const messageId = String(msg.messageId || '');
      const target = db.getMessage(messageId);
      if (!target || target.room_code !== ws.room || target.media_type !== 'poll' || target.deleted) return;
      if (!ownsMessage(target, ws) && !isRoomMod(db.getRoom(ws.room), ws)) return;
      let poll;
      try { poll = JSON.parse(target.text); } catch { return; }
      if (poll.closedAt) return;
      poll.closedAt = Date.now();
      const text = JSON.stringify(poll);
      db.setPollText(messageId, text);
      const room = rooms.get(ws.room);
      const entry = room && room.history.find((m) => m.id === messageId);
      if (entry) entry.text = text;
      broadcastRoom(ws.room, { type: 'poll-closed', messageId, text, by: ws.profile.name });
      return;
    }

    if (msg.type === 'leave-room') {
      leaveRoom(ws);
      send(ws, { type: 'left-room' });
      return;
    }

    if (msg.type === 'voice-join' && ws.room) {
      // Same shape scorpture-watch-live is gated for: a repeated join loop without an intervening
      // voice-leave re-fires voice-peer-joined at every existing peer each time, forcing every
      // participant's browser to spin up a fresh RTCPeerConnection.
      if (isWsMsgRateLimited(ws)) return;
      // A prior voice-join under an old ws.profile.sub (e.g. join-server firing again mid-call,
      // see leaveVoice's own comment) must be purged before adding a new entry — otherwise this
      // same connection ends up with two live entries in room.voice, one of them forever orphaned
      // (found by a systematic sweep for this session's "reassigned identity field" bug class).
      // Called before voiceRoom() creates/fetches the Map so a resulting empty-room teardown
      // (leaveVoice deletes room.voice when it empties) doesn't race with a stale local reference.
      leaveVoice(ws);
      const code = ws.room;
      const voice = voiceRoom(code, true);
      const sub = ws.profile.sub;
      const name = ws.profile.name;
      const wasEmpty = voice.size === 0;
      // Found by the voice-call client-side audit: a hand raised before someone joins (or
      // rejoins after a network blip) used to be invisible to them forever — voice-peers only
      // ever carried sub/name, so a late joiner's tile started (and stayed) un-raised until the
      // raiser happened to lower and re-raise it. raised now travels with the rest of a peer's
      // live call state on this same snapshot.
      const existing = [...voice.entries()]
        .filter(([s]) => s !== sub)
        .map(([s, p]) => ({ sub: s, name: p.name, raised: !!p.raised }));
      voice.set(sub, { ws, name, raised: false });
      send(ws, { type: 'voice-peers', peers: existing });
      for (const [s, p] of voice) {
        if (s !== sub) send(p.ws, { type: 'voice-peer-joined', sub, name });
      }
      // Let everyone else in the room (not just people already on the call) know a
      // call just started, so they see a one-tap "join" prompt instead of having to
      // open the menu and guess whether anyone's actually on a call right now.
      if (wasEmpty) {
        broadcastRoom(code, { type: 'voice-call-started', name }, ws);
        postCallCard(code, ws);
      } else {
        updateCallCard(code, false);
      }
      return;
    }

    if (msg.type === 'voice-signal' && ws.room) {
      const voice = voiceRoom(ws.room, false);
      // The sender being in the room's chat isn't the same as being on the call — without this
      // check, anyone in the text room (never having sent voice-join) could forge a signal to a
      // real participant's sub, making the victim's client create a fresh RTCPeerConnection + a
      // ghost call tile for a "peer" that never actually joined. That ghost never gets cleaned up
      // by the normal voice-peer-left path (the forger was never in the `voice` Map to begin with).
      if (!voice || !voice.has(ws.profile.sub)) return;
      // The bc-pos/whiteboard-stroke gate, not the tight chat one — real ICE-candidate exchange
      // during connection setup (especially with several peers already on the call) legitimately
      // bursts well past the chat gate's ~1.3/sec, and this is only reachable by an already-
      // verified call participant (the voice.has check above), not an arbitrary client.
      if (isStrokeRateLimited(ws)) return;
      const target = voice.get(String(msg.to || ''));
      if (!target) return;
      send(target.ws, { type: 'voice-signal', from: ws.profile.sub, signal: msg.signal });
      return;
    }

    if (msg.type === 'voice-share' && ws.room) {
      const voice = voiceRoom(ws.room, false);
      const sub = ws.profile.sub;
      if (!voice || !voice.has(sub)) return;
      if (isWsMsgRateLimited(ws)) return;
      for (const [s, p] of voice) {
        if (s !== sub) send(p.ws, { type: 'voice-share', sub, sharing: !!msg.sharing, kind: msg.kind === 'camera' ? 'camera' : 'screen', streamId: typeof msg.streamId === 'string' ? msg.streamId.slice(0, 100) : undefined });
      }
      return;
    }

    if ((msg.type === 'raise-hand' || msg.type === 'lower-hand') && ws.room) {
      const voice = voiceRoom(ws.room, false);
      const sub = ws.profile.sub;
      if (!voice || !voice.has(sub)) return;
      if (isWsMsgRateLimited(ws)) return;
      const raised = msg.type === 'raise-hand';
      voice.get(sub).raised = raised;
      for (const [s, p] of voice) {
        if (s !== sub) send(p.ws, { type: raised ? 'hand-raised' : 'hand-lowered', sub, name: ws.profile.name });
      }
      return;
    }

    // A request, not an enforced mute — this app has no roles/auth, so nothing should ever
    // let one participant force-mute another's mic. Every peer decides for itself. Still requires
    // the sender to actually be on the call — otherwise anyone in the text room (never having
    // joined the call) could force-mute every real participant with no way to tell it wasn't a
    // genuine fellow caller.
    if (msg.type === 'mute-all-request' && ws.room) {
      const voice = voiceRoom(ws.room, false);
      const sub = ws.profile.sub;
      if (!voice || !voice.has(sub)) return;
      if (isWsMsgRateLimited(ws)) return;
      for (const [s, p] of voice) {
        if (s !== sub) send(p.ws, { type: 'mute-all-request', fromName: ws.profile.name });
      }
      return;
    }

    if (msg.type === 'voice-leave') {
      leaveVoice(ws);
      return;
    }

    if (msg.type === 'private-call-invite' && ws.room) {
      if (isWsMsgRateLimited(ws)) return;
      const toName = String(msg.toName || '').trim();
      if (!toName || toName === ws.profile.name) return;
      const room = rooms.get(ws.room);
      if (!room) return;
      // Mirrors send-dm's mute check just below — a muted user can't open a fresh unrestricted
      // channel to harass someone by voice instead of text.
      if (room.muted && room.muted.has(ws.profile.name)) {
        send(ws, { type: 'error', message: 'You have been muted in this room' });
        return;
      }
      if (privateCallByWs.has(ws)) {
        send(ws, { type: 'error', message: 'You are already on a private call' });
        return;
      }
      // (Someone with several tabs open: ring the one they used last; busy if any tab is on a call.)
      const targetTabs = [...room.clients].filter((c) => c.profile && c.profile.name === toName);
      const targetClient = targetTabs.sort((a, b) => (b.roomActiveAt || 0) - (a.roomActiveAt || 0))[0];
      if (!targetClient) {
        send(ws, { type: 'error', message: `${toName} is not currently in this room` });
        return;
      }
      if (targetTabs.some((c) => privateCallByWs.has(c))) {
        send(ws, { type: 'error', message: `${toName} is already on a call` });
        return;
      }
      const callId = crypto.randomUUID();
      const ringTimer = setTimeout(() => {
        const call = privateCalls.get(callId);
        if (call && call.status === 'ringing') endPrivateCall(callId, 'timeout', null);
      }, PRIVATE_CALL_RING_TIMEOUT_MS);
      privateCalls.set(callId, {
        aWs: ws, aSub: ws.profile.sub, aName: ws.profile.name,
        bWs: targetClient, bSub: targetClient.profile.sub, bName: targetClient.profile.name,
        status: 'ringing', ringTimer,
      });
      privateCallByWs.set(ws, callId);
      privateCallByWs.set(targetClient, callId);
      send(targetClient, { type: 'private-call-incoming', callId, fromName: ws.profile.name });
      send(ws, { type: 'private-call-ringing', callId, toName: targetClient.profile.name });
      return;
    }

    // accept/decline/cancel/hangup/signal all derive the call from this connection's own
    // privateCallByWs entry rather than trusting a client-supplied callId — a ws can only ever
    // be party to one private call at a time (enforced at invite time above), so that entry is
    // always the unambiguous right one. This also sidesteps a real race the obvious "trust
    // msg.callId" version would have: the caller doesn't learn its own callId until
    // private-call-ringing comes back, so a Cancel clicked in that brief window would otherwise
    // have no callId to send.
    if (msg.type === 'private-call-accept') {
      const callId = privateCallByWs.get(ws);
      const call = callId && privateCalls.get(callId);
      if (!call || call.bWs !== ws || call.status !== 'ringing') return;
      call.status = 'active';
      send(call.aWs, { type: 'private-call-connected', callId, peerName: call.bName, initiator: true });
      send(call.bWs, { type: 'private-call-connected', callId, peerName: call.aName, initiator: false });
      return;
    }

    if (msg.type === 'private-call-decline') {
      const callId = privateCallByWs.get(ws);
      const call = callId && privateCalls.get(callId);
      if (!call || call.bWs !== ws || call.status !== 'ringing') return;
      endPrivateCall(callId, 'declined', ws);
      return;
    }

    if (msg.type === 'private-call-cancel') {
      const callId = privateCallByWs.get(ws);
      const call = callId && privateCalls.get(callId);
      if (!call || call.aWs !== ws || call.status !== 'ringing') return;
      endPrivateCall(callId, 'cancelled', ws);
      return;
    }

    if (msg.type === 'private-call-hangup') {
      const callId = privateCallByWs.get(ws);
      if (callId) endPrivateCall(callId, 'ended', ws);
      return;
    }

    if (msg.type === 'private-call-signal') {
      const callId = privateCallByWs.get(ws);
      const call = callId && privateCalls.get(callId);
      if (!call || call.status !== 'active') return;
      // Same rationale as voice-signal's own isStrokeRateLimited use — real ICE-candidate
      // exchange during setup legitimately bursts past the tight chat-message gate, and this is
      // only reachable by an already-verified participant of this exact call (the lookup above).
      if (isStrokeRateLimited(ws)) return;
      const other = call.aWs === ws ? call.bWs : call.aWs;
      if (other && other.readyState === other.OPEN) send(other, { type: 'private-call-signal', callId, signal: msg.signal });
      return;
    }

    if (msg.type === 'send-dm' && ws.room) {
      const toName = String(msg.toName || '').trim();
      const text = String(msg.text || '').slice(0, 2000).trim();
      if (!toName || !text || toName === ws.profile.name) return;
      const room = rooms.get(ws.room);
      if (!room) return;
      // A muted user was still able to send full free-text private DMs — a real harassment
      // bypass, arguably worse than the equivalent edit-message gap fixed above, since this is an
      // entirely fresh, unrestricted channel rather than editing something already said.
      if (room.muted && room.muted.has(ws.profile.name)) {
        send(ws, { type: 'error', message: 'You have been muted in this room' });
        return;
      }
      const targetClient = [...room.clients].find((c) => c.profile && c.profile.name === toName);
      if (!targetClient) {
        send(ws, { type: 'error', message: `${toName} is not currently in this room` });
        return;
      }
      // Shares the same flood gate as regular chat messages so DMs can't be used to dodge it.
      if (isWsMsgRateLimited(ws)) {
        send(ws, { type: 'error', message: 'You are sending messages too fast — slow down a bit.' });
        return;
      }
      const now = Date.now();
      // Recorded alongside the name pair (see getDmThread's comment on insertMessage's
      // account_id) so a signed-in participant's side of the thread stays theirs even if someone
      // else later reconnects under the same now-vacated display name.
      const entry = {
        id: crypto.randomUUID(), roomCode: ws.room, fromName: ws.profile.name, toName, text, at: now,
        fromAccountId: ws.accountId || null,
        toAccountId: targetClient.accountId || null,
      };
      db.insertDm(entry);
      const payload = { type: 'dm', id: entry.id, fromName: entry.fromName, toName: entry.toName, text: entry.text, at: entry.at };
      // every tab of the sender and of the receiver
      send(ws, payload);
      for (const c of room.clients) {
        if (c !== ws && c.profile && (c.profile.name === toName || c.profile.name === ws.profile.name)) send(c, payload);
      }
      return;
    }

    if (msg.type === 'get-dm-thread' && ws.room) {
      const withName = String(msg.withName || '').trim();
      if (!withName) return;
      send(ws, { type: 'dm-thread', withName, messages: db.getDmThread(ws.room, ws.profile.name, withName, ws.accountId || null) });
      return;
    }

    // Scroll-to-top pagination — the room's initial history (see 'joined-room') only ever sends
    // the newest HISTORY_LIMIT messages; this is the only way to reach anything older.
    if (msg.type === 'load-older-messages' && ws.room) {
      if (isWsMsgRateLimited(ws)) return;
      const beforeAt = Number(msg.beforeAt);
      if (!Number.isFinite(beforeAt)) return;
      const beforeId = typeof msg.beforeId === 'string' ? msg.beforeId.slice(0, 100) : null;
      const LOAD_OLDER_LIMIT = 50;
      let raw = null;
      let jumped = false;
      if (typeof msg.untilId === 'string' && beforeId) {
        raw = db.getMessagesBetween(ws.room, msg.untilId.slice(0, 100), beforeId, 2000);
        jumped = !!raw;
      }
      if (!raw) raw = db.getMessagesBefore(ws.room, beforeAt, LOAD_OLDER_LIMIT, beforeId);
      const messages = attachReplyCounts(markOwnForViewer(attachPollVotes(raw, ws.profile.name), ws));
      const reactions = db.getReactionsForMessages(raw.map((m) => m.id));
      const hasMore = jumped
        ? !!(raw.length && db.getMessagesBefore(ws.room, raw[0].at, 1, raw[0].id).length)
        : raw.length === LOAD_OLDER_LIMIT;
      send(ws, { type: 'older-messages', messages, reactions, hasMore, beforeId, jumpTo: jumped ? msg.untilId : null });
      return;
    }

    if (msg.type === 'message' && ws.room) {
      ws.roomActiveAt = Date.now();
      const room = rooms.get(ws.room);
      if (!room) return;
      if (room.muted && room.muted.has(ws.profile.name)) {
        send(ws, { type: 'error', message: 'You have been muted in this room' });
        return;
      }
      if (isWsMsgRateLimited(ws)) {
        send(ws, { type: 'error', message: 'You are sending messages too fast — slow down a bit.' });
        return;
      }
      // Slow mode: the host is exempt. Keyed by account (or name for guests) rather than the
      // connection, so reconnecting or a second tab doesn't reset the wait.
      const slowRoom = db.getRoom(ws.room);
      if (slowRoom && slowRoom.hosts_only && !isRoomMod(slowRoom, ws)) {
        send(ws, { type: 'error', message: 'Only the host and co-hosts can post in this room' });
        return;
      }
      const slowSeconds = slowRoom ? slowRoom.slow_mode || 0 : 0;
      if (slowSeconds > 0 && !isRoomMod(slowRoom, ws)) {
        if (!room.slowLast) room.slowLast = new Map();
        const slowKey = ws.accountId || `name:${ws.profile.name}`;
        const waitMs = (room.slowLast.get(slowKey) || 0) + slowSeconds * 1000 - Date.now();
        if (waitMs > 0) {
          send(ws, { type: 'slow-mode-wait', seconds: Math.ceil(waitMs / 1000) });
          return;
        }
        room.slowLast.set(slowKey, Date.now());
      }
      let text = String(msg.text || '').slice(0, 2000).trim();
      // /roll, /flip, /8ball are rolled HERE (not in the browser) so nobody can fake a result;
      // kind 'roll' tells clients to show it as a verified roll. /me becomes an action line.
      let kind = null;
      let meta = null;
      let secret = null;
      if (!msg.mediaType && !msg.gifId) {
        const cmd = resolveServerCommand(text, room, ws.room, ws);
        if (cmd && cmd.privateReply) { send(ws, { type: 'system', text: cmd.privateReply, at: Date.now(), private: true }); return; }
        if (cmd) { text = cmd.text; kind = cmd.kind; meta = cmd.meta || null; secret = cmd.secret != null ? cmd.secret : null; }
      }
      // A GIF from the GIF picker arrives as just its GIPHY id; the URL is built here.
      const gifUrl = typeof msg.gifId === 'string' && GIF_ID_RE.test(msg.gifId) ? gifUrlForId(msg.gifId) : null;
      const mediaType = gifUrl ? 'image' : ['video', 'image', 'audio', 'poll'].includes(msg.mediaType) ? msg.mediaType : null;
      // Every other "attach media" path in this app (post-image, post-media, scorpture uploads)
      // requires a real /uploads/ URL — this was the one place that didn't, letting any user post
      // an arbitrary external URL that auto-loads (mediaType 'video'/'image'/'audio') in every
      // room member's browser as a classic IP/UA-grabbing tracker link. Polls use the literal
      // sentinel 'poll' here instead of a real URL, so they're exempted from the prefix check.
      // Found by the sticker-picker audit: the curated sticker pack (public/stickers.js) posts a
      // static /images/stickers/<file> URL, not an /uploads/ one — this check rejected every
      // single one, so every sticker send was silently dropped right here with zero error back to
      // the sender. STICKER_URLS (built from the real files on disk, see above) is the same kind
      // of known-safe exception the AI Studio pollinations.ai host gets in /post-image, just for a
      // fixed local file set instead of a fixed external host.
      const mediaUrl = gifUrl || (typeof msg.mediaUrl === 'string' && (mediaType === 'poll' ? msg.mediaUrl === 'poll' : (msg.mediaUrl.startsWith('/uploads/') || STICKER_URLS.has(msg.mediaUrl)))
        ? msg.mediaUrl
        : null);
      if (!text && !(mediaUrl && mediaType)) return;
      if (mediaType === 'poll' && !isValidPollText(text)) return;
      const filteredText = mediaType === 'poll' ? applyWordFilterToPoll(slowRoom, normalizePollText(text)) : applyWordFilter(slowRoom, text);
      // Claimed only after both rejections above — a raw WS client sending a real /uploads/
      // mediaUrl alongside an empty text and an invalid/missing mediaType used to get this file
      // claimed here and then the whole message silently dropped by the very next line, leaving a
      // genuinely-uploaded file marked "claimed" (exempt from the orphan sweep) forever despite
      // never actually being attached to any message. Same ordering fix as /post-image and the
      // Scorpture overlays route elsewhere in this file.
      claimUpload(mediaUrl);
      if (kind === 'checklist' && meta) meta.items.forEach((it) => { it.t = applyWordFilter(slowRoom, it.t); });
      if (kind === 'ttal' && meta) meta.statements = meta.statements.map((t) => applyWordFilter(slowRoom, t));
      if (kind === 'wheel' && meta) meta.options = meta.options.map((t) => applyWordFilter(slowRoom, t)); // the text line was filtered above
      if (kind === 'gift' && meta && meta.to) meta.to = applyWordFilter(slowRoom, meta.to);
      if (kind === 'myquiz' && meta) { meta.question = applyWordFilter(slowRoom, meta.question); meta.options = meta.options.map((t) => applyWordFilter(slowRoom, t)); }
      if (kind === 'story' && meta) { meta.lines[0].by = ws.profile.name; meta.lines[0].t = applyWordFilter(slowRoom, meta.lines[0].t); }

      let replyToId = null;
      let replyPreview = null;
      if (msg.replyTo) {
        const target = db.getMessage(String(msg.replyTo));
        if (target && target.room_code === ws.room) {
          replyToId = target.id;
          replyPreview = { id: target.id, name: target.name, text: target.text || (target.media_type ? '(a photo/video)' : '') };
        }
      }

      const entry = {
        type: 'message',
        id: crypto.randomUUID(),
        name: ws.profile.name,
        sub: ws.profile.sub,
        text: filteredText,
        mediaUrl,
        mediaType,
        replyPreview,
        at: Date.now(),
        kind,
        meta,
        flair: flairForWs(ws),
      };
      room.history.push(entry);
      if (room.history.length > HISTORY_LIMIT) room.history.shift();
      db.insertMessage({ id: entry.id, roomCode: ws.room, name: entry.name, text: entry.text, mediaUrl: entry.mediaUrl, mediaType: entry.mediaType, replyToId, at: entry.at, accountId: ws.accountId || null, kind, meta });
      if (secret != null) db.setMessageSecret(entry.id, kind === 'capsule' ? applyWordFilter(slowRoom, secret) : secret);
      if (kind === 'capsule' && meta) db.addCapsule(entry.id, ws.room, meta.opensAt);
      db.upsertRoom(ws.room);
      broadcastRoom(ws.room, entry);
      pushNewMessage(ws.room, entry);
      pushMentionNotifications(ws.room, entry, ws.accountId || null);
      if (!kind && !mediaType) checkChatQuizAnswer(ws.room, room, ws, entry.text);
      if (!kind) petChatXp(ws.room, room, ws);
      if (!kind && ws.accountId) db.earnChatRobux(ws.accountId);
      return;
    }

    if (msg.type === 'edit-message' && ws.room) {
      // Same flood gate as 'message' above — bounded to editing your own messages, but repeatedly
      // re-editing one still broadcasts to the whole room on every call with no throttle before
      // this.
      if (isWsMsgRateLimited(ws)) return;
      const room = rooms.get(ws.room);
      // The 'message' handler above refuses a muted user's *new* posts, but this never checked
      // the same thing — a muted user could still edit an existing message of theirs to say
      // anything, a real moderation bypass (mute someone, and they just repurpose whatever they
      // already had posted instead of being blocked outright).
      if (room && room.muted && room.muted.has(ws.profile.name)) {
        send(ws, { type: 'error', message: 'You have been muted in this room' });
        return;
      }
      const messageId = String(msg.messageId || '');
      const text = applyWordFilter(db.getRoom(ws.room), String(msg.text || '').slice(0, 2000).trim());
      if (!messageId || !text) return;
      const target = db.getMessage(messageId);
      // Polls store structured JSON in `text` (see isValidPollText) — editing was never a
      // supported poll feature and this generic free-text path has no shape validation, so
      // allowing it here would let a user corrupt their own poll the same way the message
      // handler above now guards against on creation.
      if (!target || target.room_code !== ws.room || !ownsMessage(target, ws) || target.deleted || target.media_type === 'poll' || target.kind === 'roll' || target.kind === 'countdown' || target.kind === 'checklist' || target.kind === 'icebreaker' || target.kind === 'story' || target.kind === 'watch' || target.kind === 'ttal' || target.kind === 'myquiz' || target.kind === 'wheel' || target.kind === 'gift' || target.kind === 'capsule' || target.kind === 'call') return;
      db.updateMessageText(messageId, text);
      const entry = room && room.history.find((m) => m.id === messageId);
      if (entry) { entry.text = text; entry.edited = true; }
      broadcastRoom(ws.room, { type: 'message-edited', messageId, text });
      return;
    }

    if (msg.type === 'delete-message' && ws.room) {
      // Same flood gate as 'edit-message' above — each individual message can only be deleted
      // once (target.deleted guards that), but rapidly deleting many different messages in a row
      // still broadcasts to the whole room every time, with no throttle before this.
      if (isWsMsgRateLimited(ws)) return;
      const messageId = String(msg.messageId || '');
      if (!messageId) return;
      const target = db.getMessage(messageId);
      if (!target || target.room_code !== ws.room || target.deleted) return;
      const dbRoom = db.getRoom(ws.room);
      const isHost = isRoomMod(dbRoom, ws);
      if (!ownsMessage(target, ws) && !isHost) return;
      // A co-host can remove regular members' messages, not the host's or another co-host's.
      if (!ownsMessage(target, ws) && !isRoomHost(dbRoom, ws)) {
        const authorAcct = target.account_id || null;
        const authorIsHost = dbRoom.host_account_id ? authorAcct === dbRoom.host_account_id : dbRoom.host_name === target.name;
        if (authorIsHost || (authorAcct && db.isRoomCohost(ws.room, authorAcct))) return;
      }
      // Found by a file-upload storage audit: deleteMessageRow nulls media_url as part of the same
      // UPDATE that marks the row deleted — cleanupInactiveRooms' 90-day sweep finds files solely
      // via a live media_url column (getRoomMediaUrls), so once that column is nulled the file
      // becomes invisible to every existing cleanup mechanism, not just "orphaned until the next
      // sweep." Capturing it first and deleting the actual file here (same deleteUploadFile helper
      // the Scorpture video-delete route already uses) closes that permanently-unrecoverable gap.
      deleteUploadFile(target.media_url);
      if (!ownsMessage(target, ws)) db.addModLog(ws.room, ws.profile.name, 'delete', target.name, (target.text || (target.media_type ? `(${target.media_type})` : '')).slice(0, 120));
      db.deleteMessageRow(messageId);
      const room = rooms.get(ws.room);
      const entry = room && room.history.find((m) => m.id === messageId);
      if (entry) { entry.text = ''; entry.mediaUrl = null; entry.mediaType = null; entry.deleted = true; }
      broadcastRoom(ws.room, { type: 'message-deleted', messageId });
      // Deleting a pinned message previously left the pinned banner showing its now-deleted text
      // indefinitely for everyone already in the room (only a rejoin re-fetches pins from the DB
      // and picks up the change) — unpin it too and broadcast the fresh list, same as an explicit
      // unpin-message would. unpinMessage is a plain DELETE, harmless/idempotent if it wasn't pinned.
      db.unpinMessage(ws.room, messageId);
      broadcastRoom(ws.room, { type: 'pins-updated', pins: db.getPins(ws.room) });
      return;
    }

    if (msg.type === 'react' && ws.room) {
      const messageId = String(msg.messageId || '');
      // Not restricted to REACTION_EMOJIS anymore (that's just the quick-pick set in the UI) —
      // any short string is accepted so a custom/rare emoji typed via the OS picker still works.
      // Length-bounded rather than validated against a strict emoji regex (those are unreliable
      // for multi-codepoint sequences like flags/skin tones/ZWJ combos).
      const raw = typeof msg.emoji === 'string' ? msg.emoji.trim() : '';
      // A room's own custom emoji can be a reaction too, written as :name:.
      const customMatch = raw.match(ROOM_EMOJI_TOKEN_RE);
      const emoji = raw && (raw.length <= 8 || (customMatch && db.hasRoomEmoji(ws.room, customMatch[1]))) ? raw : null;
      if (!messageId || !emoji) return;
      // Every sibling handler (edit/delete/pin/vote/get-thread) verifies the target message
      // belongs to the reactor's own room before acting — this one didn't, so a reaction on a
      // message ID from a different room (ids are unguessable UUIDs, so low practical risk, but
      // a real gap in an otherwise-consistent room-isolation pattern) would surface in that other
      // room's reaction list via db.getReactionsForRoom's join on room_code.
      const reactTarget = db.getMessage(messageId);
      // Matches edit-message/delete-message, which both already refuse to act on an already-
      // deleted message — this one didn't, letting a reaction badge appear on a "message
      // deleted" placeholder. Cosmetic only (still correctly self- and room-scoped either way).
      if (!reactTarget || reactTarget.room_code !== ws.room || reactTarget.deleted) return;
      // Reactions are still a form of expression a mute is meant to stop — a muted user could
      // otherwise keep reacting (including provocatively) with no restriction at all.
      const reactRoom = rooms.get(ws.room);
      if (reactRoom && reactRoom.muted && reactRoom.muted.has(ws.profile.name)) return;
      // Same flood gate as regular messages — each toggle is a DB write plus a room-wide
      // broadcast, previously unthrottled.
      if (isWsMsgRateLimited(ws)) return;
      const added = db.toggleReaction(messageId, emoji, ws.profile.name);
      broadcastRoom(ws.room, { type: 'reaction', messageId, emoji, name: ws.profile.name, added });
      return;
    }

    if (msg.type === 'pin-message' && ws.room) {
      // Same flood gate every other content-mutating path shares — any room member (not just the
      // host) can pin/unpin, and each call does a DB write plus a room-wide broadcast of the full
      // pins list, with no throttle before this.
      if (isWsMsgRateLimited(ws)) return;
      const messageId = String(msg.messageId || '');
      const target = db.getMessage(messageId);
      if (!target || target.room_code !== ws.room) return;
      db.setPin(ws.room, messageId, ws.profile.name);
      broadcastRoom(ws.room, { type: 'pins-updated', pins: db.getPins(ws.room) });
      return;
    }

    if (msg.type === 'unpin-message' && ws.room) {
      if (isWsMsgRateLimited(ws)) return;
      const messageId = String(msg.messageId || '');
      db.unpinMessage(ws.room, messageId);
      broadcastRoom(ws.room, { type: 'pins-updated', pins: db.getPins(ws.room) });
      return;
    }

    if (msg.type === 'typing' && ws.room) {
      ws.roomActiveAt = Date.now();
      // The real client already self-throttles to one 'typing' send per 2s (see app.js), but
      // unlike every other message-creation path in this app, this handler had zero server-side
      // rate limiting of its own — a raw WS client ignoring that throttle could flood every other
      // room member's socket with 'typing' broadcasts. Same shared gate as chat messages/reactions/
      // Scorpture watch-live etc: cheap for a real user (well under budget at 1 send/2s), closes
      // the flood off for anyone bypassing the client.
      if (isWsMsgRateLimited(ws)) return;
      broadcastRoom(ws.room, { type: 'typing', name: ws.profile.name }, ws);
      return;
    }

    if (msg.type === 'read' && ws.room) {
      const messageId = String(msg.messageId || '');
      if (!messageId) return;
      // A real DB write (setReadReceipt) plus a room-wide broadcast on every call, with no
      // server-side throttle of its own — a raw WS client could hammer the DB with unbounded
      // upserts. Uses the generous per-stroke gate rather than the standard 8/6s chat one: unlike
      // 'typing' (bounded by one person's own input rate, already client-throttled to 1/2s), a
      // legitimate 'read' fires once per *incoming* message — in a genuinely busy room that's
      // bounded by the room's aggregate traffic across every sender, not any single person's rate,
      // so the tighter gate risked dropping real read receipts during ordinary heavy chat activity.
      if (isStrokeRateLimited(ws)) return;
      // Same room-ownership check every sibling handler (edit/delete/pin/vote/get-thread/react)
      // already has — this one was the one gap left. Practically low-risk on its own (ids are
      // unguessable random UUIDs, and the client only ever compares receipts by exact string
      // equality against its own room's last message id — see renderSeenBy in app.js — so a
      // cross-room id just silently never matches anything), but consistent with the rest of the
      // room-isolation pattern rather than leaving one handler as the odd one out.
      const readTarget = db.getMessage(messageId);
      if (!readTarget || readTarget.room_code !== ws.room) return;
      db.setReadReceipt(ws.room, ws.profile.name, messageId);
      broadcastRoom(ws.room, { type: 'read-receipt', name: ws.profile.name, messageId }, ws);
      return;
    }
    } catch (err) {
      // Same reasoning as the try/catch inside ws.on('error', ...) above: this whole outer
      // try/catch exists so a bug in any single message handler can't kill this connection's
      // message loop (or the whole process) — but if reportError itself throws (a synchronous DB
      // write failing), that exception would propagate back out through ws's own internal emit()
      // call stack the exact same way, defeating the entire point of this catch block existing.
      try {
        reportError('server', err, { wsMessageType: msg && msg.type, room: ws.room || null });
      } catch {
        // Deliberately swallowed.
      }
    }
  });

  ws.on('close', () => {
    leaveChatOverlay(ws);
    unregisterAccountConnection(ws);
    if (ws.room) leaveRoom(ws);
    if (ws.profile) broadcastWorldwideCount();
    if (ws.bcRoom) leaveBc(ws);
    if (ws.gwRoom) leaveGw(ws);
    if (ws.swRoom) leaveSw(ws);
    if (ws.fgRoom) leaveFg(ws);
    if (ws.rlMatch || ws.rlWaiting || rlQueue === ws) rlLeave(ws);
    if (ws.bbRoom) leaveBb(ws);
    if (ws.dgRoom) leaveDg(ws);
    if (ws.wbRoom) leaveWb(ws);
    if (ws.tvRoom) leaveTv(ws);
    if (ws.ttRoom) leaveTt(ws);
    if (ws.chRoom) leaveCh(ws);
    if (ws.hmRoom) leaveHm(ws);
    if (ws.wgRoom) leaveWg(ws);
    if (ws.trRoom) leaveTr(ws);
    if (ws.qdRoom) leaveQd(ws);
    if (ws.dabRoom) leaveDab(ws);
    if (ws.bingoRoom) leaveBingo(ws);
    if (ws.slRoom) leaveSl(ws);
    if (ws.rvRoom) leaveRv(ws);
    if (ws.bsRoom) leaveBs(ws);
    if (ws.ckRoom) leaveCk(ws);
    if (ws.mcRoom) leaveMc(ws);
    if (ws.sbRoom) leaveSb(ws);
    if (ws.whRoom) leaveWh(ws);
    if (ws.arcadeRoom && ws.arcadeName) clearRoomActivity(ws.arcadeRoom, ws.arcadeName);
    // Only end the stream if this closing socket is the one actually on file — see the identity
    // guard added to scorpture-go-live/scorpture-end-live above; without it, a stale tab that had
    // already been superseded by a newer "go live" from the same account would kill the newer,
    // actually-live stream's real viewers the moment it finally closed.
    if (ws.accountId) {
      const liveStream = liveStreams.get(ws.accountId);
      if (liveStream && liveStream.ws === ws) endScorptureLive(ws.accountId);
    }
    leaveScorptureLive(ws);
  });
});

// ---- Persistent data retention — DB rows and public/uploads/ files never expired before, so
// a long-running install grows forever. Rooms untouched for ROOM_RETENTION_DAYS (tracked via
// rooms.last_active_at, bumped by any real activity — see the db.upsertRoom callers above) get
// fully purged: messages, reactions, pins, whiteboard strokes, Build Craft world/blueprints,
// leaderboard entries, DMs, push subscriptions, and any uploaded media those messages posted.
const ROOM_RETENTION_DAYS = 90;
// Overridable in milliseconds so the regression suite can verify a real purge (and everything it
// should cascade-delete) in milliseconds instead of waiting 90 real days — same pattern as
// UPLOAD_CLAIM_GRACE_MS below. Unset in production, so this has no effect there.
const ROOM_RETENTION_MS = Number(process.env.ROOM_RETENTION_MS ?? ROOM_RETENTION_DAYS * 24 * 60 * 60 * 1000);
const CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000;

function deleteUploadFile(mediaUrl) {
  if (typeof mediaUrl !== 'string' || !mediaUrl.startsWith('/uploads/')) return;
  const uploadsDir = path.join(__dirname, 'public/uploads');
  const resolved = path.join(__dirname, 'public', mediaUrl);
  if (!resolved.startsWith(uploadsDir + path.sep)) return; // guard against a stray '..' in a stored URL
  fs.unlink(resolved, () => {}); // best-effort — already-missing file isn't an error here
}

function cleanupInactiveRooms() {
  const cutoff = Date.now() - ROOM_RETENTION_MS;
  const codes = db.getInactiveRoomCodes(cutoff, PERMANENT_TIERS);
  let filesDeleted = 0;
  for (const code of codes) {
    for (const url of db.getRoomMediaUrls(code)) {
      deleteUploadFile(url);
      filesDeleted += 1;
    }
    db.deleteRoomCascade(code);
    rooms.delete(code);
  }
  if (codes.length) {
    // Logged with the actual room codes, not just a count — a purge is irreversible (no DB
    // backup mechanism exists here), so this is the only forensic trail if one ever looks wrong.
    console.log(`[cleanup] Purged ${codes.length} room(s) inactive ${ROOM_RETENTION_DAYS}+ days: ${codes.join(', ')} — removed ${filesDeleted} media file(s).`);
  }
  return { roomsDeleted: codes.length, filesDeleted, codes };
}

setTimeout(cleanupInactiveRooms, 30 * 1000); // shortly after boot, not instantly — let startup settle first
loadDndSettings();
setInterval(cleanupInactiveRooms, CLEANUP_INTERVAL_MS);

// Event reminders: "starts in 15 minutes" and "starting now", live to everyone in the room and as a
// real push to everyone who said they're going.
function sendDueEventReminders() {
  const now = Date.now();
  for (const ev of db.getDueEventReminders(now)) {
    const startingNow = ev.starts_at <= now;
    db.setRoomEventReminderStage(ev.id, startingNow ? 2 : 1);
    const when = startingNow ? 'is starting now' : 'starts in 15 minutes';
    broadcastRoom(ev.room_code, { type: 'event-reminder', id: ev.id, title: ev.title, startsAt: ev.starts_at, startingNow });
    const rsvps = db.getRoomEventRsvps(ev.id);
    const names = new Set(rsvps.map((r) => r.name));
    const accounts = new Set(rsvps.map((r) => r.account_id).filter(Boolean));
    const room = rooms.get(ev.room_code);
    const connectedNames = new Set(room ? [...room.clients].map((c) => c.profile.name) : []);
    const subs = db.getPushSubscriptionsForRoom(ev.room_code)
      .filter((sub) => (names.has(sub.name) || (sub.accountId && accounts.has(sub.accountId))) && !connectedNames.has(sub.name));
    sendPushToSubs(subs, { title: `📅 ${ev.title} ${when}`, body: 'Tap to open the room', roomCode: ev.room_code });
  }
}
setInterval(sendDueEventReminders, Number(process.env.EVENT_REMINDER_INTERVAL_MS) || 30 * 1000);

// Disappearing messages: delete expired messages for good and tell anyone in the room.
function expireMessagesInRoom(code, seconds) {
  const expired = db.expireRoomMessages(code, Date.now() - seconds * 1000);
  if (!expired.length) return;
  for (const m of expired) deleteUploadFile(m.mediaUrl);
  const ids = new Set(expired.map((m) => m.id));
  const room = rooms.get(code);
  if (room) room.history = room.history.filter((m) => !ids.has(m.id));
  broadcastRoom(code, { type: 'messages-expired', ids: [...ids] });
  broadcastRoom(code, { type: 'pins-updated', pins: db.getPins(code) });
}
function sweepDisappearingMessages() {
  for (const r of db.getRoomsWithDisappearing()) expireMessagesInRoom(r.code, r.disappear_after);
}
setInterval(sweepDisappearingMessages, Number(process.env.DISAPPEAR_SWEEP_MS) || 60 * 1000);

const MAX_MY_STICKERS = 40;
const ROOM_NOTES_MAX = 5000;
// Games you can invite the room to (page + display name).
const INVITE_GAMES = {
  typerace: ['typerace.html', '⌨️ Type Race'], quickdraw: ['quickdraw.html', '⚡ Quick Draw'], wordguess: ['wordguess.html', '🟩 Word Guess'],
  hangman: ['hangman.html', '🪢 Hangman'], trivia: ['trivia.html', '❓ Trivia'], pictionary: ['pictionary.html', '🖍️ Pictionary'],
  chess: ['chess.html', '♟️ Chess'], tictactoe: ['tictactoe.html', '⭕ Tic-Tac-Toe'], blockbattle: ['blockbattle.html', '🧱 Block Battle'], reload: ['reload.html', '🔫 Reload'],
  buildcraft: ['buildcraft.html', '🏝️ Build Craft'], webswing: ['webswing.html', '🕸️ Web Swing'], firefight: ['firefight.html', '🔫 Firefight'],
  fighterplane: ['fighterplane.html', '🛩️ Fighter Plane'], geometrywave: ['geometrywave.html', '🔺 Geometry Wave'],
  stickfighter: ['stickfighter.html', '🥊 Stick Fighter'], whiteboard: ['whiteboard.html', '🖌️ Whiteboard'], hello: ['hello.html', '👋 Hello'],
  minesweeper: ['minesweeper.html', '💣 Minesweeper'], memory: ['memory.html', '🧠 Memory Match'],
  echo: ['echo.html', '🔁 Echo'], sudoku: ['sudoku.html', '🧩 Sudoku'], dots: ['dots.html', '🔲 Dots & Boxes'], bingo: ['bingo.html', '🅱️ Bingo'], snakes: ['snakes.html', '🐍 Snakes & Ladders'], reversi: ['reversi.html', '⚫ Reversi'], battleship: ['battleship.html', '🚢 Battleship'], stack: ['stack.html', '🏙️ Skyline Stack'], checkers: ['checkers.html', '🔴 Checkers'], blockdrop: ['blockdrop.html', '🧱 Block Drop'], mancala: ['mancala.html', '🥣 Mancala'], bricks: ['bricks.html', '💥 Brick Blaster'], keyacademy: ['keyacademy.html', '⌨️ Key Academy'], wordhunt: ['wordhunt.html', '🔠 Word Hunt'], giftcatch: ['giftcatch.html', '🎁 Gift Catch'], snowball: ['snowball.html', '☃️ Snowball Duel'],
};
const ROOM_ACCENTS = ['sunset', 'grape', 'candy', 'fire', 'ocean', 'gold', 'forest', 'mono'];
const SCHEDULE_MAX_AHEAD_MS = 30 * 24 * 60 * 60 * 1000;
const SCHEDULE_MAX_PENDING = 10;
// Posts due "/later" messages as their author. Re-checks bans, mutes and announcement-only at
// send time (things may have changed since it was scheduled).
function sendDueScheduledMessages() {
  for (const r of db.takeDueScheduledMessages(Date.now())) {
    try {
      const dbRoom = db.getRoom(r.room_code);
      if (!dbRoom) continue;
      if (db.isBannedFromRoom(r.room_code, r.account_id, r.name)) continue;
      const room = rooms.get(r.room_code);
      if (room && room.muted && room.muted.has(r.name)) continue;
      if (r.account_id && db.isPersistentlyMuted(r.room_code, r.account_id)) continue;
      if (dbRoom.hosts_only) {
        const fake = { accountId: r.account_id, profile: { name: r.name } };
        if (!isRoomMod(dbRoom, fake)) continue;
      }
      const cmd = resolveServerCommand(r.text);
      const entry = {
        type: 'message',
        id: crypto.randomUUID(),
        name: r.name,
        sub: null,
        text: applyWordFilter(dbRoom, cmd ? cmd.text : r.text),
        mediaUrl: null,
        mediaType: null,
        replyPreview: null,
        at: Date.now(),
        kind: cmd ? cmd.kind : null,
        meta: cmd ? cmd.meta || null : null,
        scheduled: true,
        flair: db.accountFlair(r.account_id),
      };
      if (entry.kind === 'story' && entry.meta) entry.meta.lines[0] = { t: applyWordFilter(dbRoom, entry.meta.lines[0].t), by: r.name };
      if (entry.kind === 'checklist' && entry.meta) entry.meta.items.forEach((it) => { it.t = applyWordFilter(dbRoom, it.t); });
      if (entry.kind === 'ttal' && entry.meta) entry.meta.statements = entry.meta.statements.map((t) => applyWordFilter(dbRoom, t));
      if (entry.kind === 'myquiz' && entry.meta) { entry.meta.question = applyWordFilter(dbRoom, entry.meta.question); entry.meta.options = entry.meta.options.map((t) => applyWordFilter(dbRoom, t)); }
      db.insertMessage({ id: entry.id, roomCode: r.room_code, name: entry.name, text: entry.text, mediaUrl: null, mediaType: null, replyToId: null, at: entry.at, accountId: r.account_id || null, kind: entry.kind, meta: entry.meta });
      if (cmd && cmd.secret != null) db.setMessageSecret(entry.id, cmd.secret);
      db.upsertRoom(r.room_code);
      if (room) {
        room.history.push(entry);
        if (room.history.length > HISTORY_LIMIT) room.history.shift();
        // Each viewer needs their own `own` flag, same as history.
        for (const client of room.clients) {
          const own = r.account_id ? client.accountId === r.account_id : client.profile && client.profile.name === r.name;
          send(client, own ? { ...entry, own: true } : entry);
        }
      }
      pushNewMessage(r.room_code, entry);
      pushMentionNotifications(r.room_code, entry, r.account_id || null);
    } catch (err) {
      reportError('server', err, { where: 'sendDueScheduledMessages' });
    }
  }
}
setInterval(sendDueScheduledMessages, Number(process.env.SCHEDULE_INTERVAL_MS) || 15 * 1000);

// 💌 Open time capsules whose day has come: reveal the words in place and tell the room.
function openDueCapsules() {
  for (const c of db.takeDueCapsules(Date.now())) {
    try {
      const target = db.getMessage(c.message_id);
      if (!target || target.deleted || target.kind !== 'capsule') continue;
      let meta; try { meta = JSON.parse(target.meta) || {}; } catch { meta = {}; }
      const words = db.getMessageSecret(c.message_id);
      if (words == null) continue;
      meta.sealed = false; meta.words = String(words); meta.openedAt = Date.now();
      db.setMessageMeta(c.message_id, meta);
      const live = rooms.get(c.room_code);
      const entry = live && live.history.find((m) => m.id === c.message_id);
      if (entry) entry.meta = meta;
      broadcastRoom(c.room_code, { type: 'capsule-opened', messageId: c.message_id, meta });
      broadcastRoom(c.room_code, { type: 'system', text: `📬 ${target.name}'s time capsule just opened: “${meta.words.length > 120 ? `${meta.words.slice(0, 117)}…` : meta.words}”`, at: Date.now() });
    } catch (err) {
      reportError('server', err, { where: 'openDueCapsules' });
    }
  }
}
setInterval(openDueCapsules, Number(process.env.SCHEDULE_INTERVAL_MS) || 15 * 1000);

function sendDueReminders() {
  for (const r of db.takeDueReminders(Date.now())) {
    const live = JSON.stringify({ type: 'reminder', text: r.text, createdAt: r.created_at });
    let subs;
    if (r.account_id) {
      for (const c of accountConnections.get(r.account_id) || []) if (c.readyState === c.OPEN) c.send(live);
      subs = db.getPushSubscriptionsForAccount(r.account_id);
    } else {
      const room = rooms.get(r.room_code);
      for (const c of room ? room.clients : []) {
        if (c.profile && c.profile.name === r.name && c.readyState === c.OPEN) c.send(live);
      }
      subs = db.getPushSubscriptionsForRoom(r.room_code).filter((s) => s.name === r.name);
    }
    // Always push too: the person may have the tab open but be looking elsewhere.
    sendPushToSubs(subs, { title: '⏰ Reminder', body: r.text, ...(r.room_code && !r.account_id ? { roomCode: r.room_code } : {}) });
  }
}
setInterval(sendDueReminders, Number(process.env.REMINDER_INTERVAL_MS) || 15 * 1000);

// See pendingUploads/claimUpload near the /upload route above for why this exists. Generous grace
// period — real flows (AI Studio's caption-then-upload-then-post, the video editor's "send to
// chat" happening well after editing) can legitimately take a while between upload and claim —
// balanced against not leaving a sustained-abuse window open too long.
// Overridable via env so the regression suite can verify real sweep behavior in milliseconds
// instead of minutes — unset in production, so this has no effect there.
const UPLOAD_CLAIM_GRACE_MS = Number(process.env.UPLOAD_CLAIM_GRACE_MS ?? 15 * 60 * 1000);
const UPLOAD_SWEEP_INTERVAL_MS = Number(process.env.UPLOAD_SWEEP_INTERVAL_MS ?? 5 * 60 * 1000);
function sweepOrphanedUploads() {
  const cutoff = Date.now() - UPLOAD_CLAIM_GRACE_MS;
  let swept = 0;
  for (const [url, uploadedAt] of pendingUploads) {
    if (uploadedAt > cutoff) continue;
    deleteUploadFile(url);
    pendingUploads.delete(url);
    swept += 1;
  }
  if (swept) console.log(`[cleanup] Swept ${swept} orphaned upload(s) never attached to anything.`);
  return swept;
}
setInterval(sweepOrphanedUploads, UPLOAD_SWEEP_INTERVAL_MS);

app.post('/admin/cleanup/run', requireAdmin, (req, res) => {
  try {
    res.json({ ok: true, ...cleanupInactiveRooms() });
  } catch (err) {
    reportError('server', err, { path: req.path, method: req.method });
    res.status(500).json({ error: 'Cleanup failed' });
  }
});

// Express error-handling middleware — must be registered after every route above. Catches
// synchronous throws, anything passed to next(err), AND a rejected promise from an async route
// handler (Express 5+ wraps every handler and forwards a rejection to next(err) automatically —
// unlike Express 4, where an uncaught async rejection needed its own try/catch or it just hung).
// Verified against this project's actual installed version (5.2.1), not assumed from changelog.
app.use((err, req, res, next) => {
  console.error('Express error:', err);
  reportError('server', err, { path: req.path, method: req.method });
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'Something went wrong' });
});

// Nothing else ever removes an entry from `rooms` (see its declaration above) — every room
// created since the process last restarted stays resident in memory forever, even ones nobody
// has touched in weeks. An in-memory entry is safe to evict once it has zero connections across
// chat *and* every minigame session, since SQLite still holds the room row and message history
// (getOrCreateRoom rehydrates from there on the next join/game-join).
const ROOM_SWEEP_INTERVAL_MS = 10 * 60 * 1000;
function isRoomFullyEmpty(room) {
  if (room.clients && room.clients.size > 0) return false;
  if (room.voice && room.voice.size > 0) return false;
  if (room.bc && room.bc.players && room.bc.players.size > 0) return false;
  if (room.gw) {
    for (const session of room.gw.values()) {
      if (session.players && session.players.size > 0) return false;
    }
  }
  if (room.sw && room.sw.players && room.sw.players.size > 0) return false;
  if (room.fg && room.fg.players && room.fg.players.size > 0) return false;
  if (room.tv && room.tv.players && room.tv.players.size > 0) return false;
  if (room.dg && room.dg.players && room.dg.players.size > 0) return false;
  // wb/tt/ch/hm were missing here — a room with players only in whiteboard, tic-tac-toe/
  // connect4, chess, or hangman (no one in main chat/voice/other games) looked "fully empty"
  // and got swept by the 10-minute interval below even with live connections still playing,
  // silently dropping their moves/strokes from that point on.
  if (room.wb && room.wb.players && room.wb.players.size > 0) return false;
  if (room.tt && room.tt.players && room.tt.players.size > 0) return false;
  if (room.ch && room.ch.players && room.ch.players.size > 0) return false;
  if (room.hm && room.hm.players && room.hm.players.size > 0) return false;
  if (room.wg && room.wg.players && room.wg.players.size > 0) return false;
  if (room.qd && room.qd.players && room.qd.players.size > 0) return false;
  if (room.tr && room.tr.players && room.tr.players.size > 0) return false;
  if (room.dab && room.dab.clients && room.dab.clients.size > 0) return false;
  if (room.bingo && room.bingo.players && room.bingo.players.size > 0) return false;
  if (room.sl && room.sl.clients && room.sl.clients.size > 0) return false;
  if (room.rv && room.rv.clients && room.rv.clients.size > 0) return false;
  if (room.bs && room.bs.clients && room.bs.clients.size > 0) return false;
  if (room.ck && room.ck.clients && room.ck.clients.size > 0) return false;
  if (room.mc && room.mc.clients && room.mc.clients.size > 0) return false;
  if (room.sb && room.sb.clients && room.sb.clients.size > 0) return false;
  if (room.wh && room.wh.players && room.wh.players.size > 0) return false;
  return true;
}
setInterval(() => {
  for (const [code, room] of rooms) {
    if (isRoomFullyEmpty(room)) rooms.delete(code);
  }
}, ROOM_SWEEP_INTERVAL_MS);

const PORT = process.env.PORT || 3001;
server.listen(PORT, () => {
  console.log(`Chat app running at http://localhost:${PORT}`);
});
startRtmpServer();
